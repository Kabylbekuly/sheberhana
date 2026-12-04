# Security policy

Sheberhana runs AI agents on your machine with access to your repositories, so security reports are taken seriously.

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab and choose
**[Report a vulnerability](https://github.com/Kabylbekuly/sheberhana/security/advisories/new)**. Do not open a public
issue for a vulnerability.

Include what an attacker can do, the steps to reproduce, and the commit or version (`sheberhana status`) you tested.
The maintainer aims to reply within a week. Fixes land on `main`; there are no maintained release branches.

## What is in scope

- Anything that lets an agent or another local process read secrets it should not see (the access token, API keys,
  the Telegram bot token, files outside the task's worktree) despite the sandbox.
- Access to the service's API or MCP endpoint without the token, or from another host than `127.0.0.1`/`localhost`.
- Ways for a task, chat message, knowledge base page or repository content to make the service run commands it should not.

## Known limits

The macOS sandbox (Seatbelt) blocks direct reads and writes of secret files by an agent and its child processes. A
process started through launchd does not inherit the sandbox; this boundary is documented in
[app/README.md](app/README.md) under "Песочница агентов" (agent sandbox). Reports that only restate it are not
vulnerabilities, but ways to make it worse or to close it are welcome.
