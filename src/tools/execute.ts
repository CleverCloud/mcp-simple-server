import type { CcApiClient } from "@clevercloud/client/cc-api-client.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Config } from "../config.ts";
import { runInSandbox } from "../sandbox/sandbox.ts";
import { cutText, inspectSafely, maskToken, type TextResult } from "./result.ts";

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
      description: `Run JavaScript against the Clever Cloud API with a pre-authenticated client. The code is the body of an async function: \`return\` the result, it is sent back as JSON. It runs in a separate process, without access to files, the network, or subprocesses: only the client reaches the API.

In scope:
- client.send(command): runs an API command, resolves to its result
- client.stream(command): opens a stream command (see below)
- commands: every command class, e.g. commands.ListApplicationCommand; find them and their params with the search tool
- console: its output is sent back with the result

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
- The process has a 512 MB heap, and is stopped after 3 s of synchronous work without a pause.
- Times out after ${config.executionTimeoutMs / 1000}s. A timed out or cancelled run may already have changed things: check before retrying.`,
      inputSchema: {
        code: z
          .string()
          .describe("Body of an async function, with client, commands and console in scope. Use `return` to send back a result."),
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
    const outcome = await runInSandbox(code, { client, signal, maxOutputLength: config.maxOutputLength });
    const mask = (text: string) => maskToken(text, config.apiToken);
    const respond = (text: string, isError: boolean) =>
      textResult(composeOutput(mask(text), outcome.lines.map(mask), outcome.omitted, config.maxOutputLength), isError);
    switch (outcome.kind) {
      case "aborted": {
        const isTimeout = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
        const what = isTimeout ? `timed out after ${config.executionTimeoutMs} ms` : "was cancelled";
        if (!outcome.started) {
          return respond(
            `Error: the execution ${what} while it waited for one of the executions already running to end: it never started.`,
            true,
          );
        }
        return respond(
          `Error: the execution ${what}. Its process was stopped and its client requests aborted, but some operations may already have taken effect: check the current state before retrying.`,
          true,
        );
      }
      case "ended":
        return respond(
          `Error: the process running the code ended before it returned: ${outcome.reason}. It may have called process.exit() or run out of memory.`,
          true,
        );
      case "done":
        return respond(outcome.text, !outcome.ok);
    }
  }
}

/**
 * A signal that aborts along with `signal`, always with an Error as its
 * reason: the MCP SDK cancels a call with the reason its client gave, a string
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
 * The result followed by the console output, within `budget` characters. Both
 * come masked. When they don't fit together, the console keeps up to a quarter
 * of the budget: what the code logged, an error for instance, stays visible
 * next to a large result.
 */
function composeOutput(result: string, lines: string[], omitted: number, budget: number): string {
  if (lines.length === 0) return result;
  const notice = omitted > 0 ? `\n... (${omitted} more lines omitted)` : "";
  const output = `\n\nConsole output:\n${lines.join("\n")}${notice}`;
  if (result.length + output.length <= budget) return result + output;

  const cutNotice = "\n... (cut to the output budget)";
  const resultRoom = budget - Math.min(output.length, Math.floor(budget / 4));
  const shownResult = result.length <= resultRoom ? result : cutText(result, resultRoom - cutNotice.length) + cutNotice;
  const outputRoom = budget - shownResult.length;
  const shownOutput = output.length <= outputRoom ? output : cutText(output, outputRoom - cutNotice.length) + cutNotice;
  return shownResult + shownOutput;
}
