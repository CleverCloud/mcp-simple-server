import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import type { CcApiClient } from "@clevercloud/client/cc-api-client.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerExecuteTool } from "../src/tools/execute.ts";
import { createTextResult } from "../src/tools/result.ts";

/** A client whose requests never settle, recording the signal each one got */
function createPendingClient() {
  const signals: AbortSignal[] = [];
  const closedStreams: string[] = [];
  const client = {
    send: (_command: unknown, config?: { signal?: AbortSignal }) => {
      signals.push(config?.signal as AbortSignal);
      return new Promise(() => {});
    },
    stream: async (command: object) => ({
      close: () => {
        closedStreams.push(command.constructor.name);
        if (command.constructor.name === "StreamRequestsCommand") throw new Error("cannot close");
      },
    }),
  };
  return { client: client as unknown as CcApiClient, signals, closedStreams };
}

/** A client that answers like the API, with a log stream that emits two lines */
function createAnsweringClient() {
  const client = {
    send: async (command: { params: Record<string, unknown> }) => {
      if (command.constructor.name === "GetProfileCommand") return { id: "user_1", since: new Date(0) };
      if (command.constructor.name === "GetApplicationCommand") {
        throw Object.assign(new Error("The application doesn't exist"), { name: "CcHttpError", code: "HTTP_ERROR", statusCode: 404 });
      }
      throw new TypeError("fetch failed", { cause: new AggregateError([new Error("connect ECONNREFUSED")], "") });
    },
    stream: async () => {
      const listeners: ((log: unknown) => void)[] = [];
      let state = "init";
      return {
        get state() {
          return state;
        },
        retryCount: 0,
        onLog(callback: (log: unknown) => void) {
          listeners.push(callback);
          return this;
        },
        async start() {
          state = "open";
          for (const message of ["first", "second"]) for (const listener of listeners) listener({ message, date: new Date(0) });
          state = "closed";
          return { type: "LIMIT_REACHED" };
        },
        close() {},
      };
    },
  };
  return client as unknown as CcApiClient;
}

const clients: Client[] = [];

async function connect(apiClient: CcApiClient, executionTimeoutMs = 5_000) {
  const config = { apiToken: "secret-token", executionTimeoutMs, maxOutputLength: 10_000 };
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerExecuteTool(server, createTextResult(config), apiClient, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

async function execute(client: Client, code: string, options?: { signal?: AbortSignal }) {
  const result = await client.callTool({ name: "execute", arguments: { code } }, undefined, options);
  const [content] = result.content as { type: string; text: string }[];
  return { text: content?.text ?? "", isError: result.isError === true };
}

describe("execute", () => {
  afterEach(() => Promise.all(clients.splice(0).map((client) => client.close())));

  test("returns the result as JSON, followed by the console output", async () => {
    const client = await connect(createPendingClient().client);
    const { text, isError } = await execute(client, 'console.log("found", { id: 1 }); return { ok: true };');
    assert.equal(isError, false);
    assert.equal(text, 'Result:\n{\n  "ok": true\n}\n\nConsole output:\nfound { id: 1 }');
  });

  test("shares command classes that no execution can replace", async () => {
    const client = await connect(createPendingClient().client);
    await execute(client, "commands.GetProfileCommand = class {}; delete commands.ListApplicationCommand;");
    const { text } = await execute(client, "return [commands.GetProfileCommand.name, typeof commands.ListApplicationCommand];");
    assert.equal(text, 'Result:\n[\n  "GetProfileCommand",\n  "function"\n]');
  });

  test("gives the code every method of a console", async () => {
    const client = await connect(createPendingClient().client);
    const { text, isError } = await execute(
      client,
      'console.table([{ a: 1 }]); console.dir({ x: 1 }); console.count(); console.assert(false, "bad"); return 1;',
    );
    assert.equal(isError, false);
    assert.match(text, /\nConsole output:\n┌[─┬]+┐\n/);
    assert.match(text, /\n\{ x: 1 \}\ndefault: 1\n\[ERROR\] Assertion failed: bad$/);
  });

  test("traces the frames of the code only", async () => {
    const client = await connect(createPendingClient().client);
    const { text } = await execute(client, 'const where = () => console.trace("here");\nwhere();\nreturn 1;');
    assert.match(
      text,
      /\nConsole output:\n\[ERROR\] Trace: here\n\[ERROR\] {5}at line 1, column 29 of the code\n\[ERROR\] {5}at line 2, column 1 of the code$/,
    );
  });

  test("reports a result JSON cannot represent as a success", async () => {
    const client = await connect(createPendingClient().client);
    const { text, isError } = await execute(client, "const a = { n: 1n }; a.self = a; return a;");
    assert.equal(isError, false);
    assert.match(text, /^Result \(not representable as JSON\):\n<ref \*1> \{ n: 1n, self: \[Circular \*1\] \}$/);
  });

  test("reports errors with their position in the code and their causes, without the server's stack", async () => {
    const client = await connect(createPendingClient().client);
    const thrown = await execute(
      client,
      'const check = () => {\n  throw new TypeError("bad input", { cause: new Error("fetch failed", { cause: "ECONNRESET" }) });\n};\ncheck();',
    );
    assert.deepEqual(thrown, {
      text: "TypeError: bad input\n    at line 2, column 9 of the code\nCaused by: Error: fetch failed\nCaused by: 'ECONNRESET'",
      isError: true,
    });
    assert.equal((await execute(client, "return 1 +;")).text, "SyntaxError: Unexpected token ';'");
  });

  test("gives the position in the code only, not in code it evaluates, and survives errors that cannot be read", async () => {
    const client = await connect(createPendingClient().client);
    assert.equal(
      (await execute(client, "await Promise.resolve();\r\neval('\\n\\nnull.bar');")).text,
      "TypeError: Cannot read properties of null (reading 'bar')\n    at line 2, column 1 of the code",
    );
    assert.equal(
      (await execute(client, 'const e = new Error("e"); e.cause = e; throw e;')).text,
      "Error: e\n    at line 1, column 11 of the code",
    );
    assert.equal(
      // The stack reads the name too: the position is lost with it
      (await execute(client, 'const e = new Error("e"); Object.defineProperty(e, "name", { get() { throw 1; } }); throw e;')).text,
      "Error: e",
    );
    assert.equal(
      (await execute(client, 'const e = new Error("e"); Object.defineProperty(e, "cause", { get() { throw 1; } }); throw e;')).text,
      "Error: e\n    at line 1, column 11 of the code",
    );
    assert.equal(
      (await execute(client, 'const e = new Error("e"); e.message = Symbol("s"); throw e;')).text,
      "Error: Symbol(s)",
    );
    const unreadable = 'const e = new Error(); for (const key of ["name", "message", "stack"]) Object.defineProperty(e, key, { get() { throw 1; } }); throw e;';
    assert.equal((await execute(client, unreadable)).text, "Error: the code threw a value that cannot be described");
  });

  test("describes an error whose traps throw without letting it escape, token masked", async () => {
    const client = await connect(createPendingClient().client);
    const trap = '{ getPrototypeOf() { throw new Error("leak secret-token"); } }';
    for (const code of [
      `throw new Proxy(new Error("p"), ${trap});`,
      `throw new AggregateError([new Proxy({}, ${trap})], "many");`,
    ]) {
      const { text, isError } = await execute(client, code);
      assert.equal(isError, true);
      assert.ok(!text.includes("secret"), text);
    }
  });

  test("lists the errors an AggregateError holds, also as a cause", async () => {
    const client = await connect(createPendingClient().client);
    const code =
      'throw new TypeError("fetch failed", { cause: new AggregateError([new Error("connect ECONNREFUSED ::1"), new Error("connect ECONNREFUSED 127.0.0.1")], "") });';
    assert.equal(
      (await execute(client, code)).text,
      "TypeError: fetch failed\n    at line 1, column 7 of the code\nCaused by: AggregateError: \n  - Error: connect ECONNREFUSED ::1\n  - Error: connect ECONNREFUSED 127.0.0.1",
    );
  });

  test("times out, and aborts the requests even when the code doesn't pass the signal", async () => {
    const { client: apiClient, signals } = createPendingClient();
    const client = await connect(apiClient, 1_000);
    const { text, isError } = await execute(client, "await client.send(new commands.GetProfileCommand());");
    assert.equal(isError, true);
    assert.match(text, /^Error: the execution timed out after 1000 ms\. .* check the current state before retrying\.$/);
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, true);
  });

  test("aborts the requests when the MCP client cancels the call", async () => {
    const { client: apiClient, signals } = createPendingClient();
    const client = await connect(apiClient);
    const cancellation = new AbortController();
    const call = execute(client, "await client.send(new commands.GetProfileCommand());", { signal: cancellation.signal });
    while (signals.length === 0) await new Promise((resolve) => setImmediate(resolve));
    cancellation.abort("the user stopped it");
    await assert.rejects(call);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(signals[0]?.aborted, true);
    // The code catches an error, not the string the MCP client gave as a reason
    assert.ok(signals[0]?.reason instanceof Error);
    assert.equal(signals[0]?.reason.name, "AbortError");
  });

  test("closes the streams left open, including one still opening when the execution ends", async () => {
    const { client: apiClient, closedStreams } = createPendingClient();
    const client = await connect(apiClient);
    await execute(
      client,
      'await client.stream(new commands.StreamApplicationRuntimeLogCommand({ applicationId: "app_1" })); client.stream(new commands.StreamAddonRuntimeLogCommand({ addonId: "addon_1" })); return null;',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(closedStreams.sort(), ["StreamAddonRuntimeLogCommand", "StreamApplicationRuntimeLogCommand"]);
  });

  test("aborts the requests still running once the execution is over", async () => {
    const { client: apiClient, signals } = createPendingClient();
    const client = await connect(apiClient);
    const { isError } = await execute(client, "client.send(new commands.GetProfileCommand()); return 1;");
    assert.equal(isError, false);
    assert.equal(signals[0]?.aborted, true);
  });

  test("keeps a successful result when closing a stream fails", async () => {
    const { client: apiClient, closedStreams } = createPendingClient();
    const client = await connect(apiClient);
    const { text, isError } = await execute(
      client,
      'await client.stream(new commands.StreamRequestsCommand({ ownerId: "orga_1" })); await client.stream(new commands.StreamApplicationAccessLogCommand({ applicationId: "app_1" })); return 1;',
    );
    assert.deepEqual({ text, isError }, { text: "Result:\n1", isError: false });
    assert.deepEqual(closedStreams.sort(), ["StreamApplicationAccessLogCommand", "StreamRequestsCommand"]);
  });

  test("masks the API token in the console output before cutting it", async () => {
    const client = await connect(createPendingClient().client);
    const { text } = await execute(client, 'console.log("x".repeat(9_990) + "secret-token"); return 1;');
    assert.ok(!text.includes("secret"));
    assert.ok(text.length <= 10_000);
  });

  test("keeps the console output visible next to a result too large for the budget", async () => {
    const client = await connect(createPendingClient().client);
    const { text } = await execute(client, 'console.error("IMPORTANT"); return "y".repeat(20_000);');
    assert.match(text, /^Result:\n"y+\n\.\.\. \(cut to the output budget\)\n\nConsole output:\n\[ERROR\] IMPORTANT$/);
    assert.ok(text.length <= 10_000);
  });

  test("masks the API token in a large result before cutting it", async () => {
    const client = await connect(createPendingClient().client);
    const { text } = await execute(client, 'console.log("logged"); return "y".repeat(7_490) + "secret-token" + "y".repeat(5_000);');
    assert.ok(!text.includes("secret"));
    assert.ok(text.length <= 10_000);
  });

  test("keeps the console output within the output budget", async () => {
    const client = await connect(createPendingClient().client);
    const { text } = await execute(client, 'for (let i = 0; i < 10_000; i++) console.log("line", i); return 1;');
    assert.match(text, /^Result:\n1\n\nConsole output:\nline 0\n/);
    assert.ok(text.length <= 10_000);
  });
});

describe("execute, in its sandbox", () => {
  afterEach(() => Promise.all(clients.splice(0).map((client) => client.close())));

  test("runs the code without the token, the files, the network or subprocesses", async () => {
    const client = await connect(createPendingClient().client);
    const env = await execute(client, "return Object.keys(process.env).filter((name) => !name.startsWith('__CF'));");
    assert.equal(env.text, "Result:\n[]");
    for (const code of [
      'process.getBuiltinModule("node:fs").readFileSync("/etc/hosts");',
      'process.getBuiltinModule("node:fs").writeFileSync("sandbox-escape", "x");',
      'process.getBuiltinModule("node:child_process").execSync("id");',
      'await new Promise((resolve, reject) => process.getBuiltinModule("node:net").connect(80, "127.0.0.1", resolve).on("error", reject));',
    ]) {
      const { text, isError } = await execute(client, code);
      assert.equal(isError, true, code);
      assert.match(text, /Access to this API has been restricted/, code);
    }
  });

  test("relays results, errors with their causes, and the events of a stream", async () => {
    const client = await connect(createAnsweringClient());
    assert.equal(
      (await execute(client, "const p = await client.send(new commands.GetProfileCommand()); return [p.id, p.since instanceof Date];")).text,
      'Result:\n[\n  "user_1",\n  true\n]',
    );
    assert.equal(
      (await execute(client, "\nawait client.send(new commands.GetOrganisationCommand({ id: 'orga_1' }));")).text,
      "TypeError: fetch failed\n    at line 2, column 14 of the code\nCaused by: AggregateError: \n  - Error: connect ECONNREFUSED",
    );
    const code =
      'const stream = await client.stream(new commands.StreamApplicationRuntimeLogCommand({ applicationId: "app_1" }));\n' +
      "const logs = [];\nstream.onLog((log) => logs.push(log.message));\nconst end = await stream.start();\nreturn { logs, end, state: stream.state };";
    assert.equal(
      (await execute(client, code)).text,
      'Result:\n{\n  "logs": [\n    "first",\n    "second"\n  ],\n  "end": {\n    "type": "LIMIT_REACHED"\n  },\n  "state": "closed"\n}',
    );
  });

  test("stops the events of a stream as soon as the code closes it", async () => {
    const client = await connect(createAnsweringClient());
    const code =
      'const stream = await client.stream(new commands.StreamApplicationRuntimeLogCommand({ applicationId: "app_1" }));\n' +
      "const logs = [];\nstream.onLog((log) => { logs.push(log.message); stream.close(); });\nawait stream.start();\nreturn logs;";
    assert.equal((await execute(client, code)).text, 'Result:\n[\n  "first"\n]');
  });

  test("gives the code the code and the HTTP status of a client error", async () => {
    const client = await connect(createAnsweringClient());
    const code =
      'try { await client.send(new commands.GetApplicationCommand({ applicationId: "app_1" })); } catch (error) { return [error.name, error.code, error.statusCode]; }';
    assert.equal((await execute(client, code)).text, 'Result:\n[\n  "CcHttpError",\n  "HTTP_ERROR",\n  404\n]');
  });

  test("closes what the permission model leaves open: node:sqlite, signals and priorities", async () => {
    const client = await connect(createPendingClient().client);
    const code =
      'const os = await import("node:os");\n' +
      'let priority; try { os.setPriority(process.ppid, 19); priority = "set"; } catch (error) { priority = error.message; }\n' +
      'return [typeof process.getBuiltinModule("node:sqlite"), typeof process.kill, priority];';
    assert.equal(
      (await execute(client, code)).text,
      'Result:\n[\n  "undefined",\n  "undefined",\n  "os.setPriority is not available in the sandbox"\n]',
    );
  });

  test("keeps the console output of a run that times out", async () => {
    const client = await connect(createPendingClient().client, 1_000);
    const { text } = await execute(client, 'console.log("step 1 done");\nawait new Promise(() => {});');
    assert.match(text, /^Error: the execution timed out after 1000 ms\..*\n\nConsole output:\nstep 1 done$/s);
  });

  test("ends a process that sends an unexpected message", async () => {
    const client = await connect(createPendingClient().client);
    const { text } = await execute(client, 'process.send({ type: "forged" });\nawait new Promise(() => {});');
    assert.match(text, /^Error: the process running the code ended before it returned: it sent an unexpected message\./);
  });

  test("ends a process that uses too much memory outside of its heap", async () => {
    const client = await connect(createPendingClient().client, 10_000);
    const { text } = await execute(client, "const buffers = [];\nfor (let i = 0; i < 3; i++) buffers.push(Buffer.alloc(400e6, 1));\nawait new Promise(() => {});");
    assert.match(text, /^Error: the process running the code ended before it returned: it used more than 1024 MB of memory\./);
  });

  test("ends a process that gives no sign of life, blocked or silenced, even when it hides its memory", async () => {
    const client = await connect(createPendingClient().client, 20_000);
    const started = Date.now();
    const blocked = await execute(client, "const end = Date.now() + 15_000;\nwhile (Date.now() < end) {}\nreturn 1;");
    assert.match(blocked.text, /: it gave no sign of life for 3 s/);
    assert.ok(Date.now() - started < 8_000, "the busy process was stopped long before the timeout");
    const silenced = await execute(
      client,
      "process._send = () => true;\nconst buffers = [];\nfor (let i = 0; i < 3; i++) { buffers.push(Buffer.alloc(400e6, 1)); await new Promise((resolve) => setTimeout(resolve, 50)); }\nawait new Promise(() => {});",
    );
    assert.match(silenced.text, /: it used more than 1024 MB of memory\./);
    const wasm = await execute(
      client,
      'const vm = await import("node:vm");\nlet context; try { vm.runInNewContext("WebAssembly"); context = "reached"; } catch (error) { context = error.message; }\nreturn [typeof WebAssembly, context];',
    );
    assert.equal(wasm.text, 'Result:\n[\n  "undefined",\n  "vm.runInNewContext is not available in the sandbox"\n]');
  });

  test("keeps the console lines out of the count of messages", async () => {
    const client = await connect(createPendingClient().client);
    const { text, isError } = await execute(client, "for (let i = 0; i < 60_000; i++) console.log();\nreturn 1;");
    assert.equal(isError, false);
    assert.match(text, /^Result:\n1\n\nConsole output:\n/);
  });

  test("tells when a run timed out while it waited for a free slot", async () => {
    const slow = await connect(createPendingClient().client, 3_000);
    const quick = await connect(createPendingClient().client, 500);
    const running = Array.from({ length: 4 }, () => execute(slow, "await new Promise(() => {});"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { text } = await execute(quick, "return 1;");
    assert.match(text, /^Error: the execution timed out after 500 ms while it waited for one of the executions already running to end: it never started\.$/);
    await Promise.all(running);
  });

  test("runs at most 4 executions at once, the others waiting their turn", async () => {
    const client = await connect(createPendingClient().client);
    const started = Date.now();
    const runs = await Promise.all(
      Array.from({ length: 5 }, () => execute(client, "await new Promise((resolve) => setTimeout(resolve, 400)); return 1;")),
    );
    assert.ok(runs.every(({ text }) => text === "Result:\n1"));
    assert.ok(Date.now() - started >= 800, "the fifth run waited for one of the first four");
  });

  test("refuses a value that isn't a command", async () => {
    const client = await connect(createAnsweringClient());
    const { text } = await execute(client, "await client.send({ params: {} });");
    assert.match(text, /^TypeError: The client takes a command built from commands/);
  });

  test("stops code that keeps the CPU busy, and answers other calls meanwhile", async () => {
    const client = await connect(createPendingClient().client, 1_000);
    const started = Date.now();
    const busy = execute(client, "while (true) {}");
    const other = await execute(client, "return 1;");
    assert.equal(other.text, "Result:\n1");
    assert.ok(Date.now() - started < 1_000, "the other call didn't wait for the busy one");
    assert.match((await busy).text, /^Error: the execution timed out after 1000 ms\./);
  });

  test("reports a process the code ended, and keeps what it threw outside of its flow", async () => {
    const client = await connect(createPendingClient().client);
    assert.match((await execute(client, "process.exit(3);")).text, /^Error: the process running the code ended before it returned: exit code 3\./);
    const { text, isError } = await execute(
      client,
      'setTimeout(() => { throw new Error("late"); });\nawait new Promise((resolve) => setTimeout(resolve, 20));\nreturn 1;',
    );
    assert.equal(isError, false);
    assert.match(text, /\nConsole output:\n\[ERROR\] Uncaught Error: late\n {4}at line 1, column 26 of the code$/);
  });
});
