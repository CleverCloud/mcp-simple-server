import { Console } from "node:console";
import { Writable } from "node:stream";
import { formatWithOptions } from "node:util";

import type { CcApiClient } from "@clevercloud/client/cc-api-client.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { createExecutionClient } from "../client/execution-client.ts";
import { commands } from "../commands/command-registry.ts";
import type { Config } from "../config.ts";
import { cutText, INSPECT_OPTIONS, inspectSafely, maskToken, type TextResult } from "./result.ts";

const AsyncFunction = async function () {}.constructor as new (
  ...params: string[]
) => (...args: unknown[]) => Promise<unknown>;
// Names the code in stack traces, to tell its frames apart from the others
const SOURCE_URL = "execute-tool-code";
// Every execution gets the same command classes: one must not change them for the next
Object.freeze(commands);

export function registerExecuteTool(
  server: McpServer,
  textResult: TextResult,
  client: CcApiClient,
  config: Config,
): void {
  server.registerTool(
    "execute",
    {
      title: "Run code against the Clever Cloud API",
      description: `Run JavaScript against the Clever Cloud API with a pre-authenticated client. The code is the body of an async function: \`return\` the result, it is sent back as JSON.

In scope:
- client.send(command): runs an API command, resolves to its result
- client.stream(command): opens a stream command (see below)
- commands: every command class, e.g. commands.ListApplicationCommand; find them and their params with the search tool
- console: its output is sent back with the result
- signal: aborts on timeout or cancellation; the client requests already use it

Example:
  const apps = await client.send(new commands.ListApplicationCommand({ ownerId: "orga_xxx", withBranches: false }));
  return apps.map(({ id, name, state }) => ({ id, name, state }));

Streams are closed once the execution ends. Without until or limit, a stream waits for new lines until it is closed:
  const stream = await client.stream(new commands.StreamApplicationRuntimeLogCommand({
    applicationId: "app_xxx", since: new Date(Date.now() - 3600_000), until: new Date(), limit: 20,
  }));
  const logs = [];
  stream.onLog((log) => logs.push(log));
  await stream.start(); // resolves once until or limit is reached, or the stream is closed
  return logs;

Notes:
- ownerId is resolved from applicationId or addonId when omitted.
- Commands without params: new commands.GetProfileCommand()
- Times out after ${config.executionTimeoutMs / 1000}s. A timed out or cancelled run may already have changed things: check before retrying.`,
      inputSchema: {
        code: z
          .string()
          .describe(
            "Body of an async function, with client, commands, console and signal in scope. Use `return` to send back a result.",
          ),
      },
      // The code can call any API command, including destructive ones
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ code }, { signal: cancellation }) => {
      // Whatever escapes the handler, the SDK sends back as is, without masking
      // the token or keeping to the budget: nothing must escape it
      try {
        return await runCode(code, cancellation);
      } catch (error) {
        return textResult(`Error: the server could not run the code: ${inspectSafely(error)}`, true);
      }
    },
  );

  async function runCode(code: string, cancellation: AbortSignal) {
    const signal = AbortSignal.any([withErrorReason(cancellation), AbortSignal.timeout(config.executionTimeoutMs)]);
    const output = createConsole(config.maxOutputLength, (text) => maskToken(text, config.apiToken));
    const execution = createExecutionClient(client, signal);
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      signal.throwIfAborted();
      const source = `${code}\n//# sourceURL=${SOURCE_URL}`;
      const run = new AsyncFunction("client", "commands", "console", "signal", source);
      // Racing the abort answers on time even if the code ignores the signal,
      // the code then keeps running in the background until it settles
      const result = await Promise.race([
        run(execution.client, commands, output.console, execution.signal),
        aborted.promise,
      ]);
      return textResult(output.appendTo(formatResult(result)));
    } catch (error) {
      return textResult(output.appendTo(describeFailure(error, signal, config.executionTimeoutMs)), true);
    } finally {
      signal.removeEventListener("abort", onAbort);
      execution.close();
    }
  }
}

/**
 * A signal that aborts along with `signal`, always with an Error as its
 * reason: the MCP SDK cancels a call with the reason its client gave, a string
 * that the code would otherwise catch instead of an error
 */
function withErrorReason(signal: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = () => {
    const { reason } = signal;
    const detail = typeof reason === "string" && reason ? `: ${reason}` : "";
    controller.abort(reason instanceof Error ? reason : new DOMException(`The call was cancelled${detail}`, "AbortError"));
  };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

/**
 * A console whose lines are kept, masked then cut to `budget` characters in
 * all, to send back after the result. When both don't fit in the budget, the
 * console keeps up to a quarter of it: what the code logged, an error for
 * instance, stays visible next to a large result.
 */
function createConsole(budget: number, mask: (text: string) => string) {
  const lines: string[] = [];
  let size = 0;
  let omitted = 0;
  const push = (prefix: string, text: string) => {
    if (size >= budget) {
      omitted++;
      return;
    }
    const line = cutText(mask(prefix + text), budget - size);
    lines.push(line);
    // The newline joining the lines counts too
    size += line.length + 1;
  };
  const writer =
    (prefix: string) =>
    (...args: unknown[]) =>
      push(prefix, formatWithOptions(INSPECT_OPTIONS, ...args));
  // The other methods of a console, such as table, dir, time, count or
  // assert, come from a console of their own, whose output joins the lines
  const sink = (prefix: string) =>
    new Writable({
      write(chunk, _encoding, done) {
        for (const line of String(chunk).replace(/\n$/, "").split("\n")) push(prefix, line);
        done();
      },
    });
  const others = new Console({ stdout: sink(""), stderr: sink("[ERROR] "), inspectOptions: INSPECT_OPTIONS });

  return {
    console: {
      ...Object.fromEntries(Object.entries(others).filter(([, method]) => typeof method === "function")),
      log: writer(""),
      info: writer(""),
      debug: writer(""),
      warn: writer("[WARN] "),
      error: writer("[ERROR] "),
      // The frames of the code only: the others are the server's, and tell where it is installed
      trace: (...args: unknown[]) => {
        push("[ERROR] ", args.length > 0 ? `Trace: ${formatWithOptions(INSPECT_OPTIONS, ...args)}` : "Trace");
        for (const position of codePositions(new Error().stack)) push("[ERROR] ", `    at ${position} of the code`);
      },
    },
    appendTo: (text: string) => {
      // Masked before any cut, which could otherwise leave part of the token
      const result = mask(text);
      if (lines.length === 0) return result;
      const notice = omitted > 0 ? `\n... (${omitted} more lines omitted)` : "";
      const output = `\n\nConsole output:\n${lines.join("\n")}${notice}`;
      if (result.length + output.length <= budget) return result + output;

      const cutNotice = "\n... (cut to the output budget)";
      const resultRoom = budget - Math.min(output.length, Math.floor(budget / 4));
      const shownResult =
        result.length <= resultRoom ? result : cutText(result, resultRoom - cutNotice.length) + cutNotice;
      const outputRoom = budget - shownResult.length;
      const shownOutput =
        output.length <= outputRoom ? output : cutText(output, outputRoom - cutNotice.length) + cutNotice;
      return shownResult + shownOutput;
    },
  };
}

function formatResult(result: unknown): string {
  try {
    return `Result:\n${JSON.stringify(result, null, 2) ?? "undefined"}`;
  } catch {
    // Cyclic or BigInt values: the code did run, only JSON cannot represent its result
    return `Result (not representable as JSON):\n${inspectSafely(result)}`;
  }
}

function describeFailure(error: unknown, signal: AbortSignal, timeoutMs: number): string {
  if (signal.aborted) {
    const isTimeout = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
    return `Error: the execution ${isTimeout ? `timed out after ${timeoutMs} ms` : "was cancelled"}. Its client requests were asked to stop, but some operations may already have taken effect: check the current state before retrying.`;
  }
  // The error comes from the code, so may have getters that throw: each part
  // is read on its own, and only a part that can't be read is left out
  return attempt(() => describeError(error)) ?? "Error: the code threw a value that cannot be described";
}

/** What `read` returns, or undefined if it throws */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * The error, where it was thrown in the code and what caused it. The stack is
 * left out: past the code, its frames are the server's, and only tell where
 * it is installed.
 */
function describeError(error: unknown): string | undefined {
  if (!(error instanceof Error)) return `Error: ${inspectSafely(error)}`;
  const summary = summarize(error);
  if (summary === undefined) return undefined;
  const position = attempt(() => codePosition(error.stack));
  return [
    summary,
    position && `    at ${position} of the code`,
    ...innerErrorsOf(error),
    ...(attempt(() => causesOf(error)) ?? []).flatMap(({ text, inner }) => [`Caused by: ${text}`, ...inner]),
  ]
    .filter(Boolean)
    .join("\n");
}

/** `name: message`, with a placeholder for the part that can't be read */
function summarize(error: Error): string | undefined {
  const name = attempt(() => String(error.name));
  const message = attempt(() => String(error.message));
  if (name === undefined && message === undefined) return undefined;
  return `${name ?? "Error"}: ${message ?? "(message that cannot be read)"}`;
}

const MAX_INNER_ERRORS = 5;

/** The errors an AggregateError holds, such as the network failures of a request */
function innerErrorsOf(error: unknown): string[] {
  if (!attempt(() => error instanceof AggregateError)) return [];
  const errors = attempt(() => [...((error as AggregateError).errors as unknown[])]) ?? [];
  const lines = errors.slice(0, MAX_INNER_ERRORS).map((inner) => {
    const text = attempt(() => (inner instanceof Error ? summarize(inner) : inspectSafely(inner)));
    return `  - ${text ?? "(an error that cannot be read)"}`;
  });
  if (errors.length > MAX_INNER_ERRORS) lines.push(`  - and ${errors.length - MAX_INNER_ERRORS} more`);
  return lines;
}

// A frame of the code in a V8 stack trace, such as `    at check (execute-tool-code:4:9)`
const CODE_FRAME = new RegExp(`^\\s+at (?:.* \\()?${SOURCE_URL}:(\\d+):(\\d+)\\)?$`, "m");
// The code becomes the body of a function whose source starts with two lines
// of header (ECMA-262 CreateDynamicFunction): its line numbers are offset by two
const HEADER_LINES = 2;

/** Where each frame of the code is, innermost first */
function codePositions(stack: string | undefined): string[] {
  return [...(stack ?? "").matchAll(new RegExp(CODE_FRAME.source, "gm"))]
    .map(([, line, column]) => ({ line: Number(line) - HEADER_LINES, column }))
    .filter(({ line }) => line >= 1)
    .map(({ line, column }) => `line ${line}, column ${column}`);
}

/** Where the innermost frame of the code is, if the stack has one */
function codePosition(stack: string | undefined): string | undefined {
  const [, line, column] = CODE_FRAME.exec(stack ?? "") ?? [];
  const codeLine = Number(line) - HEADER_LINES;
  return codeLine >= 1 ? `line ${codeLine}, column ${column}` : undefined;
}

const MAX_CAUSES = 5;

/** What led to the error, such as the network failure under a request error */
function causesOf(error: Error): { text: string; inner: string[] }[] {
  const causes: { text: string; inner: string[] }[] = [];
  const seen = new Set<unknown>([error]);
  let cause = attempt(() => error.cause);
  while (cause !== undefined && !seen.has(cause) && causes.length < MAX_CAUSES) {
    seen.add(cause);
    if (!(cause instanceof Error)) {
      causes.push({ text: inspectSafely(cause), inner: [] });
      break;
    }
    const current: Error = cause;
    causes.push({ text: summarize(current) ?? "(an error that cannot be read)", inner: innerErrorsOf(current) });
    cause = attempt(() => current.cause);
  }
  return causes;
}
