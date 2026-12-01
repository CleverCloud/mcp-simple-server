import { fork } from "node:child_process";
import { join } from "node:path";

import type { CcApiClient } from "@clevercloud/client/cc-api-client.js";

import { createExecutionClient } from "../client/execution-client.ts";
import { commands } from "../commands/command-registry.ts";
import { cutText, inspectSafely } from "../tools/result.ts";
import type { ChildMessage, ErrorData, ParentMessage, StreamStatus } from "./protocol.ts";

// The runner and the one module it imports, from the sources or from dist/
const EXTENSION = import.meta.filename.endsWith(".ts") ? ".ts" : ".js";
const RUNNER = join(import.meta.dirname, `code-runner${EXTENSION}`);
const READABLE = [RUNNER, join(import.meta.dirname, "..", "tools", `result${EXTENSION}`)];
const EXEC_ARGV = [
  "--permission",
  ...READABLE.map((path) => `--allow-fs-read=${path}`),
  // node:sqlite opens files despite the permission model
  "--no-experimental-sqlite",
  // WebAssembly memory escapes the reports of the process: the runner removes
  // WebAssembly, and this caps each memory at 64 MB should code reach it anyway
  "--wasm-max-mem-pages=1024",
  // Beyond this heap, the process ends instead of the machine swapping
  "--max-old-space-size=512",
];
// Buffers live outside the heap: the process reports its whole memory, ended beyond this
const MAX_MEMORY_MB = 1024;
// The reports of memory are the sign of life of the process: it ends after this long without one
const MAX_SILENCE_MS = 3_000;
const SILENCE_CHECK_MS = 500;
// Executions beyond this count wait for a running one to end
const MAX_RUNNING = 4;
// Beyond this count of messages, the process floods the server rather than runs code.
// Console lines count apart: the runner stops sending them once the budget is spent.
const MAX_MESSAGES = 50_000;
const MAX_LINES_PAST_BUDGET = 1_000;

const COMMAND_NAMES = Object.keys(commands);
const STREAM_CALLS = new Set(["start", "close", "pause", "resume"]);
const STREAM_LISTENERS = new Set(["on", "onOpen", "onRetry", "onLog", "onRequests"]);
const MAX_CAUSES = 5;

type Stream = Awaited<ReturnType<CcApiClient["stream"]>>;
type CommandClass = new (params: unknown) => never;

/** What the run gave, with the console lines the code wrote until it ended */
export type SandboxOutcome = { lines: string[]; omitted: number } & (
  | { kind: "done"; ok: boolean; text: string }
  // Started is false when the run waited for a free slot, and never ran
  | { kind: "aborted"; started: boolean }
  | { kind: "ended"; reason: string }
);

let running = 0;
const waiting: (() => void)[] = [];

/** Waits for a free slot, unless `signal` aborts first; true once it holds one */
async function acquire(signal: AbortSignal): Promise<boolean> {
  if (running < MAX_RUNNING) {
    running++;
    return true;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const take = () => {
    signal.removeEventListener("abort", giveUp);
    running++;
    resolve(true);
  };
  const giveUp = () => {
    waiting.splice(waiting.indexOf(take), 1);
    resolve(false);
  };
  waiting.push(take);
  signal.addEventListener("abort", giveUp, { once: true });
  return promise;
}

function release() {
  running--;
  waiting.shift()?.();
}

/**
 * Runs `code` in a process of its own, which the permission model of Node.js
 * confines: no token, no file, no network, no subprocess. Its client asks this
 * process to send each command and to drive each stream, with the real client.
 * When `signal` aborts, on timeout or cancellation, the process is killed,
 * even if its code keeps the CPU busy, and its requests and streams with it.
 *
 * Every message from that process comes from code the server doesn't trust:
 * each is checked before anything runs, and the process ends on one it doesn't
 * expect.
 */
export async function runInSandbox(
  code: string,
  { client, signal, maxOutputLength }: { client: CcApiClient; signal: AbortSignal; maxOutputLength: number },
): Promise<SandboxOutcome> {
  if (!(await acquire(signal))) return { kind: "aborted", started: false, lines: [], omitted: 0 };
  try {
    return await runInChild(code, { client, signal, maxOutputLength });
  } finally {
    release();
  }
}

function runInChild(
  code: string,
  { client, signal, maxOutputLength }: { client: CcApiClient; signal: AbortSignal; maxOutputLength: number },
): Promise<SandboxOutcome> {
  if (signal.aborted) return Promise.resolve({ kind: "aborted", started: false, lines: [], omitted: 0 });
  const child = fork(RUNNER, [], {
    execArgv: EXEC_ARGV,
    // Nothing of the environment of the server, its token first
    env: {},
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const execution = createExecutionClient(client, signal);
  const streams = new Map<number, Stream>();
  let nextStreamId = 0;
  let messages = 0;
  // The console lines the process sent, within the budget
  const lines: string[] = [];
  let size = 0;
  let omitted = 0;

  return new Promise<SandboxOutcome>((resolve) => {
    let settled = false;
    const finish = (
      outcome:
        | { kind: "done"; ok: boolean; text: string; omitted: number }
        | { kind: "aborted"; started: true }
        | { kind: "ended"; reason: string },
    ) => {
      if (settled) return;
      settled = true;
      clearInterval(silenceCheck);
      signal.removeEventListener("abort", onAbort);
      execution.close();
      child.kill("SIGKILL");
      const total = omitted + ("omitted" in outcome ? outcome.omitted : 0);
      resolve({ ...outcome, lines, omitted: total });
    };
    const end = (reason: string) => finish({ kind: "ended", reason });
    const onAbort = () => finish({ kind: "aborted", started: true });
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => end(error.message));
    child.on("exit", (exitCode, exitSignal) => end(exitSignal ?? `exit code ${exitCode}`));
    let lastSign = Date.now();
    const silenceCheck = setInterval(() => {
      if (Date.now() - lastSign > MAX_SILENCE_MS) end(`it gave no sign of life for ${MAX_SILENCE_MS / 1000} s, as code that blocks it with a long computation does`);
    }, SILENCE_CHECK_MS);

    const post = (message: ParentMessage) => {
      if (settled || !child.connected) return;
      try {
        child.send(message);
      } catch (error) {
        // A value structured cloning can't carry: the code gets an error instead
        if (message.type === "reply" && message.ok) {
          post({ type: "reply", id: message.id, ok: false, error: { name: "DataCloneError", message: inspectSafely(error) } });
        }
      }
    };
    const reply = async (id: number, run: () => Promise<{ value: unknown; streamId?: number }>) => {
      try {
        const { value, streamId } = await run();
        const stream = streamId === undefined ? undefined : streams.get(streamId);
        post({ type: "reply", id, ok: true, value, ...(stream && { streamId, streamStatus: statusOf(stream) }) });
      } catch (error) {
        post({ type: "reply", id, ok: false, error: toErrorData(error) });
      }
    };

    child.on("message", (message: ChildMessage) => {
      if (settled) return;
      if (!isRecord(message)) return end("it sent an unexpected message");
      if (message.type !== "console" && ++messages > MAX_MESSAGES) return end(`it sent more than ${MAX_MESSAGES} messages`);
      switch (message.type) {
        case "console":
          if (typeof message.line !== "string") return end("it sent an unexpected message");
          if (size >= maxOutputLength) {
            if (++omitted > MAX_LINES_PAST_BUDGET) end("it sent console lines past the output budget");
            return;
          }
          lines.push(cutText(message.line, maxOutputLength - size));
          size += lines.at(-1)!.length + 1;
          return;
        case "memory":
          if (typeof message.bytes !== "number") return end("it sent an unexpected message");
          lastSign = Date.now();
          if (message.bytes > MAX_MEMORY_MB * 1024 * 1024) end(`it used more than ${MAX_MEMORY_MB} MB of memory`);
          return;
        case "done":
          if (typeof message.text !== "string") return end("it sent an unexpected message");
          finish({
            kind: "done",
            ok: message.ok === true,
            // The process cuts its text already: these cuts only hold a forged message in check
            text: cutText(message.text, 2 * maxOutputLength),
            omitted: Math.min(Number(message.omitted) || 0, MAX_MESSAGES),
          });
          return;
        case "send":
          if (!isId(message.id)) return end("it sent an unexpected message");
          void reply(message.id, async () => ({ value: await execution.client.send(commandFrom(message)) }));
          return;
        case "stream":
          if (!isId(message.id)) return end("it sent an unexpected message");
          void reply(message.id, async () => {
            const stream = await execution.client.stream(commandFrom(message) as never);
            const streamId = nextStreamId++;
            streams.set(streamId, stream);
            return { value: { streamId, ...statusOf(stream) }, streamId };
          });
          return;
        case "streamCall":
          if (!isId(message.id)) return end("it sent an unexpected message");
          void reply(message.id, async () => {
            const stream = streams.get(message.streamId);
            if (!stream || !STREAM_CALLS.has(message.method)) throw new TypeError(`Unknown stream call ${String(message.method)}`);
            const args = Array.isArray(message.args) ? message.args.slice(0, 1) : [];
            const method = (stream as unknown as Record<string, (...args: unknown[]) => unknown>)[message.method]!;
            return { value: await method.apply(stream, args), streamId: message.streamId };
          });
          return;
        case "listen":
          listen(message);
          return;
        default:
          end("it sent an unexpected message");
      }
    });

    /** Relays the events of a stream to a listener of the code */
    function listen({ streamId, listenerId, method, eventType }: Extract<ChildMessage, { type: "listen" }>) {
      const stream = streams.get(streamId) as unknown as Record<string, unknown> | undefined;
      if (!stream || !isId(listenerId) || !STREAM_LISTENERS.has(method) || typeof stream[method] !== "function") return;
      const forward = (args: unknown[]) =>
        post({ type: "event", streamId, listenerId, args, streamStatus: statusOf(stream as unknown as Stream) });
      if (method === "on") {
        if (typeof eventType !== "string") return;
        (stream.on as (type: string, callback: (event: { type: string; data: unknown }) => void) => void).call(
          stream,
          eventType,
          (event) => forward([{ type: event.type, data: event.data }]),
        );
      } else {
        (stream[method] as (callback: (...args: unknown[]) => void) => void).call(stream, (...args) => forward(args));
      }
    }

    post({ type: "run", code, commandNames: COMMAND_NAMES, maxOutputLength });
  });
}

/** The command the code asked for, built from its name and params once checked */
function commandFrom({ name, params }: { name: unknown; params: unknown }): never {
  if (typeof name !== "string" || !Object.hasOwn(commands, name)) throw new TypeError(`Unknown command ${String(name)}`);
  if (params !== undefined && !isRecord(params)) throw new TypeError(`The params of ${name} must be an object`);
  const Command = (commands as unknown as Record<string, CommandClass>)[name]!;
  return new Command(params ?? {});
}

function statusOf(stream: Stream): StreamStatus {
  return { state: stream.state, retryCount: stream.retryCount };
}

/** The error, with its causes and what the client errors tell, as data the code can rebuild */
function toErrorData(error: unknown, depth = 0): ErrorData {
  if (!(error instanceof Error)) return { name: "Error", message: inspectSafely(error) };
  const data: ErrorData = { name: String(error.name), message: String(error.message) };
  const { code, statusCode, networkCode } = error as { code?: unknown; statusCode?: unknown; networkCode?: unknown };
  if (typeof code === "string") data.code = code;
  if (typeof statusCode === "number") data.statusCode = statusCode;
  if (typeof networkCode === "string") data.networkCode = networkCode;
  if (depth < MAX_CAUSES && error.cause !== undefined) data.cause = toErrorData(error.cause, depth + 1);
  if (error instanceof AggregateError && depth < MAX_CAUSES) {
    data.errors = [...(error.errors as unknown[])].slice(0, 10).map((inner) => toErrorData(inner, MAX_CAUSES));
  }
  return data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return Number.isSafeInteger(value);
}
