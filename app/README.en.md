# SHEBERHANA app

A local application: a service with a SQLite database and a site with a task board. What it is and why — in the
[README](../README.md) ([Русский](../README.ru.md)). This file is the English translation of [README.md](README.md).

## Requirements

Node.js 24 or newer (the built-in `node:sqlite` is required).

## Install and run

The `sheberhana` command is `app/bin/sheberhana` (from the `app/` folder: `bin/sheberhana <command>` or
`npm run sheberhana -- <command>`; `npm link` in `app/` puts it on your PATH). On macOS the service runs as a launchd
service: it starts at login and after a crash.

| Command | What it does |
| --- | --- |
| `sheberhana install` | checks Node ≥ 24, runs `npm ci` and `npm run build`, writes the service `~/Library/LaunchAgents/dev.sheberhana.service.plist`, starts it, waits for `/api/health` and opens the site. Safe to repeat: the plist is rewritten only if it changed |
| `sheberhana update` | `git pull --ff-only`, `npm ci`, `npm run build`, restarts the service, waits for `/api/health`, prints the version before → after. The database is not touched: the service puts a copy in `~/.sheberhana/backups/` before a migration |
| `sheberhana start` / `stop` / `restart` | start / stop (unloads the service; it comes back at the next login) / restart |
| `sheberhana status` | service, pid, version from `/api/health`, number of live runners; exit code 1 — the service doesn't respond |
| `sheberhana open` | open the site `http://127.0.0.1:4310` in the browser, signed in as the owner: the command reads `~/.sheberhana/token`, gets a one-time link from the service (`POST /api/owner-login`, valid for a minute) and opens it. The link code is printed only if the browser could not be opened; if the service doesn't respond, the site address is opened without signing in |
| `sheberhana logs [-n N] [-f]` | the last N (50) lines of the log `~/.sheberhana/server.log`; `-f` — follow |
| `sheberhana uninstall` | remove the service; the database and `~/.sheberhana` stay |
| `sheberhana doctor` | check the machine: Node ≥ 24, git, Claude Code and its sign-in (`claude auth status`: only the sign-in mark is printed), other engines (codex, agy, qwen); for each problem — what to do. Exit code 1 — no Node 24 or git. `install` runs the same check as its first step and goes no further without Node and git; without claude it installs with a warning |

`update`, `restart`, `stop`, `uninstall` and a repeated `install` refuse if a restart would cut off work: there are live
runners, tasks in `work` or `review`, or `done` tasks not yet merged — and they list them. `--force` skips the check.
If the service doesn't respond, the check is skipped.

The site is opened with `sheberhana open` (`install` runs it at the end too). At the direct address `http://127.0.0.1:4310`
without signing in you get the sign-in screen: the site itself doesn't hand out the token cookie, otherwise any process on
the machine could get it with a plain `GET /`. A browser that is already open with the `sheberhana_token` cookie keeps working.

The service: `node` is the absolute path of the Node that ran `install`; `WorkingDirectory` is `app/server`; the
environment has `NODE_USE_SYSTEM_CA=1` and the install's `PATH` (claude and codex are looked up on it) plus the node
directory and the usual directories; `SHEBERHANA_PORT`, `SHEBERHANA_HOME`, `SHEBERHANA_WEB_DIST`, `SHEBERHANA_BACKUP_DIR` and
`SHEBERHANA_SITE_URL`, if set at install time, are passed to the service as well. It restarts only after a crash
(`KeepAlive.SuccessfulExit = false`). Managed with `launchctl bootstrap|bootout|kickstart gui/<uid>`. If you change Node or
PATH, run `sheberhana install` again.

Not on macOS, `install` installs dependencies and builds the site, and suggests starting the service by hand:
`cd app/server && NODE_USE_SYSTEM_CA=1 node src/main.ts`.

### First-run demo project

On an empty home page — "Try it on a demo project" (`POST /api/projects/demo`, `server/src/projects/demo.ts`): the service
creates in `~/sheberhana-demo` (taken by something else — `-2`, `-3`…; `SHEBERHANA_DEMO_DIR` — another folder) a repository
with no dependencies — `src/text.js` and a test for it, its own commit signature, no gpg — connects the project
"Demo: hello-sheberhana" (check `node --test`, which the runner may also run itself — in the demo you can see the agent run
tests until `done`; merge is automatic, no second model, one runner), creates a practice task
`SPR-1-DEMO-TITLE_CASE` in the site's language and starts a runner on it. If claude isn't installed or the start was
refused, the task stays in the queue, with the reason in the response's `warning`. A repeated call returns the already
connected project (`created: false`) without a new task. The whole path up to the merge is verified by
`server/test/scenarios-demo.test.ts`. The task's section headings stay in Russian even in the English variant: the body of
the task file is read from the line "## Цель", and closing looks for "Критерии готовности" and "Итог".

### Desktop app (macOS)

Sheberhana opens as its own program instead of a browser tab. The window connects to the service on `127.0.0.1:<port>` (`SHEBERHANA_PORT`, default 4310) and runs no server of its own: if the service doesn't answer, the app starts it the way `sheberhana start` does (the service must be installed with `sheberhana install`) and shows "Starting the service…" or the error with a Retry button. It signs in with a one-time link using `~/.sheberhana/token`, like `sheberhana open`.

```bash
npm run desktop        # from app/: development window
npm run desktop:dist   # app/desktop/dist/Sheberhana-<version>-arm64.dmg
```

The build has no Apple signature or notarization (ad-hoc only), so on the first launch from the .dmg macOS asks for permission: right-click Sheberhana.app → Open.

### npm package: `npx sheberhana`

<!-- npx-after-publish -->
The npm package is not published yet: until it is, install from the source (`git clone`, `npm link` in `app/`, `sheberhana install`) — see the site. The package mechanism is described below.

One-command install — `npx sheberhana` (the same as `npx sheberhana install`; other commands — `npx sheberhana <command>`,
a permanent install — `npm i -g sheberhana`). Node does not run TypeScript inside `node_modules`, so the package's
`bin/sheberhana` (`bin/bootstrap.js`) copies the app to `~/.sheberhana/app/<version>-<build>` (`SHEBERHANA_HOME` — into its
own folder): once per build, through a temporary folder and a rename, so an interrupted copy doesn't remain. Then it runs the
copy's command with the same arguments, and the copy works like a repository clone, with two differences (switched on by the
`PACKAGED` mark in the copy):

- `install` installs only the service's dependencies (`npm ci --omit=dev`): the site is already built in the package;
- `update`, after checking the queue, installs the new version from npm (`npx --yes sheberhana@latest install`): the
  service moves to the new copy, the previous one stays in `~/.sheberhana/app/` (old copies are not cleaned up yet). A
  command installed globally must be updated separately: `npm i -g sheberhana@latest`.

To build the package — `node scripts/pack.ts` in `app/` (`--no-build` — don't rebuild the site): into `app/.pack/sheberhana/`
go the command, the service, the shared part and the built site without tests, the package manifest, the `PACKAGED` mark
(version from `app/package.json`, build — the short commit, with uncommitted changes `-dirty.<time>`) and the lockfile of
the service's dependencies only — under the name `sheberhana-lock.json`, because npm doesn't put `package-lock.json` in a
package; the copy gives it back its usual name. The archive is `app/.pack/sheberhana-<version>.tgz`. To check without
publishing and without touching your own service:
`SHEBERHANA_HOME=$(mktemp -d) npx --yes --package app/.pack/sheberhana-<version>.tgz -- sheberhana status`
(don't run `install` from such a check: there is one service per user, and it would rewrite its plist). The owner
publishes the package: `npm publish app/.pack/sheberhana-<version>.tgz`.

### Engine by API key

The `claude-api` engine runs the same Claude CLI, but with an Anthropic API key (no subscription). Put the key in the file
`~/.sheberhana/anthropic-key` (or `<SHEBERHANA_HOME>/anthropic-key`) and restrict its permissions:
`chmod 600 ~/.sheberhana/anthropic-key` — without the file, or with broader permissions, `GET /api/engines` shows
`installed: false` with a hint. The key is re-read at every start, so you don't need to restart the service after adding or
changing it. Spending is computed from the model catalog's prices. `claude-api` is not in the default fallback chain — money
beyond the subscription is spent only on the owner's explicit choice (a `claude-api` link added to the fallback chain, a
task's explicit engine, or an agent on `claude-api`).

A proxy removes the real key from the agent process's environment: claude's requests go through the service's local proxy,
and the agent gets only a pass that is valid while its run lasts. Reading the key file directly is forbidden to the agent by
the sandbox (below); it does not give full isolation.

### Agent sandbox

**The limit of protection.** The sandbox (Seatbelt, macOS only) blocks the agent and all its descendants from directly
reading and writing secret files. A process started through launchd by a copy of a system program (`cp /bin/launchctl x`,
then running it) or by its own program using the launchd API doesn't inherit the sandbox and can read the secrets. This is a
known limitation that has been accepted (owner's decision of 02.12.2026); full isolation — agents under a separate macOS
user — is a separate task. Until it exists, secrets are not considered closed to an agent that deliberately looks for them.

The service's secrets live in `<SHEBERHANA_HOME>` under the same OS user the agent runs as: `anthropic-key` (the claude-api
key), `token` (the owner's token), `typesafe-key` (Jev), `backup-key` (encryption of off-machine copies), `telegram-token`,
`vapid.json` (web push). So on macOS the service runs `claude`, `claude-api` and `agy` through `/usr/bin/sandbox-exec` with a
Seatbelt profile: everything is allowed except reading and writing these files and the owner's codex sign-in
`~/.codex/auth.json` (`TOOL_SECRET_FILES`, both as given and via realpath) (`engines/sandbox.ts`). A symlink file is closed
together with its target, even if the target doesn't exist yet (a dangling link). So that a file can't be read at a new path
after a folder is moved, `<SHEBERHANA_HOME>` and all the folders above it can't be renamed or deleted; files inside can be
created and changed. The ban is inherited by all of the agent's commands (Bash, npm, node); a symlink, a hard link, `cp`,
`mv` of a file or a folder do not get around it. The profile has both the path as given and the real one (via realpath): a
`SHEBERHANA_HOME` symlink is closed too. The rest of the folder is accessible — agents read `sheberhana.db`. Starting through
launchd (`/usr/bin/open`, `/bin/launchctl`, `/usr/bin/osascript`) doesn't inherit the profile, so these programs are
forbidden to the agent by path, and the Launch Services (`com.apple.coreservices.launchservicesd`, `com.apple.lsd.mapdb`,
`com.apple.lsd.modifydb`) entirely: a copy of `open` won't launch an application either. If there is no
`/usr/bin/sandbox-exec` (on any OS), the agent doesn't start and the task gets a sandbox error. You can start agents without
the sandbox only explicitly: `SHEBERHANA_ALLOW_UNSANDBOXED=1` in the service's environment — then the secret files are
accessible to them, and the service writes a warning about it to the log once. If the agent's command isn't found on PATH,
the agent doesn't start even without the sandbox, and the task gets the usual "did not start … ENOENT".

**codex** runs without this wrapper: it has its own Seatbelt sandbox, and a nested one doesn't start on macOS
(`sandbox_apply: Operation not permitted`); it can't be turned off (owner's decision of 02.12.2026). The same secret files are
closed to it by a named codex permissions profile, entirely in the launch arguments — the service doesn't touch
`config.toml`: `-c permissions.sheberhana_worker={extends = ":workspace", filesystem = {…}, network = {enabled = true}}`
for the runner (network for the board) or `-c permissions.sheberhana_reader={extends = ":read-only", filesystem = {…}}`
for the reviewer and lead, then `-c default_permissions="…"` instead of `--sandbox`. In `filesystem` —
`"<path>" = "none"` for each secret (the path as given and via realpath) and for the codex sign-in
(`~/.sheberhana/codex-home/auth.json` and `~/.codex/auth.json`, which it links to): codex itself reads it, the agent's
commands don't. The runner additionally gets `--add-dir` for the task folder and the git-dir.

**Task checks** (`check` at `sheber done`, `runner/check.ts`) run in the same sandbox (`sandboxed()`): the secrets of
`<SHEBERHANA_HOME>` and `~/.codex/auth.json` are inaccessible to them, and without `/usr/bin/sandbox-exec` the check doesn't
run (except with `SHEBERHANA_ALLOW_UNSANDBOXED=1`). Tests with a real `sandbox-exec` and tests with `ps` (`restart-*`) are
skipped at `sheber done` by a probe — the nested sandbox isn't applied and setuid `ps` doesn't run; run them with `npm test`
outside the sandbox (owner's decision of 02.12.2026).

What is not protected:

- **codex: moving the folder.** The codex profile forbids files by path, not the renaming of folders above them as the
  Seatbelt profile above does. A move won't work while `<SHEBERHANA_HOME>` is outside the places codex writes to
  (the worktree, the task folder, the git-dir). Check the profiles live with `codex exec` after every codex update.
- **Starting through launchd** (see "The limit of protection"). The ban on `open`, `launchctl` and `osascript` is by path: a
  copy of `launchctl` or your own program with the launchd API (`launchctl submit` and so on) will start a process without
  the profile, and it will read the secrets. A ban on running any files from the worktree and `/tmp` is not set: it breaks
  `npm run` (the `node_modules/.bin` binaries).
- **`SHEBERHANA_ALLOW_UNSANDBOXED=1`** (or not macOS with this flag): there is no sandbox, and the secret files are
  accessible to agents and checks.
- **codex: starting through launchd.** The codex profile doesn't forbid `open`/`launchctl`, unlike the Seatbelt profile above.
- Debugging the service process and other ways of starting outside the sandbox, except the closed Launch Services and
  `open`, `launchctl`, `osascript` by path.

Put a key there only if you are ready for this (for example, a key with a spending limit in the Anthropic console).

### Strict sandbox

The setting `sandbox_mode = strict` (`GET`/`PUT /api/sandbox-mode`) tightens the sandbox of the runner and of the task
check: writing only to the task's worktree and to temporary folders; the owner's keys in `<SHEBERHANA_HOME>`, the board
database, the macOS keychain and `~/.claude` are closed (to reading as well). Signing in claude under the strict profile uses
a long-lived token from `<SHEBERHANA_HOME>/claude-oauth-token` and its own state folder; without a valid file a strict start
is refused, and `PUT` with `strict` answers 409 with the reason.

How to turn it on:

1. `claude setup-token` — issue a long-lived token (a browser sign-in opens, the token is printed in the terminal).
2. `sheberhana claude-token` — put the token in the service's file. The token is pasted without being shown on screen or comes
   from a pipe (`pbpaste | sheberhana claude-token`), and doesn't get into the shell history; the file has permissions 0600,
   the write is atomic, and the command doesn't print the token itself. Paste the token whole in one action: arrow keys,
   Backspace and other control keys when typing in a terminal cause a refusal (the token isn't saved), Ctrl-C/Ctrl-D cancel.
   From a pipe no more than 16 KiB is read — more means that what was passed is not a token.
   No service restart is needed: the file is read at every agent start.
3. `node app/scripts/sandbox-probe.ts --engine` — every item must be "passed".
4. `PUT /api/sandbox-mode` with `strict`.

The token is valid for about a year. `sheberhana claude-token --status` (and a line in `sheberhana status`) shows the date and
the approximate remaining time, and warns 30 days before the end. The message "long-lived Claude token not accepted" — issue
a new one (`claude setup-token`) and repeat `sheberhana claude-token`. `sheberhana claude-token --remove` deletes the file;
while `strict` is on it refuses — turn strict mode off first; if the service doesn't respond, the file is deleted with a
warning that the mode wasn't checked; a service response with an error (401, 500) is a refusal, and the token stays.

Known limits: the token is visible to the agent's commands through the claude process's environment; the network isn't
restricted; a chat turn runs on the previous profile, not the strict one.

## Commands

Run in the `app/` folder:

| Command | What it does |
| --- | --- |
| `npm ci` | installs dependencies |
| `npm run dev` | starts the service and the site together; Ctrl+C stops both |
| `npm test` | tests of all packages |
| `npm run typecheck` | type check of all packages |

## Addresses

- the service: `http://127.0.0.1:4310` (the port is changed with `SHEBERHANA_PORT`), health check — `GET /api/health`;
- the site: at the service's address, `http://127.0.0.1:4310`; after `npm run build` the service serves the built `web/dist`
  (another folder — `SHEBERHANA_WEB_DIST`). The owner signs in with a one-time link from `sheberhana open`: `POST /api/owner-login`
  only with the header `Authorization: Bearer <token>` (cookie, phone, people and MCP — 403) returns the path
  `/login/owner/<code>`; the code is 32 random bytes, only its SHA-256 is kept in memory, it lasts 60 s, is single-use, and
  no more than five are alive at once. Following the link from its own address sets the cookie `sheberhana_token` (HttpOnly,
  SameSite=Strict, session — after the browser is closed, `sheberhana open` again) and redirects to `/`; a wrong, expired or
  reused code and a foreign `Host` — a redirect without a cookie.
  The code isn't written to the request log (`/login/***`). Site pages don't set the cookie. `/api` accepts the cookie only
  with a `Host`/`Origin` of the form `127.0.0.1:<port>` or `localhost:<port>`, otherwise 403. MCP, `sheber` and curl use the
  header `Authorization: Bearer <token>`, as before. Without a build, the site page answers 503 with a hint, and the API
  works;
- `http://127.0.0.1:4311` — for development only, `npm run dev`: Vite with hot reload, requests to `/api` go through its
  proxy, and the proxy supplies the token.

Links in Telegram lead to the service's address by default; `SHEBERHANA_SITE_URL` sets another.

Everything listens on `127.0.0.1` only. If you change `SHEBERHANA_PORT`, set it for `npm run dev` too: the proxy reads the same variable.

## Data

Stored in `SHEBERHANA_HOME` (`~/.sheberhana` by default):

- `token` — the service access token, permissions 0600;
- `sheberhana.db` — the SQLite database;
- `logs/run-<id>.log` — the model run log: one line per event (time, type, text) — `start`, `text` (the model's text),
  `step` (a step: tool and command), `end` (the result: status, code, spending). Read through
  `GET /api/projects/:pid/runs/:id/log` (text; 404 — no such run, empty — no file).
- `backups/` — database backups (the folder can be changed with `SHEBERHANA_BACKUP_DIR`, for example to a path outside `~/.sheberhana`):
  - `sheberhana-YYYY-MM-DD.db` — the daily copy: made when the service starts and then checked once an hour; the seven latest are kept;
  - `sheberhana-YYYY-MM-DD-before-vN.db` — the copy before migrating an existing database to version N; the three latest are kept.
  Each copy is a single SQLite file (without `-wal` and `-shm`). A copy error is written to the service log and doesn't stop the service.
  Restoring: stop the service, remove `sheberhana.db`, `sheberhana.db-wal` and `sheberhana.db-shm`, put the copy you need in as `sheberhana.db`, start the service.
- `task_events.kind` — the kind of a task journal entry (note, hold, spending, etc.), `runner_exits` — how and why a runner exited; the feed and "Waiting for me" are built from them.

For a clean start: `SHEBERHANA_HOME=$(mktemp -d) npm run dev`.

## Project commands for the model

The project field `commands` is the prefixes of commands the runner model may run in Bash, other than `git` and the board
(like `sheberhana/commands.txt` in the kit), for example `["sh", "flutter gen-l10n"]`. Empty by default. Set when creating
(`POST /api/projects`) and changed with `PATCH /api/projects/:id`. For claude each command becomes `Bash(<command>:*)`
in `--allowedTools`; the reviewer doesn't get them. There is no need to put the task's `check` command here: `done` runs it.
If it is allowed — the assignment tells the agent to check itself with it before `done`. If it is not allowed — don't run it
yourself, and tick the criterion "the check (tests) passes" together with the others: `done` doesn't run the check while there
are unticked criteria, runs it itself and won't close the task if it fails. Without this caveat an honest agent went on hold.

## Project passport

The project fields `description` (up to 2000 characters), `stack` (up to 20 lines), `goal` (the current goal, up to 1000),
`rules` (rules for agents, up to 4000), `links` (up to 10 `{label, url}` pairs, `http(s)://` only), `max_runners` (1–8, 2 by
default) and `default_budget_usd` (positive, `null` in `PATCH` — remove) are set in `POST /api/projects` and
`PATCH /api/projects/:id`. The name, description, stack, goal and rules go in an "About the project" block into the assignment
of the runner, the reviewer and the lead, before the knowledge base (an empty passport — no block; links don't go in).
`max_runners` and `default_budget_usd` are only stored for now. `GET /api/projects/overview` returns for each project
`readiness` — the readiness items (description, goal, check, rules, knowledge base pages with text, at least one agent) with
a `done` flag.

## Agents and models

- `GET/POST /api/models`, `PATCH /api/models/:id` — the model catalog: provider, id, connection method (`cli` — by subscription, `api_key` — by key) and prices. Prices are $ per 1 million tokens; spending by subscription stays notional.
- `GET/POST /api/agents`, `GET/PATCH /api/agents/:id` — agents: name, role, engine, model from the catalog, instructions, own commands, spending cap (`budget_usd`, `budget_tokens`).
- `GET /api/engines` — engines: whether the CLI is installed and its version; `POST /api/engines/:name/ping` — a check that the model answers (`model` may be given).
- The agent's `level` (`junior | middle | senior`, `null` in an edit — remove) is only a mark and a hint for choosing; it affects neither the role's rights nor the model choice by complexity. The ready-made agents (9 of them: runners, reviewers, lead; the model is filled in from the catalog by level) are the constant `AGENT_PRESETS` in the shared package: `GET /api/agents/presets` (with an `installed` flag), `POST /api/agents/presets/:key` (name taken — 409, no such key — 404), `POST /api/agents/presets/install` (create all missing ones; the response is `{created, skipped}`). Agents are never created on their own.
- `POST /api/projects/:pid/runners/agent` with the body `agent_id` — start an agent on the project; it takes tasks under its own name.
- `GET /api/usage?by=...&agent=N` — one agent's spending; `by=agent` groups by agents.

Role rights (`ROLE_RIGHTS`): runner — edits code, runs git, the project's and its own commands, closes a task and puts it on hold; reviewer — reads code and gives a verdict (approve or return), no edits and no project commands; lead — creates tasks, can't be started from the app yet.

The agent's instructions are appended to the assignment. The agent's commands are added to the project's commands, for the runner only. The agent's cap is counted from its start.

The API key isn't stored in the database, and running by key isn't supported yet: such a model is rejected in a run and in a connection check.

## Model choice by complexity

A task has a complexity (`easy` / `normal` / `hard`); the engine and model of a run are chosen by it.

- `GET/PUT /api/routing` — shared rules: for each level `{ engine, model }` or `null`, and the escalation threshold `escalate_after`. In `PUT` the body is the whole settings.
- `GET/PUT /api/projects/:pid/routing` — the project's rules (`override`) and the resulting ones (`effective`: for each level the rule and where it comes from — project, shared or none). No project — 404.
- `POST /api/routing/estimate` — a complexity hint from the title, description, `scope` and `depends_on` for the task form.
- `GET /api/usage/complexity?project=` — a report: tasks, runs, tokens and cost by level and an estimate of "everything on the strong model".

Every non-empty rule is checked on `PUT`: the engine exists in the service, the model is in the catalog for the engine's provider and is not `api_key`. Otherwise 400 with a text, and nothing is saved.

The order of choice: agent → task → project rule → shared rule → the engine's default model. A rule with a foreign engine (not the one being run) is skipped.

Defaults: `easy` — haiku, `normal` — sonnet, `hard` — opus, escalation threshold 2. After that many failures in a row (returns from review, auto-holds) the next run goes one level up; if the failures already happened on `hard`, the task is put on hold. A task without a complexity gets an automatic estimate when created.

## Connecting a project

Routes for the connection wizard and the project list (all with a token):

- `GET /api/fs/dirs?path=` — folder browsing (without `path` — the home folder).
- `POST /api/projects/inspect` with the body `path` — inspect a repository before connecting: root, branches, changes, whether it is connected, stack and suggestions (`check`, `setup`, commands), the kit board.
- `POST /api/projects/try-check` with the body `path`, `check`, `timeout_sec` — a trial run of check in the repository root. The response is 200 even when the command fails (look at `ok`, `code`, `timed_out`); the database doesn't change.
- `POST /api/projects/:id/import-kit` — move the kit board's tasks (`sheberhana/`) into the project; a repeated call duplicates nothing.
- `GET /api/projects` — projects without disconnected ones; `?archived=1` — all.
- `GET /api/projects/overview` (same `archived`) — projects with `path_exists`, `current_branch`, `counts` (tasks by status) and `runners` (live runners).
- `PATCH /api/projects/:id` with `archived: true` — disconnect the project (the repository and tasks are not touched), `archived: false` — bring it back. While the project has live runners, disconnecting is 409.
- `POST /api/projects`, `PATCH /api/projects/:id` (`path`) — the path is checked, errors are in Russian: no folder, not a folder, no `.git`, a subfolder of a repository (400); the folder is already connected, including by a disconnected project (409).

## Shared dashboard

Routes for the dashboard across all projects (all with a token):

- `GET /api/dashboard` — projects with their state, task counters, live agents, spending and last event, plus totals across all.
- `GET /api/dashboard/feed?project=&agent=&kind=a,b&limit=&before=` — the feed of agent decisions, newest first. `kind` — kinds separated by commas, `limit` 1–200 (50 by default), `before` — `next_before` from the previous response; `null` — no more entries. A bad parameter — 400, an unknown `project` — 404.
- `GET /api/dashboard/attention?project=` — "Waiting for me": agents' questions, returned merges, failed checks, holds, stops at a cap, unmerged and unverifiable tasks; important first. An unknown `project` — 404.
- `GET /api/runners` — live runners across all projects (with `since` — the start time).
- `POST /api/runners/stop` — stop all runners in all projects; the response has `stopped`.
- `GET/PUT /api/limits` — engine limits `{ engines: { name: { window_hours, window_tokens, window_usd, week_tokens, week_usd, week_start } } }`; in `PUT` the whole body. The engine is claude, gemini, codex or one of the service's engines, otherwise 400 "Engine X is not in the service".
- `GET /api/quota` — the margin by engine (claude, gemini, codex, then others with a limit): spent, left, when the window and week reset, the level (`none`/`ok`/`warn`/`over`) and the active limit refusal (`hit`).

A project's state, by precedence: `error` — the project's folder is missing on disk; `working` — there are live agents; `waiting` — no agents, but there are "Waiting for me" items; `idle` — nothing is running and nothing is waiting.

## Close a task without doing it

`POST /api/projects/:pid/tasks/:id/archive` with the body `{ reason }` — remove a task that doesn't need to be done (a duplicate, outdated). The owner acts (`who` in the journal is `owner`).

- Allowed from `draft`, `new` and `hold`: the task goes to `old`, `owner` and `hold_reason` are cleared, and the journal gets an entry of kind `archived` "closed without doing: <reason>".
- An empty reason — 400. A task in `work` or `review` — 409: return it to new or put it on hold first; in `done` or `old` — 409.
- The branch `task/<ID>` and a worktree without unsaved changes are deleted (the branch even if not merged). If the worktree has unsaved changes, neither it nor the branch is touched, and the response (the task) has `left_worktree: true`.
- An archived task counts as a completed dependency: tasks that depended on it become available to take. It disappears from "Waiting for me".

## Planning

The owner sets a goal, the lead agent writes task files, they appear on the board as drafts, and the owner approves the plan. Routes (all with a token, `:pid` is the project, `:id` is the plan number; someone else's plan and a non-numeric number — 404):

- `POST /api/projects/:pid/plans` with the body `goal` (and optional `engine`, `model`, `max_turns`) — start planning; the response is 201 with the plan in the `running` state. While another plan is running in the project — 409.
- `GET /api/projects/:pid/plans` — the project's plans, newest first: the number of tasks (`tasks_total`, of them drafts `tasks_draft`), the lead's run (`run`) and its spending (`usage`).
- `GET /api/projects/:pid/plans/:id` — the card: the same plus `tasks` (in dependency order) and `issues` — review findings on the plan's drafts. Errors (`error`): no `scope`, no definition of done, a dependency on a nonexistent task, a cycle. A warning (`warning`): tasks change the same files and aren't linked by a dependency.
- `POST …/:id/approve` — approve; the response is `plan`, `published` (IDs of those published) and `left` (IDs and the reason for those left).
- `POST …/:id/discard` — reject; the response is `plan` and `deleted` (IDs of the deleted drafts).
- `POST …/:id/stop` — stop a planning run in progress; the plan becomes `stopped`.

The lead's run log is served by the ordinary `GET /api/projects/:pid/runs/:id/log` (the run number is the plan's `run_id`).

Plan states: `running` — the lead is working; `ready` — waiting for approval; `approved` — all drafts are published; `discarded` — rejected; `failed` — planning failed (the reason is in `error`; a service restart during planning also gives `failed`); `stopped` — stopped by the owner.

Approval is possible only from `ready` (otherwise 409) and publishes (moves to `new`) only drafts without review errors. Drafts with errors stay drafts and go into `left` with the reason, and the plan stays `ready`; after fixing the tasks the approval can be repeated. When no drafts are left, the plan becomes `approved`. Rejection is possible from `ready`, `failed`, `stopped` (a running plan — 409 "stop planning first"): only this plan's drafts are deleted, and tasks already published stay.

The plan's files live in `<SHEBERHANA_HOME>/plans/<id>/`: `BOARD.md` (a board summary for the lead), `TEMPLATE.md` (the task template) and the task files the lead writes. Without a plans folder (`plansDir` not set) start and stop answer 409 "planning is not configured: the plans folder is not set".

The lead's model is chosen like this: the engine and model from the request; otherwise the `hard` rule from the project settings, then the shared `hard` rule (see "Model choice by complexity"); otherwise the `claude` engine and its default model. The lead's run is counted as an ordinary run (spending, log, events), but without a task.

- `shared/` — shared schemas and types;
- `server/` — the Fastify service, the token, the database and migrations;
- `web/` — the site on React, Vite, Tailwind CSS v4 and shadcn/ui. The shadcn/ui components live in
  `web/src/components/ui/` as ordinary code and can be edited. A new component:
  `npx shadcn@latest add <name>` in the `app/web` folder (or with `--cwd app/web`); afterwards check
  that the CLI hasn't rewritten the tokens in `src/index.css`;
- `scripts/dev.ts` — starts the service and the site with one command.

## Knowledge base

Pages describing the product: what we're building, requirements, decisions, open questions. A new project gets four starter pages with hints at once (`POST /api/projects` answers as before). Routes (all with a token; `:pid` is the project; no project, someone else's page, question or suggestion and a non-numeric id — 404):

- `GET /api/projects/:pid/kb` — the tree without texts (`pages`), `blank` (all pages contain only hints) and `open_questions`.
- `GET …/kb/trash` — pages in the trash, recently deleted first. `GET …/kb/search?q=` — search over live pages, case-insensitive, matches in the title rank higher.
- `POST …/kb/starter` — create the missing starter pages; the response is `{ created }`, a repeat duplicates nothing.
- `POST …/kb/pages` (`title`, `kind`, `parent_id`, `body`, `position`) — 201 with the page. `GET/PATCH/DELETE …/kb/pages/:id` — read (a page from the trash is served too, `deleted` is not null), edit, delete to the trash.
- `POST …/kb/pages/:id/restore` — bring back from the trash. `GET …/kb/pages/:id/versions` (newest first), `GET …/versions/:v` — a version with its text, `POST …/versions/:v/revert` — revert.
- `GET …/kb/questions?status=open|answered` (newest first), `POST …/kb/questions` (`text`, `page_id`) — 201, asked by `owner`; `POST …/kb/questions/:id/answer` (`answer`).
- `GET /api/projects/:pid/plans/:id/kb` — the plan's suggested edits with `diff`, the current page and the `stale` flag; `POST …/kb/proposals/:id/accept` and `…/reject` — the response is `{ proposal, page }` (`page` on rejection is null).

Versions: editing the title, text or kind creates a new version (`version` grows by 1); moving within the tree doesn't change the version. A `base_version` in `PATCH` that isn't equal to the current version — 409. The tree is no deeper than three levels (otherwise 400).

Trash: deleting puts the page into the trash together with its descendants; restoring brings back the same ones, and puts the page at the root if its parent is in the trash or the tree would go deeper than the limit. Editing and reverting a version of a page in the trash, deleting again and restoring a live page — 409.

Deciding on a suggestion: only a `pending` one can be accepted, a repeated decision — 409. An accepted edit becomes a new version of the page by `lead` (without a `base_version` check: the owner saw the difference), a suggestion of a new page creates the page. Every change sends a `kb.changed` event (`page_id` is null for questions and the starter set), and a decision on a suggestion also sends `plan.changed`.

Export for agents: before an agent starts, the base is exported as Markdown files into `<repo>-wt/.tasks/kb/<ID>/` (the runner and reviewer — read-only), and for the lead into `<plan folder>/knowledge/`. The lead puts suggested edits into `<plan folder>/kb/` as `*.md` files with a `page/title/kind/parent/version` header and a body; they show up on the plan page, where the owner accepts or rejects each. Files that aren't understood go into the plan's errors as `kb/<name>`.

A draft from an idea: `POST /api/projects/:pid/kb/draft` (`idea`, optional `engine`, `model`) — 201 with a plan `kind: "kb_draft"`, `status: "running"`; the plan's `goal` is the idea. The lead (engine and model as in planning, the "hard" rule) gets the `knowledge/` export and writes not tasks but three suggestions into `<plan folder>/kb/` — "What we're building", "Requirements", "Decisions" (edits of the starter pages or new pages), questions for the owner in `QUESTIONS.md` and a summary in `SUMMARY.md`. The pages don't change right away: the plan becomes `ready` with `pending` suggestions and open questions; with no suggestions — `failed` "the lead didn't suggest any page"; task files in such a plan's folder aren't read. While any plan is running in the project — 409; without a plans folder — 409 "planning is not configured". On the site the "Describe your idea" form is visible on an empty base (no pages, or only empty starter ones) and after launch opens the plan page.

## A new migration

In `server/src/db/migrations.ts` add an object `{ version, name, sql }` to the end of the `MIGRATIONS` array. Numbers go in order from 1 without gaps; don't change migrations that have already been released. The schema version is stored in `PRAGMA user_version` and applied when the service starts.
