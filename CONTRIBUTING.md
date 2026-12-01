# Contributing guidelines

This file tells how to change mcp-simple-server, check the change, and submit it. Its rules apply to people and to coding agents alike. The [README](./README.md) gives the requirements and the installation.

## Propose a change

Report a bug or propose a feature in the [issues](https://github.com/CleverCloud/mcp-simple-server/issues). A change to the name, the parameters, or the output of a tool affects the agents of every user: discuss it in an issue first.

## Set up the project

Install the project as the [README](./README.md#installation) explains.

An MCP client can then run the sources without a build: give it `src/index.ts` instead of `dist/index.js`.

## Check your change

Run the checks of the continuous integration, in this order:

```bash
npm run check
npm run generate-catalog
git diff --exit-code -- src/catalog/command-catalog.json src/commands/command-registry.ts
```

`npm run check` checks the types, builds the server, and runs the tests.

`git diff` then fails when the generated files differ from those the client produces.

The tests use a fake token and a mocked network: they don't prove that a command works against the real API.

## Upgrade the client

Two files are generated from the types of `@clevercloud/client`, and must not be edited by hand:

- `src/catalog/command-catalog.json`, the command catalog
- `src/commands/command-registry.ts`, the command registry

To upgrade the client:

1. Set its new version in `package.json`, without a range: the client removes commands in patch releases
2. Run `npm install`, then `npm run generate-catalog`
3. Commit the version and the generated files together

## Commit messages

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), on one line:

```text
feat(search): rank and cap results, and reject blank queries
fix(doc): point to the new address of a moved page and return markdown pages only
chore(deps): update dependencies, pin the client and regenerate the catalog
docs: rename CLAUDE.md to AGENTS.md
```

## Open a pull request

Open the pull request against `main`. The continuous integration runs the checks above on it.
