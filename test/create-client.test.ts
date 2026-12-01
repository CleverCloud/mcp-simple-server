import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { BestEffortFileStore, cacheHome, isResourceIdIndex, resourceIdCachePath } from "../src/client/create-client.ts";

describe("cacheHome", () => {
  test("reads XDG_CACHE_HOME", () => {
    assert.equal(cacheHome({ XDG_CACHE_HOME: "/var/cache/user" }), "/var/cache/user");
  });

  for (const value of [undefined, "", "relative/cache"]) {
    test(`falls back to ~/.cache when XDG_CACHE_HOME is ${JSON.stringify(value)}`, () => {
      assert.equal(cacheHome({ XDG_CACHE_HOME: value }), join(homedir(), ".cache"));
    });
  }
});

describe("resourceIdCachePath", () => {
  test("gives each account its own file, named without the token", () => {
    const env = { XDG_CACHE_HOME: "/var/cache/user" };
    const first = resourceIdCachePath("first-secret-token", env);
    assert.match(first, /^\/var\/cache\/user\/mcp-simple-server\/resource-id-cache-[0-9a-f]{16}\.json$/);
    assert.notEqual(first, resourceIdCachePath("second-secret-token", env));
    assert.doesNotMatch(first, /secret/);
  });
});

const isApp = (data: unknown): data is { app: string } =>
  typeof data === "object" && data !== null && typeof (data as { app?: unknown }).app === "string";

describe("BestEffortFileStore", () => {
  const folder = mkdtempSync(join(tmpdir(), "mcp-simple-server-store-"));
  after(() => rmSync(folder, { recursive: true, force: true }));

  test("writes, reads and flushes, creating the folder first", () => {
    const store = new BestEffortFileStore(join(folder, "nested", "cache.json"), isApp);
    assert.equal(store.read(), undefined);
    store.write({ app: "orga_1" });
    assert.deepEqual(store.read(), { app: "orga_1" });
    assert.deepEqual(readdirSync(join(folder, "nested")), ["cache.json"], "no temporary file is left behind");
    store.flush();
    assert.equal(store.read(), undefined);
  });

  test("reads a file it can't parse as empty, and replaces it on the next write", () => {
    const path = join(folder, "truncated.json");
    writeFileSync(path, '{"app":');
    const store = new BestEffortFileStore(path, isApp);
    assert.equal(store.read(), undefined);
    store.write({ app: "orga_2" });
    assert.deepEqual(store.read(), { app: "orga_2" });
  });

  test("reads a file of another shape as empty", () => {
    const path = join(folder, "other-shape.json");
    writeFileSync(path, '{"ownerIdIndex":{}}');
    assert.equal(new BestEffortFileStore(path, isApp).read(), undefined);
  });

  test("drops a write it can't make", () => {
    const store = new BestEffortFileStore(join(folder, "truncated.json", "below-a-file.json"), isApp);
    assert.doesNotThrow(() => store.write({ app: "orga_3" }));
    assert.equal(store.read(), undefined);
    assert.doesNotThrow(() => store.flush());
  });
});

describe("isResourceIdIndex", () => {
  const index = {
    ownerIdIndex: { applicationIds: {}, addonIds: {}, addonRealIds: {}, addonProviderIds: {}, oauthConsumerIds: {} },
    addonsIndex: { addonIds: {}, addonRealIds: {} },
  };

  test("recognizes the index of the client", () => {
    assert.equal(isResourceIdIndex(index), true);
  });

  for (const data of [{}, [], "x", null, { ownerIdIndex: {} }, { ...index, addonsIndex: { addonIds: {} } }]) {
    test(`rejects ${JSON.stringify(data)}`, () => {
      assert.equal(isResourceIdIndex(data), false);
    });
  }
});
