# Sheberhana

[![CI](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml/badge.svg)](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml)

**[Try the live demo](https://kabylbekuly.github.io/sheberhana/demo/)** — the real interface in your browser, on a made-up
project; nothing is saved · [About](https://kabylbekuly.github.io/sheberhana/) · [Русская версия](README.ru.md)

Sheberhana is a task board that runs on your Mac and gets your projects built by Claude Code agents. You put tasks on
the board; agents take them one by one, each in its own git branch, worktree and sandbox. Finished work is reviewed and
merged into main through a queue. You answer the agents' questions and approve.

*Шеберхана* is Kazakh for "workshop".

![The board of the demo project: new tasks waiting for their dependencies, one in progress, one paused with a question, six done](site/img/board.jpg)

> The interface and most of the documentation are in Russian for now. Issues and pull requests in English are welcome,
> and translating the interface is one of the most useful ways to help — see [CONTRIBUTING.md](CONTRIBUTING.md).

## How it works

1. **Describe the work.** Write a task yourself or talk it through in the project chat: the lead model splits it into
   tasks, each with the files it may touch and a definition of done.
2. **An agent takes it.** Each task gets its own worktree and branch `task/<ID>`, inside a macOS sandbox (Seatbelt) that
   hides your keys and your other projects. The model is picked by the task's complexity.
3. **It gets checked.** Review "lenses" read the diff. When an agent needs a decision, the task pauses and the question
   shows up under "Waiting for me" (and in Telegram, if you connect it).
4. **It lands on main.** A merge queue merges finished tasks one at a time, so parallel branches don't trip over each other.

Along the way Sheberhana records tokens and dollars for every run, keeps a knowledge base of project pages and decisions
that agents read before they start, and exposes the board to Claude and other assistants over MCP.

## Requirements

- macOS (the service runs under launchd and agents run in the Seatbelt sandbox);
- Node.js 24 or newer (the service uses the built-in `node:sqlite`);
- git;
- the Claude Code CLI (`claude`), signed in. Agents use your subscription; an Anthropic API key is optional.

Linux is not supported yet: `install` only builds the site, the service has to be started by hand, and agents refuse to
start without the macOS sandbox (`SHEBERHANA_ALLOW_UNSANDBOXED=1` overrides that, at your own risk). Help here is very
welcome.

## Install

```bash
npx sheberhana
```

That is the whole install. It first checks Node, git and Claude Code and says what to install if something is missing.
The command copies the app to `~/.sheberhana/app/<version>` (Node does not run TypeScript
from `node_modules`), installs the service's dependencies there, registers and starts the launchd service, and opens the
board in your browser, signed in. The site comes prebuilt in the package. It is safe to run again. The service listens on
`http://127.0.0.1:4310` only, starts at login and restarts after a crash.

The other commands work the same way (`npx sheberhana status`); to type just `sheberhana`, install the command once:
`npm i -g sheberhana`.

### From source

```bash
git clone https://github.com/Kabylbekuly/sheberhana.git
cd sheberhana/app
npm link              # puts the `sheberhana` command on your PATH; or call bin/sheberhana
sheberhana install
```

From a clone, `install` also builds the site, and `update` takes the new version with `git pull`.

## Everyday commands

| Command | What it does |
| --- | --- |
| `sheberhana status` | whether the service is up, its version, how many agents are busy |
| `sheberhana open` | open the board in your browser, signed in |
| `sheberhana update` | the new version (from npm, or `git pull` and a build in a clone), restart; the database is kept |
| `sheberhana stop` / `start` / `restart` | stop, start, restart the service |
| `sheberhana logs [-f]` | the last lines of the service log |
| `sheberhana doctor` | check the machine: Node, git, Claude Code and its sign-in, other engines, with what to install |
| `sheberhana uninstall` | remove the service; your data stays |

`update`, `stop` and `restart` refuse when a restart would cut off running work (live agents, unmerged tasks) and name
it; `--force` skips the check.

## Your first project

Start with the demo: on the empty board, **Try it on a demo project** creates a tiny practice repository in
`~/sheberhana-demo` with one easy task and starts an agent on it right away. In a few minutes you see the whole path —
task, agent, check, merged into `main` — without touching your own code. Next to it the board shows which engines are
installed and can check that Claude answers.

Then your own repository:

1. Connect it with the wizard on the site: it looks at the folder and suggests the check and setup commands.
2. Create a task, or describe what you want in the project chat.
3. Start an agent. It takes the task, does it in its own branch, and the result goes through review and the merge queue.

A step-by-step guide, with what to do when a task won't start or gets paused, is in [docs/GUIDE.en.md](docs/GUIDE.en.md).

## Where your data lives

Everything is in `~/.sheberhana`: the SQLite database, settings, the local access token, the service log and, after
`npx sheberhana`, the app itself (`app/`; older versions are not removed yet). Daily backups and a copy before every
migration go to `~/.sheberhana/backups/`. `update` and `uninstall` never touch the database.

## Documentation

- [docs/GUIDE.en.md](docs/GUIDE.en.md) — the user guide: from install to the first merged task, and common problems
  (also [in Russian](docs/GUIDE.md));
- [app/README.en.md](app/README.en.md) — commands, addresses, API, sandbox, data (also [in Russian](app/README.md));
- [docs/MCP.md](docs/MCP.md) — connecting Claude and other assistants over MCP (in Russian);
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to set up a development copy and send a change;
- [docs/TRANSLATING.md](docs/TRANSLATING.md) — how to translate a screen of the interface;
- [SECURITY.md](SECURITY.md) — how to report a vulnerability.

Status: a personal project, used daily by its author; expect rough edges.

## License

MIT — see [LICENSE](LICENSE).
