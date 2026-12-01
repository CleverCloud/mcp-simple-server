# mcp-simple-server

An [MCP](https://modelcontextprotocol.io/) server that gives AI agents the whole [Clever Cloud](https://www.clever.cloud/) API and its documentation in three tools.

One tool per API endpoint would load hundreds of descriptions into every session of the agent. Here, the agent searches the commands it needs, then writes JavaScript that calls them through [`@clevercloud/client`](https://github.com/CleverCloud/clever-client.js). Cloudflare named this pattern ["Code Mode"](https://blog.cloudflare.com/code-mode-mcp/). The server needs no infrastructure: it runs on your machine, like [Clever Tools](https://www.clever.cloud/developers/doc/cli/).

> [!IMPORTANT]
> This project is early software, maintained by Clever Cloud. Read its [security model](#security-model) first.
>
> Then try it on an organisation you can afford to break.

## Requirements

- Node.js 26 or later
- A Clever Cloud API token, from the [API tokens](https://console.clever-cloud.com/users/me/api-tokens) page of the Console or `clever tokens create`

The [Clever Cloud documentation](https://www.clever.cloud/developers/doc/account-billing/user/#sign-in-from-your-tools) explains how to create such a token.

## Installation

```bash
git clone https://github.com/CleverCloud/mcp-simple-server.git
cd mcp-simple-server
npm clean-install
```

`npm clean-install` installs the versions of the lockfile, then builds the server into `dist/`.

## Usage

The server reads its token from the `CLEVER_CLOUD_API_TOKEN` environment variable. Export it in your shell, then add the server to Claude Code for all your projects, from the clone:

```bash
claude mcp add --scope user clever-cloud -e 'CLEVER_CLOUD_API_TOKEN=${CLEVER_CLOUD_API_TOKEN}' -- node "$PWD/dist/index.js"
```

The single quotes keep the token out of the configuration of Claude Code, which reads the variable from its own environment. When it's unset, the server receives `${CLEVER_CLOUD_API_TOKEN}` as its token and refuses to start.

Other MCP clients run the same command, `node` with the path of `dist/index.js`, and the same variable.

Then run `/mcp` in Claude Code: `clever-cloud` shows as connected, with its three tools. Ask the agent which of your applications should be running: it calls `search`, then `execute`.

### Configuration

The server reads these environment variables:

| Variable | Default | Accepted values | Description |
| --- | --- | --- | --- |
| `CLEVER_CLOUD_API_TOKEN` | None, required | A Clever Cloud API token | The token the client signs in with |
| `CC_MCP_TIMEOUT_MS` | `30000` | 1000 to 2147483647 | Timeout of an `execute` call, in milliseconds |
| `CC_MCP_MAX_OUTPUT` | `50000` | 1000 to 10000000 | Maximum length of a tool response, in characters |
| `XDG_CACHE_HOME` | `~/.cache` | An absolute path | Where the client caches the owner of each resource, in `mcp-simple-server/`, one file per account |

The server refuses to start on a value it can't accept, and says why.

An empty or relative `XDG_CACHE_HOME` falls back to `~/.cache`.

## How it works

The agent uses three tools:

- **`search`** finds the commands that match some keywords, with their parameters and types
- **`execute`** runs JavaScript against these commands with a signed-in client, and returns the result
- **`doc`** searches the [Clever Cloud documentation](https://www.clever.cloud/developers/doc/), or reads one of its pages as Markdown

For instance, to list the applications meant to be running, the agent sends this code to `execute`:

```js
const apps = await client.send(new commands.ListApplicationCommand({ ownerId: "orga_xxx", withBranches: false }));
return apps
  .filter((app) => app.state === "SHOULD_BE_UP")
  .map(({ id, name, zone }) => ({ id, name, zone }));
```

The client finds the owner of an application or an add-on from its ID, and transforms responses and errors. `execute` reports each error with its position in the code and its causes.

The [design decisions](./docs/adr-001-code-mode-pattern.md) explain why the server works this way.

## Security model

The code sent to `execute` runs in a process of its own, which the [permission model](https://nodejs.org/api/permissions.html) of Node.js confines:

- It can't read the API token: the process starts with an empty environment
- It can't reach your files, the network, or subprocesses
- It reaches the API only through its client, whose commands the server sends
- It can still read a few facts about the machine, such as its name and the name of the user
- It can still send data out through the API, to a log drain it creates for instance

Node.js presents this model as a seat belt against mistakes, not as a barrier against hostile code.

Use the server with an agent you trust with your Clever Cloud account.

An API token acts with all the rights of its account. To limit what the agent can do:

- Create the token from a dedicated account, member only of the organisations the agent may change
- Give that account the lowest [role](https://www.clever.cloud/developers/doc/security/iam-roles/#roles-and-privileges) that does the job
- Give the token a short expiration date, and revoke it once you're done

That account keeps its own Personal Space, where the agent can act too.

A timeout or a cancellation stops the process running the code, and the requests of its client.

An operation the API already processed may have taken effect.

## Limits

- It serves a single user, over stdio: it has no HTTP transport
- It signs in with an API token only, not with OAuth
- It isn't published on npm: you install it from this repository
- Each call to `execute` starts a Node.js process, which takes about 50 ms
- At most 4 executions run at once: the others wait for one to end
- A process that holds more than 1 GB of memory, or computes for 3 s without a pause, is stopped

These two limits catch mistakes: the [design decisions](./docs/adr-001-code-mode-pattern.md#3-a-process-confined-by-the-nodejs-permission-model) tell how hostile code gets past them.

## Documentation

- The [design decisions](./docs/adr-001-code-mode-pattern.md) behind the three tools, the sandbox, and the command catalog
- The [Clever Cloud documentation](https://www.clever.cloud/developers/doc/), which the `doc` tool searches
- [`@clevercloud/client`](https://github.com/CleverCloud/clever-client.js), the client the code of `execute` uses

## Support

Report a bug or ask a question in the [issues](https://github.com/CleverCloud/mcp-simple-server/issues) of this repository.

## Contributing

The [contributing guidelines](./CONTRIBUTING.md) tell how to set up the project, check a change, and submit it.

Coding agents also read [AGENTS.md](./AGENTS.md).

## License

Apache-2.0: see the [license](./LICENSE).
