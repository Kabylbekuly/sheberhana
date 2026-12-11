# Sheberhana

[![CI](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml/badge.svg)](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml)

### → [kabylbekuly.github.io/sheberhana](https://kabylbekuly.github.io/sheberhana/) — what it is, how it works, all the details
### → [Live demo](https://kabylbekuly.github.io/sheberhana/demo/) — the real interface in your browser, on a made-up project; nothing is saved

[Русская версия](README.ru.md)

Sheberhana is a task board that runs on your Mac and gets your projects built by Claude Code agents. You put tasks on
the board; agents take them one by one, each in its own git branch, worktree and sandbox. Finished work is reviewed and
merged into main through a queue. You answer the agents' questions and approve. *Шеберхана* is Kazakh for "workshop".

![The board of the demo project: new tasks waiting for their dependencies, one in progress, one paused with a question, six done](site/img/board.jpg)

## Quick start

You need macOS, Node.js 24+, git and the [Claude Code](https://claude.com/claude-code) CLI, signed in.

<!-- npx-after-publish -->
```bash
git clone https://github.com/Kabylbekuly/sheberhana.git
cd sheberhana/app
npm link
sheberhana install
```

`sheberhana install` checks the machine, installs and starts the local service, and opens the board in your browser. On
the empty board, **Try it on a demo project** shows the whole path — task, agent, check, merged — in a few minutes.

<!-- npx-after-publish -->
Then: `sheberhana status`, `sheberhana open`, `sheberhana update`, `sheberhana doctor`. All commands, Telegram, where your
data lives and the docs are [on the site](https://kabylbekuly.github.io/sheberhana/#install).

## Contributing

The interface and most of the documentation are in Russian for now. Issues and pull requests in English are welcome,
and translating the interface is one of the most useful ways to help.

- [CONTRIBUTING.md](CONTRIBUTING.md) — how to set up a development copy and send a change;
- [SECURITY.md](SECURITY.md) — how to report a vulnerability;
- [LICENSE](LICENSE) — MIT.
