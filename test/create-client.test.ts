import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { cacheHome } from "../src/client/create-client.ts";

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
