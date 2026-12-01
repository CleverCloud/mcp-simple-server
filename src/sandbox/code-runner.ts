/**
 * Runs the code of one execution, in a process the permission model of
 * Node.js confines: no token, no file but the two this module reads, no
 * network, no subprocess. The client the code gets only asks the server, over
 * IPC, to send commands and to drive streams: the server holds the real client
 * and its token.
 *
 * This module may import nothing but Node.js built-ins and `../tools/result.ts`:
 * the sandbox lets it read these two files only.
 */
import { Console } from "node:console";
import { Writable } from "node:stream";
import { formatWithOptions } from "node:util";

import { cutText, INSPECT_OPTIONS, inspectSafely } from "../tools/result.ts";
import type { ErrorData, ParentMessage, RunMessage } from "./protocol.ts";

const AsyncFunction = async function () {}.constructor as new (
  ...params: string[]
) => (...args: unknown[]) => Promise<unknown>;
// Names the code in stack traces, to tell its frames apart from the others
const SOURCE_URL = "execute-tool-code";
// Marks a command built in the sandbox with the name of its class
const COMMAND = Symbol("command");

let budget = 0;
let size = 0;
let omitted = 0;

// --- The client: every call is a request to the server ---

const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void; site: Error }>();
const listeners = new Map<number, (...args: unknown[]) => void>();
// The status of each stream, and whether the code closed it: its events then stop at once, as with the client
const streams = new Map<number, { state: unknown; retryCount: unknown; closed?: boolean }>();
let nextId = 0;

function request(message: Record<string, unknown>): Promise<unknown> {
  const id = nextId++;
  // Where the code made the call, for the position of an error it gets back
  const site = new Error();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, site });
    process.send!({ ...message, id });
  });
}

function commandOf(command: unknown): { name: string; params: unknown } {
  const name = (command as { [COMMAND]?: unknown } | null)?.[COMMAND];
  if (typeof name !== "string") throw new TypeError("The client takes a command built from commands, such as new commands.GetProfileCommand()");
  return { name, params: (command as { params: unknown }).params };
}

const client = Object.freeze({
  send: async (command: unknown) => request({ type: "send", ...commandOf(command) }),
  stream: async (command: unknown) => {
    const { streamId, state, retryCount } = (await request({ type: "stream", ...commandOf(command) })) as {
      streamId: number;
      state: unknown;
      retryCount: unknown;
    };
    return createStream(streamId, { state, retryCount });
  },
});

/** A stream whose methods drive the one the server opened */
function createStream(streamId: number, status: { state: unknown; retryCount: unknown; closed?: boolean }) {
  streams.set(streamId, status);
  const call = (method: string, args: unknown[] = []) => request({ type: "streamCall", streamId, method, args });
  // close, pause and resume return at once, like those of the client: a failure is logged
  const fireAndForget = (method: string) => (reason?: unknown) => {
    call(method, reason === undefined ? [] : [reason]).catch((error) => log("[ERROR] ", `${method} failed: ${describe(error)}`));
  };
  const stream = {
    get state() {
      return status.state;
    },
    get retryCount() {
      return status.retryCount;
    },
    start: () => call("start"),
    close: (reason?: unknown) => {
      status.closed = true;
      status.state = "closed";
      fireAndForget("close")(reason);
    },
    pause: () => {
      if (status.state !== "closed") status.state = "paused";
      fireAndForget("pause")();
    },
    resume: fireAndForget("resume"),
    on: (type: string, callback: (event: unknown) => void) => listen(streamId, "on", callback, type),
    onOpen: (callback: () => void) => listen(streamId, "onOpen", callback),
    onRetry: (callback: (retry: unknown) => void) => listen(streamId, "onRetry", callback),
    onLog: (callback: (log: unknown) => void) => listen(streamId, "onLog", callback),
    onRequests: (callback: (requests: unknown) => void) => listen(streamId, "onRequests", callback),
  };
  function listen(id: number, method: string, callback: (...args: never[]) => void, eventType?: string) {
    if (typeof callback !== "function") throw new TypeError(`${method} takes a function`);
    const listenerId = nextId++;
    listeners.set(listenerId, callback as (...args: unknown[]) => void);
    process.send!({ type: "listen", streamId: id, listenerId, method, eventType });
    return stream;
  }
  return Object.freeze(stream);
}

/** One class per command, whose instances only carry their name and params to the server */
function commandClasses(names: string[]): Readonly<Record<string, unknown>> {
  const classes: Record<string, unknown> = {};
  for (const name of names) {
    classes[name] = {
      [name]: class {
        readonly params: unknown;
        readonly [COMMAND] = name;
        constructor(params: unknown = {}) {
          this.params = params;
        }
      },
    }[name];
  }
  return Object.freeze(classes);
}

/** An error the server sent back, rebuilt with its causes, positioned where the code made the call */
function toError(data: ErrorData, site?: Error): Error {
  const cause = data.cause === undefined ? undefined : toError(data.cause);
  const error =
    data.errors === undefined
      ? new Error(data.message, cause === undefined ? undefined : { cause })
      : new AggregateError(
          data.errors.map((inner) => toError(inner)),
          data.message,
          cause === undefined ? undefined : { cause },
        );
  error.name = data.name;
  const { code, statusCode, networkCode } = data;
  Object.assign(error, { ...(code !== undefined && { code }), ...(statusCode !== undefined && { statusCode }), ...(networkCode !== undefined && { networkCode }) });
  if (site?.stack) error.stack = `${data.name}: ${data.message}\n${site.stack.split("\n").slice(1).join("\n")}`;
  return error;
}

// --- The console: lines kept within the budget, sent to the server as they come ---

/**
 * Sends a line of the console to the server as soon as it is written: the
 * server keeps it even if the run then times out or ends the process
 */
function log(prefix: string, text: string) {
  if (size >= budget) {
    omitted++;
    return;
  }
  const line = cutText(prefix + text, budget - size);
  // The newline joining the lines counts too
  size += line.length + 1;
  process.send!({ type: "console", line });
}

function createConsole() {
  const writer =
    (prefix: string) =>
    (...args: unknown[]) =>
      log(prefix, formatWithOptions(INSPECT_OPTIONS, ...args));
  // The other methods of a console, such as table, dir, time, count or
  // assert, come from a console of their own, whose output joins the lines
  const sink = (prefix: string) =>
    new Writable({
      write(chunk, _encoding, done) {
        for (const line of String(chunk).replace(/\n$/, "").split("\n")) log(prefix, line);
        done();
      },
    });
  const others = new Console({ stdout: sink(""), stderr: sink("[ERROR] "), inspectOptions: INSPECT_OPTIONS });
  return {
    ...Object.fromEntries(Object.entries(others).filter(([, method]) => typeof method === "function")),
    log: writer(""),
    info: writer(""),
    debug: writer(""),
    warn: writer("[WARN] "),
    error: writer("[ERROR] "),
    // The frames of the code only: the others are the runner's
    trace: (...args: unknown[]) => {
      log("[ERROR] ", args.length > 0 ? `Trace: ${formatWithOptions(INSPECT_OPTIONS, ...args)}` : "Trace");
      for (const position of codePositions(new Error().stack)) log("[ERROR] ", `    at ${position} of the code`);
    },
  };
}

// --- The result and the errors, as text ---

function formatResult(result: unknown): string {
  try {
    return `Result:\n${JSON.stringify(result, null, 2) ?? "undefined"}`;
  } catch {
    // Cyclic or BigInt values: the code did run, only JSON cannot represent its result
    return `Result (not representable as JSON):\n${inspectSafely(result)}`;
  }
}

/** What `read` returns, or undefined if it throws */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

// The error comes from the code, so may have getters that throw: each part is
// read on its own, and only a part that can't be read is left out
function describe(error: unknown): string {
  return attempt(() => describeError(error)) ?? "Error: the code threw a value that cannot be described";
}

/** The error, where it was thrown in the code and what caused it */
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
  const inner = errors.slice(0, MAX_INNER_ERRORS).map((item) => {
    const text = attempt(() => (item instanceof Error ? summarize(item) : inspectSafely(item)));
    return `  - ${text ?? "(an error that cannot be read)"}`;
  });
  if (errors.length > MAX_INNER_ERRORS) inner.push(`  - and ${errors.length - MAX_INNER_ERRORS} more`);
  return inner;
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
  return codePositions(stack)[0];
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

// --- The run ---

/**
 * Closes what the permission model leaves open:
 * - Signals and priorities, with which the code could stop the server or any
 *   process of the user
 * - WebAssembly, whose memory the reports of the process don't count, and the
 *   new contexts of node:vm, each of which would bring its own. Node.js strips
 *   the types of this module with WebAssembly: it goes once the module runs.
 *
 * `node:sqlite`, which reads and writes files despite the model, is turned off
 * by the server, with `--no-experimental-sqlite`.
 */
function harden() {
  const refuse = (name: string) => () => {
    throw new Error(`${name} is not available in the sandbox`);
  };
  for (const name of ["kill", "_kill"]) delete (process as unknown as Record<string, unknown>)[name];
  Object.assign(process.getBuiltinModule("node:os"), { setPriority: refuse("os.setPriority") });
  delete (globalThis as { WebAssembly?: unknown }).WebAssembly;
  const vm = process.getBuiltinModule("node:vm");
  Object.assign(vm, { createContext: refuse("vm.createContext"), runInNewContext: refuse("vm.runInNewContext") });
  Object.defineProperty(vm.Script.prototype, "runInNewContext", { value: refuse("vm.Script#runInNewContext") });
  // The ESM namespaces, which `import("node:os")` gives, follow suit
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}

// How often the process tells the server the memory it holds
const MEMORY_REPORT_MS = 250;

/**
 * Tells the server, every so often, the memory the process holds: its heap and
 * the memory outside of it, Buffers included, which the heap limit doesn't
 * cover. The reports are also its sign of life: the server stops a process
 * that sends none for a while, because its code blocks it or silenced them.
 * The functions are taken before the code runs, down to the internal send
 * that `process.send` calls, which the code could replace.
 */
function reportMemory() {
  const memoryUsage = process.memoryUsage.bind(process);
  const send = (process as unknown as { _send: (...args: unknown[]) => unknown })._send.bind(process);
  const report = () => {
    const { heapTotal, external } = memoryUsage();
    send({ type: "memory", bytes: heapTotal + external }, undefined, {}, undefined);
  };
  report();
  setInterval(report, MEMORY_REPORT_MS);
}

async function run({ code, commandNames, maxOutputLength }: RunMessage) {
  reportMemory();
  harden();
  budget = maxOutputLength;
  let ok = true;
  let text: string;
  try {
    const fn = new AsyncFunction("client", "commands", "console", `${code}\n//# sourceURL=${SOURCE_URL}`);
    text = formatResult(await fn(client, commandClasses(commandNames), createConsole()));
  } catch (error) {
    ok = false;
    text = describe(error);
  }
  // Twice the budget leaves the server room to cut it with the console
  process.send!({ type: "done", ok, text: cutText(text, 2 * maxOutputLength), omitted });
}

// Code may throw outside of its own flow, from a timer or a stream listener:
// the error joins its console output instead of ending the run
process.on("uncaughtException", (error) => log("[ERROR] ", `Uncaught ${describe(error)}`));
process.on("unhandledRejection", (reason) => log("[ERROR] ", `Unhandled rejection: ${describe(reason)}`));

process.on("message", (message: ParentMessage) => {
  switch (message.type) {
    case "run":
      void run(message);
      return;
    case "reply": {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      const status = message.streamStatus;
      const known = typeof message.streamId === "number" ? streams.get(message.streamId) : undefined;
      if (status && known) Object.assign(known, status);
      if (message.ok) waiting.resolve(message.value);
      else waiting.reject(toError(message.error, waiting.site));
      return;
    }
    case "event": {
      const status = streams.get(message.streamId);
      if (!status || status.closed) return;
      Object.assign(status, message.streamStatus);
      const listener = listeners.get(message.listenerId);
      if (!listener) return;
      try {
        listener(...message.args);
      } catch (error) {
        log("[ERROR] ", `Uncaught in a stream listener: ${describe(error)}`);
      }
      return;
    }
  }
});
