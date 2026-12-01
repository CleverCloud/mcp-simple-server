# ADR-001: Code Mode Pattern for Clever Cloud MCP Server

## Status

Accepted

## Context

We need an MCP server that gives LLM agents access to the full Clever Cloud API (~177 commands across 43 categories when this was decided). The traditional approach of exposing one MCP tool per API endpoint would create 177+ tool definitions, consuming tens of thousands of tokens in every LLM context window just for tool descriptions.

We made previous tests of very simple MCP servers relying on generic tools. Cloudflare explored a comparable approach they named "Code Mode" for their MCP server: instead of many tools, expose just two (`search` + `execute`) that let the LLM discover API endpoints and compose calls by writing code. They reported reducing their context usage by 99.9%.

However, Cloudflare's implementation relies on processing a raw OpenAPI specification and running code in sandboxed Cloudflare Workers. Our situation differs: we have `@clevercloud/client`, a strongly-typed TypeScript client with a command pattern, LLM-ready documentation, and we can run locally on the user's machine as we do with Clever Tools.

## Decisions

### 1. Three-tool Code Mode architecture

**Decision**: Expose exactly three MCP tools — `search`, `execute`, and `doc`.

- `search`: text-based filtering over a static command catalog
- `execute`: runs JavaScript code with a pre-authenticated `CcApiClient` and all command classes in scope
- `doc`: searches the index of the Clever Cloud documentation, its `llms.txt`, or fetches a page as markdown

`doc` loads the index on first use, and asks for markdown through content negotiation (`Accept: text/markdown`).

**Rationale**: ~177 commands at ~100 tokens each = ~17,000 tokens per context. Three tools with concise descriptions use ~700 tokens total. Measured again in December 2026, with `@clevercloud/client` 12.6.13: 257 commands at ~110–125 tokens each would take ~28,000–32,000 tokens, and the three tools take ~1,000. The LLM discovers what it needs on demand via `search` (for API commands) or `doc` (for conceptual guidance — runtimes, add-ons, environment variables, deployment model, etc.) that the API catalog alone doesn't expose.

### 2. Use `@clevercloud/client` commands directly (no OpenAPI spec processing)

**Decision**: The execute tool exposes the command classes of the client, such as `ListApplicationCommand`, rather than raw REST calls.

**Rationale**: The command classes provide:
- Automatic `ownerId` resolution from `applicationId`/`addonId`
- Response transformation and error mapping
- Typed parameters (surfaced in the catalog for the LLM)
- No need to download, parse, resolve `$ref`s, and pre-process an OpenAPI spec

This is simpler than the OpenAPI-spec-based variant, which requires a spec processor and a cron job to stay in sync.

### 3. A process confined by the Node.js permission model

**Decision**: Run the code as the body of an `AsyncFunction` in a child process, started with `--permission` and an empty environment. The process may read its own module and one helper, nothing else: no network, no subprocess. Its client sends each command to the server over IPC, and the server sends it with the real client, which holds the token.

**Rationale**: Until December 2026, the code ran in the server process, without a sandbox. The server is local, and the agent that drives it often has broader access to the machine. Tests then showed what this cost:

- The code could read the token and send it elsewhere: masking only caught exact copies
- A timeout could not stop the code, and a CPU-bound loop blocked the whole server
- A throw from a timer, or output on stdout, could stop the server or break its MCP channel

The permission model of Node.js 26 removes these risks for the price of a process per execution, about 50 ms, and of an IPC protocol. A timeout or a cancellation now kills the process.

**Limits**: Node.js presents its permission model as a seat belt against mistakes, not as a barrier against hostile code.

The model has gaps, which the server and the runner close by hand:

- `node:sqlite` reads and writes files despite the model: the process starts with `--no-experimental-sqlite`
- Signals and priorities escape the model: the runner removes `process.kill` and `os.setPriority` before the code runs
- The heap limit leaves out Buffers: the process reports its memory, and the server stops it beyond 1 GB
- The code could silence these reports or block the process: the server stops it after 3 s without one
- WebAssembly memory escapes the reports: the runner removes WebAssembly and the new contexts of `node:vm`

These limits stop accidents, not hostile code, which can still get past them:

- It can allocate a lot of memory within those 3 s
- It can send reports of its own, which keep it alive and understate its memory
- It can hold memory in Blobs, which the reports don't count

Only a measure taken by the server, through the operating system, would close these gaps.

A strong isolation would need separate V8 isolates or a container: heavier, and not needed for a single-user tool driven by a trusted agent.

A configurable timeout (`CC_MCP_TIMEOUT_MS`, default 30s) and the MCP cancellation stop the process and abort its requests. An operation the API already processed may have taken effect.

### 4. API Token authentication only

**Decision**: Support only `api-token` authentication, not OAuth v1.

**Rationale**: OAuth v1 PLAINTEXT requires a multi-step browser flow with consumer key/secret exchange. This is incompatible with a headless MCP server invoked by a CLI tool. API tokens are:
- Simple to create (one step in the Clever Cloud console, or `clever tokens create`)
- Given an expiration date, and revocable
- Passed via a single environment variable

An API token acts with all the rights of its account: it can't be limited to some organisations or some operations. Limiting what the agent can do goes through the account that creates the token, its organisations and its roles, as the [README](../README.md#security-model) explains.

### 5. Static command catalog generated by a script

**Decision**: A script reads the type declarations of `@clevercloud/client` through the TypeScript checker to generate a JSON catalog and a TypeScript command registry. Both are committed to git, and the CI checks they are up to date.

**Rationale**:
- No runtime introspection or dynamic import overhead
- The catalog format is optimized for the `search` tool: class name, category, description, params, and named types
- Regenerated only when upgrading `@clevercloud/client`
- `@clevercloud/client` is pinned to an exact version: it removes commands in patch releases, which would break the registry
- The command registry uses static imports for fast startup and TypeScript verification

### 6. Eager command class loading

**Decision**: All command classes are statically imported at startup into a flat `Record<string, CommandClass>`.

**Rationale**: The MCP server is a long-running process. Loading all commands at startup (~50–70 ms, measured in December 2026 with 257 commands) avoids per-call dynamic import latency. The LLM accesses commands as `commands.ListApplicationCommand` — a direct, unambiguous mapping from search results to executable code.

## Consequences

- LLM agents can access the full Clever Cloud API surface with minimal token overhead
- Adding new commands requires regenerating the catalog (`npm run generate-catalog`)
- Upgrading `@clevercloud/client` can remove or rename commands that agents used: the diff of the catalog shows them
- No type safety on LLM-generated code (errors are caught at runtime and returned to the LLM)
- Each execution starts a process: about 50 ms, small next to an API call
- Every message from that process comes from untrusted code, and the server checks it
- No multi-tenant safety — this is a single-user, local-execution tool by design
