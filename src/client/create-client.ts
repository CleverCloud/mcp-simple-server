import { CcApiClient } from "@clevercloud/client/cc-api-client.js";
import { FileStore } from "@clevercloud/client/cc-api-file-store.js";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import type { Config } from "../config.ts";

/**
 * The folder of the caches: XDG_CACHE_HOME, unless it is empty or relative,
 * which the XDG Base Directory specification says to ignore
 */
export function cacheHome(env: NodeJS.ProcessEnv = process.env): string {
  const xdgCacheHome = env.XDG_CACHE_HOME;
  return xdgCacheHome && isAbsolute(xdgCacheHome) ? xdgCacheHome : join(homedir(), ".cache");
}

export function createClient(config: Config): CcApiClient {
  // Resource ID cache belongs in XDG_CACHE_HOME, not config
  const cacheDir = join(cacheHome(), "mcp-simple-server");
  mkdirSync(cacheDir, { recursive: true });

  const storePath = join(cacheDir, "resource-id-cache.json");

  return new CcApiClient({
    authMethod: {
      type: "api-token",
      apiToken: config.apiToken,
    },
    resourceIdResolverStore: new FileStore(storePath),
  });
}
