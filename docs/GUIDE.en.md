# Guide: how to work with Sheberhana

This guide is for people who have just installed Sheberhana and don't know where to start. It walks you from the install to
your first merged task and explains what to do when something goes wrong. Commands and addresses for experienced users are
in [app/README.en.md](../app/README.en.md); what the words on the site mean is in the [glossary](GLOSSARY.md).

> The interface is translated, but some labels may still appear in Russian. Labels below are given as the English
> interface shows them.

## How it works

Sheberhana is a task board on your Mac. AI agents do the tasks on it; you only put tasks on the board, answer questions
and accept the work.

- **Project** — a git repository on your computer.
- **Task** — a card on the board: what to do, which files may be changed, how to check the result.
- **Agent** — a setup: a role (for example, "Frontend developer"), a model (Claude, Codex, Gemini, Qwen) and instructions.
- **Runner** — a running process that takes the project's tasks one by one and does them on behalf of an agent.

Every task is done apart from your folder: in its own worktree `<project folder>-wt/<ID>` and its own branch
`task/<ID>`, inside a macOS sandbox. The agent can't see your keys or your other projects and doesn't touch your
uncommitted files. The service checks finished work and merges it into the main branch, one task at a time.

A task's path through the board columns:

```
New → In progress → (In review) → Done → merged into the main branch
              ↘ On hold — the agent needs your answer or something broke
```

Everything that waits for your decision is gathered on one page — **"Waiting for me"**. It is the home page of the site.

![The board of the demo project: new tasks, one in progress, one on hold with a question, six done](../site/img/board.jpg)

You can look at the interface without installing anything in the [live demo](https://kabylbekuly.github.io/sheberhana/demo/):
it shows a made-up project and nothing is saved.

## 1. Install and sign in

You need macOS, Node.js 24 or newer, git and Claude Code (`claude`), signed in. To check the sign-in, run `claude` in a
terminal. If it asks you to sign in, do so, otherwise agents won't start. Codex, Gemini and Qwen Code are optional:
Sheberhana uses them if they are installed.

```bash
git clone https://github.com/Kabylbekuly/sheberhana.git
cd sheberhana/app
npm link
sheberhana install
```

`sheberhana install` installs dependencies, builds the site, starts the service and opens the site in your browser. The
service runs on its own: you don't need to keep a terminal open, and it comes back by itself after a reboot.

Before installing, `sheberhana install` checks the machine: Node, git, Claude Code and its sign-in, other engines. What is
missing is marked ✗ with a note on what to do; without Node 24 and git the install stops. `sheberhana doctor` runs the
same check at any time.

**How to sign in to the site.** The site opens only from your computer, at `http://127.0.0.1:4310`. Sign in with

```bash
sheberhana open
```

It opens the site through a one-time link that is valid for 60 seconds. The sign-in lasts until you close the browser. If
the site shows the sign-in screen asking "Are you the owner?", you are not signed in: run `sheberhana open` again.

## 2. Try the demo project

On an empty site, "Waiting for me" offers to start with the demo. The **Try it on a demo project** button creates a small
practice repository `sheberhana-demo` in your home folder (a text function and a test for it, no dependencies), connects it
as a project and creates one easy task — finish the `titleCase` function and its test. An agent takes it right away and the
task page opens: you can see how the agent works, how the `node --test` check runs and how the task merges into `main` by
itself. It usually takes a few minutes. Your own projects are not touched.

Next to it you see which engines are installed and a **Check the Claude sign-in** button: it sends Claude one short request
and shows whether it answered. If the agent didn't start (no Claude Code, machine busy), the task stays in the queue and
the reason appears in a message: fix it and press **Start now** on the task. Pressing "Try it" again is safe: the already
connected demo project opens again, and no new task is created. You can archive the demo project and delete the folder.

## 3. Connect a project

On an empty site, next to the demo, there is **Connect your first project**. Press **Connect a project** (or
**Connect a new project** at the bottom of the project list in the menu).

**Step 1, "Folder".** Choose the root of a git repository: type a path or find the folder and press **Choose this folder**.

**Step 2, "What we found".** The service inspects the folder and fills in the form itself: main branch, stack, commands.
Check the important parts:

- **Check** — a command that must pass before a task can be closed. For example, `npm test`,
  `npm run typecheck && npm test`, `flutter test`, `./gradlew test`. Press **Run the check command now**: it changes
  nothing in the project and shows right away whether the command passes. If the project's check already fails now, no task
  will close.
- **Worktree setup command** (the `setup` field) — what the service runs in a task's new worktree before the runner.
  It runs in the worktree root with a 10-minute limit; an empty field turns setup off. Examples: `npm ci` (Node),
  `composer install` (PHP), `cp /path/to/project/.env .env` (carry over `.env`, which is not in git). Review the
  suggestion found for the project: the command takes effect once you save it yourself. Cloning folders (`clone_paths`)
  does not cancel it: if a clone fails or lock files differ, the command runs. Opening and saving the form never run the
  command, and there is no separate run button. If the command fails or exceeds 10 minutes, the task is paused and the
  task log shows the output tail. Fix the command in the project settings and resume the task — setup runs again.
- **Runners at once** — how many tasks of the project may run in parallel. 2 by default. On a machine with 8 GB of memory,
  set 1.
- **Merge without the owner** — if on, a finished task merges into the main branch by itself. If off, you accept each
  task on the "Waiting for me" page. It is better to leave it off at first.

Press **Connect**. If the folder has uncommitted changes, commit them: agents work from the main branch and don't see
anything that isn't committed.

**Project settings** are opened later like this: ⌘K → "All projects" → "Settings" next to the project.

**Project readiness.** The project settings have a "Project readiness" block with six items: description, goal, check
command, rules for agents, knowledge base pages, at least one agent. The more items are done, the better agents understand
the project. You can start without them, except for the check.

## 4. Add agents

Open "Settings → Agents". While you have no agents of your own, the "Ready-made" tab is open: press "Add all" or "Add" next
to the ones you want. You can also build an agent yourself: "New agent" → role, models, your own addition to the
instructions, a spending cap.

Tasks run without agents too, using the default engine. Agents are for handing out work by role and model.

The **"Settings → Engines"** page shows which engines are installed. The "Check connection" button sends the engine a short
request: this is how you make sure the Claude (or Codex, Gemini, Qwen) sign-in works. The check takes up to 2 minutes and
spends a few tokens.

Which model takes a task of which complexity is set in "Settings → Model choice". You don't need to touch it at first.

## 5. Create a task

There are three ways.

**Detailed form.** On the project board press **New task** (key C). Fill in:

- **Title** — a short statement of what to do.
- **Body** — the template is already filled in. Fill in "Goal", "What to do" and "Definition of done". Leave "Summary"
  empty: the agent writes it when it closes the task.
- **Files allowed to change** — folders and files, one path per line, `**` is allowed: `src/auth/**`, `README.md`.
  **A runner won't take a task without this field.** It is a safeguard: two tasks with the same files don't run at the same
  time, and the agent doesn't wander into code it shouldn't touch.
- **Complexity** — easy, normal or hard. The model depends on it. You can leave it unset: the service estimates it.
- **Waiting on tasks** — if the task depends on another, it starts only after that one is merged.

Press **Create**, or **Create and start** to have a runner take it at once.

**Quick task.** Press ⌘K and choose "New task". Write in plain words what you need and press **Send to the tech lead**.
The model drafts the task and subtasks; you look at the proposal and press "Approve", "Edit" or "Reject".

**From the project chat.** In the chat press "Select", mark messages and press **Create task**. The task appears as a draft:
open it, check it and press **Edit and send to work**.

**How to write a task the agent can handle:**

- One task is one clear thing. "Build authentication" is a plan of several tasks, not a task.
- Make the definition of done verifiable: "the sign-out button is visible in the header", not "improve the header".
- List only the files that are really needed.
- If context matters (a link to a screen, a sample API response, a decision that was already made), write it in "Context".

### Tasks that are not code: TEXT and MARKETING

There are two areas for texts and plans: **TEXT** — texts, posts, descriptions; **MARKETING** — plans, analysis, mailings,
promotion plans. Such a task is a document task: its result is text, not code.

- **Result** — one file `docs/<name>.md` in the project's repository. There is no code, so the code check is not run,
  and strict tests are not switched on.
- **Model** — taken for the area from the project settings. If the engine fails, the task moves to the fallback (Claude).
- **Lens** — one, "Editor". It reads the text, and serious findings send it back to the agent.
- **Closing** — only by you. The task waits in "Waiting for me" (the "Accept" block). The document is visible in the task
  card and in the chat. Press **Accept** — the task joins the merge queue.

You can start such a task from the project chat: write, for example, "draft a promotion plan", and the agent creates a task
in the MARKETING area. The document goes into the open repository, so do not write keys, tokens or internal plans in it.

## 6. Start the work

- **One task:** **Start now** on the task page or in the card's "…" menu. If it can't be started, the site says why right
  away: "Not started: …". What the reasons mean is in the "Common problems" section.
- **Several at once:** on the board, the **Start runners** button (visible when there are new tasks and nobody is working),
  or ⌘K → "Runners". Choose how many runners to start and with which engine, then press "Start". They take new tasks one
  after another until the tasks run out.
- **Autoplay:** the round "Autoplay" button at the bottom right of the board. While it is on, the project starts runners on
  new tasks by itself — no more than "Runners at once". If there isn't enough memory, autoplay waits and tries again once a
  minute. This is the most convenient mode: put tasks on the board, turn autoplay on and do your own thing.

To stop: "Stop all" on the "Runners" page, or "Stop" on a single runner. Its task goes back to "New". Autoplay is turned off
with the same button.

**Queue safety stop.** If two tasks in a row fail with the same technical failure, the safety stop kicks in. A technical
failure is when the worktree can't be created, the `before_run` hook fails, the engine doesn't start, or the runner exits
or goes silent without closing the task. After it triggers, the project's runners finish what they started but take no new
tasks or checks, and autoplay doesn't start new runners. This way one shared breakage doesn't put the whole queue on hold.
"Waiting for me" shows a single "safety stop" item with the reason and the list of failed tasks. Remove the cause and press
**Continue**: those tasks come off hold and the queue moves on.

"Waiting for me" also has an **"Autopilot"** switch. It is something else: it decides the "Waiting for me" items itself —
answers agents' questions, approves plans, accepts tasks. Turn it on only when you already trust how the work goes.

## 7. Follow the work

- **The task page.** Tabs: "Description", "Runs" (what the agent is doing right now, with a "Feed" / "Log" switch),
  "Changes" (the branch diff), "Journal" (what has happened to the task).
- **Runners** — who is working now and on what, with a "Log" button for each.
- **The bell** in the menu — notifications.
- **Telegram** — "Settings → Notifications", the "Telegram" block: create a bot with @BotFather, paste the token, press
  "Get a code" and send the code to the bot, then "Check". From Telegram you can answer agents' questions and merge
  finished tasks.

## 8. "Waiting for me": answer and accept

Everything that needs your decision is here, in three blocks: "Decide", "Accept", "Failures". If there is nothing to decide,
the page says "Nothing is waiting for you".

| What came in | What to do |
| --- | --- |
| **Agent's question** | Press one of the options (the first is the one the agent recommends) or "Custom answer". The agent continues from the same place. |
| **Agent needs a command** ("The runner needs the command `X`…") | "Allow `X` in the project" if the command is safe, otherwise "Reject". |
| **Hold** | Read the reason. If it is resolved, press "Resume": the task returns to "New" and a runner or autoplay takes it. |
| **Not merged** (the task is ready) | Look at "Changes" and press "Accept" — the task joins the merge queue. If you are not satisfied, press "Return" with your comments. |
| **Plan waiting for approval** | "Open plan", look through the tasks, then "Approve all" or "Reject plan". |
| **Runner failure** | "Retry on another engine" or "Open" and look into the journal. |
| **Safety stop** | The project's queue is stopped: two tasks in a row failed the same way. Remove the cause named in the item and press "Continue" — the failed tasks come off hold, and runners and autoplay carry on. |
| **Engine limit** | The subscription limit is used up. "Run on another engine" or wait for the reset. |

A task that is no longer needed can be removed: the item's menu → "Close as unnecessary".

## 9. How work is checked and merged

1. The agent closes the task. The service requires a filled-in "Summary", ticked definition-of-done items, a commit and a
   passing project check. If the check fails, the task doesn't close and the agent fixes it itself.
2. For hard tasks, review **lenses** read the diff — "Security", "Bugs", "Tests". Serious findings send the task back to the
   agent, minor ones don't. The complexity from which lenses are used is set in the project settings.

   A repeated lens round remembers the previous one: which commit was reviewed and what the findings were. A new serious
   finding on lines the previous round already saw is downgraded to minor: the task is sent back only for a change made
   since the previous round, or for an earlier finding the agent did not fix. If the agent deliberately doesn't fix a
   finding, it explains it in the "Known limits" section of the task file (`- path:line — why`). A repeat of such a finding
   also becomes minor, except for critical ones. Everything downgraded is visible in the task's journal.

   Boundaries apply on every round. A major finding whose path and line are named as `path:line` in "Known limits" or in
   the "Out of scope" section does not send the task back: it becomes minor, and the reason is in the journal. Merely
   mentioning a file without a line excludes nothing, and a critical finding is never excluded. A repeated round reviews
   the diff since the commit that lens saw last time, plus its earlier findings; each lens has its own memory. If that
   commit is gone, the journal says so and the lens reads the whole diff as in the first round.

   Major and critical findings are blocking. When none are left, the task does not go on hold but proceeds to merging;
   the remaining minor findings are appended to the "Summary" section (a "Lens findings accepted without a return" block,
   never duplicated). A big task works the same way: subtasks are returned only for blocking findings.
3. If **second-model review** is on, a different runner looks at the task, not the one that did it.

   If the lenses and the review have returned the task twice, it goes on hold: from there you decide.
4. **Merging.** Tasks are merged one at a time. The project check is run once more before merging. If the branch conflicts
   with the main one, the agent tries to resolve the conflict itself. If that fails, the task returns to "New", and the next
   runner merges the main branch in and fixes it.

After merging, the task's worktree and branch are deleted.

## 10. Common problems

### The task doesn't start

The site says "Not started: …".

| Message | What it is and what to do |
| --- | --- |
| "…no files are listed that may be changed" | Fill in "Files allowed to change" in the task card. |
| "…waiting for memory: X GB free, Y GB needed (reserve Z GB)" | Not enough free memory. Close extra programs (a browser with many tabs, Docker, virtual machines, simulators) or lower the reserve in "Settings → Engines → Machine memory". Better not to set the reserve below 1 GB. |
| "…waiting for the machine to cool down: memory pressure is high" or "…: load X on N cores, threshold Y" | The machine is overloaded by other work (a build, tests, virtual machines); a new runner would only add to it. Autoplay tries again once a minute and starts by itself when the machine is free. The machine's state is in "Settings → Engines → Start guard". |
| "…runners are already working — N of M, this is the project's limit" | Wait for a runner to free up, or raise "Runners at once" in the project settings. |
| "…waiting until X is merged" | The task depends on X. It starts after X is merged. |
| "…changes the same files as X" | Two tasks sharing files don't run at the same time. Wait for X. |
| "…this is a draft" | Open the task, check it and press "Edit and send to work". |
| "…runner not started — safety stop: …" | The queue safety stop has triggered. Remove the cause and press "Continue" in "Waiting for me". |

The "Start now" button refuses at once and doesn't retry later. To have the task start by itself when it becomes possible,
turn autoplay on.

### The task went on hold

The reason is shown on the card, on the task page and in "Waiting for me".

| Reason | What to do |
| --- | --- |
| "silent for 25 min" | The agent printed nothing for 25 minutes although the machine was fine: most likely the engine hung. Look at "Runs" and resume. The guard doesn't count time while the machine is overloaded and notes this in the task's journal ("silent for 25 min, but the machine is overloaded…"); overload can extend the limit by at most twice — then the reason reads "silent for 50 min, of which N min the machine was overloaded". The limit is changed in "Settings → Engines → Start guard". |
| "ran longer than 120 min" | The task is too big. Split it into several. The limit (and 0 to turn it off) is in the same "Start guard". |
| "looping: …" | The agent repeats the same thing to no effect: the same call with the same error three times (with the same successful answer, five times), with no file edits. Waiting doesn't count: polling a background command's output, restarting a command that went to the background or hit the time limit, and tests that gave different output. Look at "Runs", add the missing context to the task and resume. |
| "…finished without closing the task: hit the turn limit" | The work is saved in the worktree. Raise the "Turn limit" in the task or split it, then resume. |
| "review returned it 2 times" | The review's comments are appended to the task description. Decide: clarify the task and resume (the return count starts over), fix it yourself, or close it as unnecessary. |
| "could not create worktree …: … appeared in the repository settings" | The git guard has triggered: an entry appeared in the repository settings that an agent may have planted. If it isn't yours, delete it with the command from the message. If it is yours (for example, you changed `origin`), press "Open the git guard in the project settings" in the hold reason, then "Confirm the git setting", and resume the tasks. |
| "engine X did not start" | The engine doesn't start: check it on the "Engines" page ("Check connection"). Signing in again to the engine's CLI often helps. |

### Other

| What is happening | What to do |
| --- | --- |
| The site shows the sign-in screen | You are not signed in or you closed the browser: `sheberhana open`. |
| The site doesn't open | `sheberhana status` — is the service running; `sheberhana logs` — the last log lines; `sheberhana start` — start it. |
| The site and service respond very slowly | Most likely the machine ran out of memory. Look at "System monitoring" → "Memory": if swap is almost full, close what you can. Restarting the service won't help here. `sheberhana logs` shows lines such as "slow response: GET /api/… — N ms" and "service stalled for N ms": which response held the service and for how long. |
| "engine X limit used up until …" | The subscription limit is used up. The task moves to the next engine if there is one, or waits for the reset. Limits are in "Settings → Limits". |
| `sheberhana update` or `restart` refuses | Work is in progress: runners, tasks in progress or unmerged ones. Wait for the queue to empty. `--force` will cut the work off. |

If you can't find your problem, open an [issue](https://github.com/Kabylbekuly/sheberhana/issues): write what you did and
what message you saw, and attach the output of `sheberhana status`.
