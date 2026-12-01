import { CcApiClient } from "@clevercloud/client/cc-api-client.js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Config } from "../config.ts";

/**
 * The folder of the caches: XDG_CACHE_HOME, unless it is empty or relative,
 * which the XDG Base Directory specification says to ignore
 */
export function cacheHome(env: NodeJS.ProcessEnv = process.env): string {
  const xdgCacheHome = env.XDG_CACHE_HOME;
  return xdgCacheHome && isAbsolute(xdgCacheHome) ? xdgCacheHome : join(homedir(), ".cache");
}

/**
 * The file where the client keeps the owner of each resource. Each account has
 * its own, named after a hash of the token, never after the token itself.
 */
export function resourceIdCachePath(apiToken: string, env: NodeJS.ProcessEnv = process.env): string {
  const account = createHash("sha256").update(apiToken).digest("hex").slice(0, 16);
  return join(cacheHome(env), "mcp-simple-server", `resource-id-cache-${account}.json`);
}

/**
 * A JSON file store that never fails the request it serves: the cache only
 * saves requests. A file it can't read, parse, or recognize reads as empty, a
 * write that fails is dropped, and a write replaces the file at once, so that
 * two servers writing together never leave it half written.
 */
export class BestEffortFileStore<T> {
  readonly #path: string;
  readonly #isValid: (data: unknown) => data is T;

  constructor(path: string, isValid: (data: unknown) => data is T) {
    this.#path = path;
    this.#isValid = isValid;
  }

  read(): T | undefined {
    try {
      const data: unknown = JSON.parse(readFileSync(this.#path, "utf-8"));
      return this.#isValid(data) ? data : undefined;
    } catch {
      return undefined;
    }
  }

  write(data: T): void {
    const temporaryPath = `${this.#path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      writeFileSync(temporaryPath, JSON.stringify(data));
      renameSync(temporaryPath, this.#path);
    } catch {
      try {
        rmSync(temporaryPath, { force: true });
      } catch {}
    }
  }

  flush(): void {
    try {
      rmSync(this.#path, { force: true });
    } catch {}
  }
}

// The client doesn't export the type of its index: it is read from its options
type CcApiConfig = NonNullable<ConstructorParameters<typeof CcApiClient>[0]>;
type ResourceIdIndex = Awaited<ReturnType<NonNullable<CcApiConfig["resourceIdResolverStore"]>["read"]>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether `data` has the shape of the index the client keeps: one it doesn't
 * recognize, from another version or damaged, would fail every command that
 * resolves an owner
 */
export function isResourceIdIndex(data: unknown): data is NonNullable<ResourceIdIndex> {
  if (!isRecord(data) || !isRecord(data.ownerIdIndex) || !isRecord(data.addonsIndex)) return false;
  const { ownerIdIndex, addonsIndex } = data;
  const owners = ["applicationIds", "addonIds", "addonRealIds", "addonProviderIds", "oauthConsumerIds"];
  const addons = ["addonIds", "addonRealIds"];
  return owners.every((key) => isRecord(ownerIdIndex[key])) && addons.every((key) => isRecord(addonsIndex[key]));
}

export function createClient(config: Config): CcApiClient {
  return new CcApiClient({
    authMethod: {
      type: "api-token",
      apiToken: config.apiToken,
    },
    resourceIdResolverStore: new BestEffortFileStore(resourceIdCachePath(config.apiToken), isResourceIdIndex),
  });
}
