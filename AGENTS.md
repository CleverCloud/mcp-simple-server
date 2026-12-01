# AGENTS.md

The rules of the project apply to coding agents. The [README](./README.md) describes the project and its security model, and the [contributing guidelines](./CONTRIBUTING.md) give the checks and the conventions.

## Before you report a change as done

- Run the [checks of the continuous integration](./CONTRIBUTING.md#check-your-change), in their order
- Update the README when a change touches a tool, its behavior, or an environment variable
- Update the [design decisions](./docs/adr-001-code-mode-pattern.md) when a change reverses one of them
- Say which checks you couldn't run, and why

## What the code doesn't tell

- Node.js runs the sources unbuilt: relative imports end in `.ts`, and `enum`, `namespace`, and parameter properties fail
- Run the tests with `npm test`: `node --test` alone skips the build, and `test/server.test.ts` then tests a stale `dist/`
- The catalog and the registry are generated: a wrong command description comes from `@clevercloud/client`, and gets fixed there
- Tool descriptions reach the context of the agent in every session: keep them short
- Stdout carries the MCP messages: log with `console`, which goes to stderr, never with `process.stdout`
- `src/sandbox/code-runner.ts` may import only built-ins and `src/tools/result.ts`: the sandbox lets it read no other file
- The messages of that process come from untrusted code: `src/sandbox/sandbox.ts` checks each one before acting on it
- The permission model misses some built-ins, such as `node:sqlite` or `process.kill`: check a new one in the sandbox

## Boundaries

You may edit `src/` (except its generated files), `test/`, and `docs/`, and run `npm run check`, whose tests need no real account.

Ask before you:

- Add or upgrade a dependency
- Change the name, the parameters, or the output format of a tool, which the agents of users rely on
- Change the workflow of the continuous integration
- Push, tag, or publish

Never:

- Run the server, or the code of `execute`, with the token of a real account the maintainer didn't give you
- Commit a token or a `.env` file
