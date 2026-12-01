import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { createTextResult } from "../src/tools/result.ts";
import { registerSearchTool } from "../src/tools/search.ts";

describe("search", () => {
  const client = new Client({ name: "test", version: "0.0.0" });
  before(async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerSearchTool(server, createTextResult({ apiToken: "secret-token", maxOutputLength: 100_000 }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });
  after(() => client.close());

  const search = async (query: string) => {
    const result = await client.callTool({ name: "search", arguments: { query } });
    const [content] = result.content as { text: string }[];
    return { text: content?.text ?? "", isError: result.isError === true };
  };

  test("rejects a blank query", async () => {
    const { isError } = await search("   ");
    assert.equal(isError, true);
  });

  test("renders a command with its params, alternatives and types", async () => {
    const { text } = await search("CreateOrganisationCommand");
    assert.match(text, /^Found 1 command\(s\):\n\n## CreateOrganisationCommand\nCreates an organisation/);
    assert.match(text, /\n {2}name: string — /);
    assert.match(text, /\n {2}country\?: string — /);
    assert.match(text, /\nAlso required, at least one of: \(country\) \| \(company, vat\)\n/);
    assert.match(text, /\nUsage: await client\.send\(new commands\.CreateOrganisationCommand\(\{ \.\.\. \}\)\)$/);
  });

  test("defines the named types a command uses", async () => {
    const { text } = await search("CreateApplicationCommand");
    assert.match(text, /\nTypes:\n(?: {2}.+\n)* {2}EnvironmentVariable = \{ name: string; value: string; \}\n/);
  });

  test("details at most 10 commands, those named after the query first", async () => {
    const { text } = await search("application");
    assert.match(text, /^Found \d+ commands, showing 10\. The \d+ others are in these categories: .+\. Refine the query/);
    assert.equal(text.match(/^## /gm)?.length, 10);
    assert.match(text.split("## ")[1] ?? "", /^\w*Application\w*Command\n/);
  });

  test("ignores punctuation and a final plural", async () => {
    assert.match((await search("environment-variable")).text, /^Found \d+ command\(s\):\n\n## \w*EnvironmentVariable\w*Command\n/);
    assert.match((await search("logs")).text, /^Found \d+ commands, showing 10\..*\n\n## \w*Log\w*Command\n/);
    assert.equal((await search("---")).isError, true);
  });

  test("leaves out the words that say nothing of what the query looks for", async () => {
    assert.match((await search("how can I delete the application")).text, /^Found \d+ commands.*\n\n## DeleteApplicationCommand\n/);
    assert.match((await search("addresses")).text, /\n## \w*Address\w*Command\n/);
    // Stop words don't take the place of the terms that count
    assert.match((await search(`${"the ".repeat(20)}CreateOrganisationCommand`)).text, /^Found 1 command\(s\):/);
  });

  test("leaves out short words that tell nothing, and leads with the command named after the query", async () => {
    assert.match((await search("read the environment of an application")).text, /\n## GetEnvironmentCommand\n/);
    assert.match((await search("my add-ons")).text, /^Found \d+ commands.*\n\n## \w*Addon\w*Command\n/);
    assert.match((await search("list my organisations")).text, /^Found \d+ commands.*\n\n## ListOrganisationCommand\n/);
  });

  test("completes a short list with the commands holding some of the terms", async () => {
    const { text } = await search("recent logs of my application");
    assert.match(text, /^Found 1 command\(s\):\n\n## ListLogDrainCommand\n/);
    assert.match(text, /\n\nThese hold only some of the terms, best first:\n\n## \w+\n[\s\S]*\n## StreamApplicationRuntimeLogCommand\n/);
    assert.equal(text.match(/^## /gm)?.length, 10);
  });

  test("refuses a query too long to be a search", async () => {
    assert.equal((await search("x ".repeat(300))).isError, true);
  });

  test("ranks the commands holding some of the terms when none holds them all", async () => {
    const { text, isError } = await search("create postgresql addon");
    assert.equal(isError, false);
    assert.match(text, /^No command matches every term of "create postgresql addon": these match some of them, best first\.\n/);
    assert.match(text, /\n## CreateAddonCommand\n/);
  });

  test("suggests the categories when nothing matches", async () => {
    const { text, isError } = await search("no-such-thing");
    assert.equal(isError, false);
    assert.match(text, /^No commands found for query "no-such-thing"\. Try broader terms like a category name: addon, /);
  });
});
