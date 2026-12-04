# Contributing to Sheberhana

Thanks for taking a look. Sheberhana is a small project with one maintainer, so focused changes with a clear reason
are the easiest to review and merge. Issues and pull requests are welcome in English or Russian.

## Good places to start

- **Issues labelled [`good first issue`](https://github.com/Kabylbekuly/sheberhana/labels/good%20first%20issue)**:
  small, self-contained, with the files to look at named in the issue.
- **Translation.** The interface and most docs are in Russian. Translating a screen of the interface (one screen is
  one small pull request, see [docs/TRANSLATING.md](docs/TRANSLATING.md)) or a document helps every new user.
- **Linux support.** The service runs under launchd and agents run in the macOS Seatbelt sandbox. A systemd unit and a
  Linux sandbox (bubblewrap, landlock or similar) would open the project to many more people.
- **Bugs you hit.** If something breaks on your machine, an issue with the steps and the service log
  (`sheberhana logs`) is already a contribution.

If you plan something larger than a bug fix, open an issue first so we can agree on the approach before you spend time
on it.

## Set up a development copy

You need macOS, Node.js 24+, git, and (to run real agents) the Claude Code CLI signed in.

```bash
git clone https://github.com/Kabylbekuly/sheberhana.git
cd sheberhana/app
npm ci
SHEBERHANA_HOME=$(mktemp -d) npm run dev
```

`npm run dev` starts the service (`app/server`, restarts on change) and the site with hot reload
(`http://127.0.0.1:4311`); Ctrl+C stops both. `SHEBERHANA_HOME` keeps this copy's database and token apart from a
Sheberhana you may already run. If that one occupies port 4310, add `SHEBERHANA_PORT=4320` to the command: the site's
dev proxy reads the same variable.

### A populated board without spending tokens

```bash
npm run build                  # the demo serves the built site
node scripts/demo/serve.ts     # http://127.0.0.1:4399
```

This starts a separate instance in a temporary folder with a made-up project, a few agents and a fake engine that
"works" on tasks without calling any model. The script prints the line to paste into the browser console to sign in.
It is also how the [live demo](https://kabylbekuly.github.io/sheberhana/demo/) snapshot is recorded.

## Before you open a pull request

Run, from `app/`:

```bash
npm run typecheck
npm test
```

CI runs the same steps on macOS for every pull request. To iterate on one area:

```bash
(cd server && node --test test/api-kb.test.ts)   # one service test file (node:test)
(cd web && npx vitest run src/demo)              # site tests under a folder (Vitest)
```

## Project layout

| Path | What lives there |
| --- | --- |
| `app/server` | the service: Fastify, SQLite via `node:sqlite`, the runner that starts agents, git and merge queue, MCP server |
| `app/web` | the site: React 19, Vite, react-router, TanStack Query, Tailwind |
| `app/shared` | types and schemas used by both the service and the site |
| `app/scripts` | the `sheberhana` command, launchd setup, dev helpers, the demo recorder |
| `site/` | the landing page published on GitHub Pages |
| `docs/` | design notes, glossary of interface terms, MCP guide |

## Conventions

- **TypeScript everywhere**, run directly by Node 24 (no build step for the service).
- **Tests come with the change.** Service, shared and scripts use the Node test runner (`node --test`); the site uses
  Vitest. A bug fix includes a test that fails without it.
- **Files stay short.** A test caps files in `app/server/src` at 500 lines (some runner files lower). Split a file
  rather than raising the cap.
- **Migrations are append-only.** Add a new entry at the end of `MIGRATIONS` in `app/server/src/db/migrations.ts`; never
  edit a released one.
- **Interface wording** follows [docs/GLOSSARY.md](docs/GLOSSARY.md): one concept, one word.
- **Comments and commit messages** in the existing code are mostly Russian. Write yours in English or Russian, whichever
  is clearer for you.
- **No secrets, tokens or personal data** in code, tests, fixtures or screenshots.

## Pull requests

- One topic per pull request; describe what changes for the user and why.
- Link the issue it closes (`Closes #12`).
- Screenshots for interface changes help a lot.
- Keep the diff focused: unrelated formatting or refactoring makes review slower.

## Security

Please do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
