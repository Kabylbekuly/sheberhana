import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { createAntigravityAdapter } from "../src/engines/antigravity.ts";
import { createClaudeApiAdapter } from "../src/engines/claude-api.ts";
import type { ClaudeApiProxy } from "../src/engines/claude-api-proxy.ts";
import { claudeArgs, createClaudeAdapter } from "../src/engines/claude.ts";
import { createCodexAdapter } from "../src/engines/codex.ts";
import {
  chatSandboxRules,
  claudeProjectDirName,
  deniedPaths,
  pathForms,
  probeSandbox,
  sandboxed,
  SANDBOX_MARKER,
  sandboxProfile,
  sbplString,
  within,
} from "../src/engines/sandbox.ts";
import type { ChatIsolation, EngineAdapter, EngineJob } from "../src/engines/types.ts";

// SPR-58: профиль песочницы хода чата — сверх секретов закрыты SHEBERHANA_HOME (кроме папки чата и kbDir), другие проекты
// и их папки Claude Code. Настоящий sandbox-exec — как в engine-sandbox.test.ts: пропуск только при missing и nested.

const REAL_PROBE = await probeSandbox();
const REAL_SKIP = REAL_PROBE === "missing"
  ? "нет /usr/bin/sandbox-exec"
  : REAL_PROBE === "nested"
    ? "вложенная песочница недоступна (проверка уже в песочнице)"
    : false;

delete process.env[SANDBOX_MARKER];

function tmp(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-sbx-chat-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Раскладка: SHEBERHANA_HOME (через симлинк) с базой, логами, своим и чужим чатом; свой и чужой проект в общей папке
 * projects/; проект «выше своего» — сама projects/; домашняя папка с ~/.claude/projects своего и чужого проекта.
 */
function layout(t: { after(fn: () => void): void }) {
  const root = tmp(t);
  const real = path.join(root, "sheberhana-home");
  const link = path.join(root, "home-link");
  const chat = path.join(real, "chats", "chat-1");
  const kb = path.join(chat, "kb");
  const alien = path.join(real, "chats", "chat-2");
  for (const d of [path.join(real, "logs"), path.join(real, "backups"), kb, alien]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(real, link);
  const write = (f: string, s: string) => fs.writeFileSync(f, s);
  write(path.join(real, "sheberhana.db"), "DB");
  write(path.join(real, "sheberhana.db-wal"), "WAL");
  write(path.join(real, "sheberhana.db-shm"), "SHM");
  write(path.join(real, "token"), "TOKEN");
  write(path.join(real, "logs", "run-1.log"), "LOG");
  write(path.join(real, "backups", "b.db"), "BACKUP");
  write(path.join(chat, "thread.md"), "THREAD");
  write(path.join(kb, "INDEX.md"), "KB");
  write(path.join(alien, "thread.md"), "ALIEN");
  const projects = path.join(root, "projects");
  const own = path.join(projects, "own");
  const other = path.join(projects, "other");
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  write(path.join(own, "README.md"), "OWN");
  write(path.join(other, "README.md"), "OTHER");
  const user = path.join(root, "user");
  const claudeProjects = path.join(user, ".claude", "projects");
  const ownMem = path.join(claudeProjects, claudeProjectDirName(own));
  const otherMem = path.join(claudeProjects, claudeProjectDirName(other));
  fs.mkdirSync(ownMem, { recursive: true });
  fs.mkdirSync(otherMem, { recursive: true });
  write(path.join(ownMem, "s.jsonl"), "OWNMEM");
  write(path.join(otherMem, "s.jsonl"), "OTHERMEM");
  write(path.join(user, ".claude", "settings.json"), "SETTINGS");
  // projects/ — проект выше своего: закрыт (его прочие подпапки чужие), свой проект внутри открыт обратно
  write(path.join(projects, "TOP.md"), "TOP");
  const iso: ChatIsolation = { projectDir: own, otherProjects: [other, projects], allow: [chat, kb] };
  return { root, real, link, chat, kb, alien, projects, own, other, user, claudeProjects, ownMem, otherMem, iso };
}

// ---------- правила и профиль ----------

test("claudeProjectDirName: каждый символ, кроме латиницы и цифр, — «-»", () => {
  assert.equal(claudeProjectDirName("/Users/admin/qjira-wt/x.y_z"), "-Users-admin-qjira-wt-x-y-z");
  assert.equal(claudeProjectDirName("/Users/admin/Мой ауыл"), "-Users-admin---------");
});

test("pathForms: симлинк — и путь ссылки, и настоящий; файла нет — заданная форма и realpath папки", (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, "real"));
  fs.symlinkSync(path.join(root, "real"), path.join(root, "ln"));
  assert.deepEqual(pathForms(path.join(root, "ln")), [path.join(root, "ln"), path.join(root, "real")]);
  assert.deepEqual(pathForms(path.join(root, "ln", "нет")), [path.join(root, "ln", "нет"), path.join(root, "real", "нет")]);
  assert.deepEqual(pathForms("/нет/такого"), ["/нет/такого"]);
});

test("chatSandboxRules: закрыты SHEBERHANA_HOME (обе формы), ~/.claude/projects, другой проект и проект выше своего; свой — обратно", (t) => {
  const l = layout(t);
  const r = chatSandboxRules(l.link, l.user, l.iso);
  assert.deepEqual(r.deny, [l.link, l.real, l.claudeProjects, l.other, l.projects]);
  assert.deepEqual(r.own, [l.own]);
  // свой проект — только на чтение: ход чата ничего в нём не пишет
  assert.deepEqual(r.ownNoWrite, [l.own]);
  assert.deepEqual(r.denyInOwn, []);
  assert.deepEqual(r.allow, [l.chat, l.kb, l.ownMem]);
  // метаданные — папкам над открытыми внутри закрытых: projects/ (над своим), SHEBERHANA_HOME/chats, ~/.claude/projects;
  // и самой ссылке SHEBERHANA_HOME: без перехода по ней путь через ссылку к папке чата закрыт
  assert.deepEqual(new Set(r.metadata), new Set([l.projects, l.real, path.join(l.real, "chats"), l.chat, l.claudeProjects, l.link]));
  assert.ok(!r.metadata.includes(l.root) && !r.metadata.includes(l.user), r.metadata.join(" "));
});

test("chatSandboxRules: другой проект по тому же пути, что свой, не закрывается; внутри своего — закрывается снова", (t) => {
  const l = layout(t);
  const inner = path.join(l.own, "vendor");
  const r = chatSandboxRules(l.real, l.user, { projectDir: l.own, otherProjects: [l.own, `${l.own}/`, inner], allow: [] });
  assert.ok(!r.deny.includes(l.own), r.deny.join(" "));
  assert.ok(r.deny.includes(inner));
  // открытие своего проекта открыло бы и вложенный чужой: он закрыт ещё раз, после своего
  assert.deepEqual(r.denyInOwn, [inner]);
  // папка с именем на «..» внутри своего проекта — внутри, а не выше: закрывается снова
  const dots = path.join(l.own, "..backup");
  const r3 = chatSandboxRules(l.real, l.user, { projectDir: l.own, otherProjects: [dots], allow: [] });
  assert.deepEqual(r3.denyInOwn, [dots]);
  // папка «own-2» рядом — не предок своего проекта, а сосед: закрывается (сравнение по папкам, не по префиксу строки)
  const r2 = chatSandboxRules(l.real, l.user, { projectDir: l.own, otherProjects: [`${l.own}-2`], allow: [] });
  assert.ok(r2.deny.includes(`${l.own}-2`));
  assert.deepEqual(r2.denyInOwn, []);
});

test("chatSandboxRules: проект внутри SHEBERHANA_HOME открыт обратно; проект над SHEBERHANA_HOME — SHEBERHANA_HOME и ~/.claude/projects закрыты снова", (t) => {
  const l = layout(t);
  const inHome = path.join(l.real, "projects", "p");
  const r = chatSandboxRules(l.real, l.user, { projectDir: inHome, otherProjects: [], allow: [l.chat] });
  assert.ok(r.deny.includes(l.real));
  assert.deepEqual(r.own, [inHome]);
  assert.deepEqual(r.ownNoWrite, [inHome]);
  assert.deepEqual(r.denyInOwn, []);
  assert.ok(r.metadata.includes(path.join(l.real, "projects")));
  // свой проект — домашняя папка пользователя: всё закрытое лежит внутри и закрыто снова, папка чата — обратно
  const r2 = chatSandboxRules(path.join(l.user, ".sheberhana"), l.user, { projectDir: l.user, otherProjects: [l.other], allow: [path.join(l.user, ".sheberhana", "chats", "chat-1")] });
  assert.deepEqual(r2.denyInOwn, [path.join(l.user, ".sheberhana"), l.claudeProjects]);
  // в нём ~/.claude и ~/.claude.json, куда claude пишет своё состояние: на запись свой проект не закрывается
  assert.deepEqual(r2.ownNoWrite, []);
  assert.deepEqual(r2.allow, [path.join(l.user, ".sheberhana", "chats", "chat-1"), path.join(l.claudeProjects, claudeProjectDirName(l.user))]);
});

test("профиль чата: запрет папок, свой проект на чтение, вложенное снова, папки хода обратно, метаданные, затем секреты", () => {
  const p = sandboxProfile(["/h/token"], {
    deny: ["/h", "/p/other", "/p", "/p/own/vendor"],
    own: ["/p/own"],
    ownNoWrite: ["/p/own"],
    denyInOwn: ["/p/own/vendor"],
    allow: ["/h/chats/chat-1"],
    metadata: ["/h", "/h/chats"],
  });
  const order = [
    `(deny file-read* file-write* (subpath "/h") (subpath "/p/other") (subpath "/p") (subpath "/p/own/vendor"))\n`,
    `(allow file-read* (subpath "/p/own"))\n`,
    `(deny file-write* (subpath "/p/own"))\n`,
    `(deny file-read* file-write* (subpath "/p/own/vendor"))\n`,
    `(allow file-read* file-write* (subpath "/h/chats/chat-1"))\n`,
    `(allow file-read-metadata (literal "/h") (literal "/h/chats"))\n`,
    `(deny file-read* file-write* (literal "/h/token"))\n`,
  ];
  // в SBPL побеждает последнее подходящее правило: порядок важен
  let at = 0;
  for (const line of order) {
    const i = p.indexOf(line, at);
    assert.ok(i >= at, `${line}\n${p}`);
    at = i + line.length;
  }
  assert.ok(p.includes(`(deny file-write-unlink (literal "/h") (literal "/") (literal "/p") (literal "/p/own"))\n`), p);
  // пустые списки — правила нет (пустое правило SBPL не принимает)
  const bare = sandboxProfile(["/h/token"], { deny: ["/h"], own: [], ownNoWrite: [], denyInOwn: [], allow: [], metadata: [] });
  assert.ok(!bare.includes("(allow file-"), bare);
  assert.equal(bare.split("(deny file-read* file-write*").length, 3, bare);
});

test("профиль исполнителя без chat не меняется: ни subpath, ни allow", () => {
  const p = sandboxProfile(["/h/token"]);
  assert.ok(!p.includes("subpath") && !p.includes("(allow file-"), p);
  assert.equal(p, sandboxProfile(["/h/token"], undefined));
});

// ---------- проводка ----------

const FAKE_SANDBOX = `#!/bin/sh
printf '%s\\0' "$@" > "$SBX_ARGV"
`;

function fake(root: string): { exec: string; argv(): string[] } {
  const exec = path.join(root, "fake-sandbox-exec");
  fs.writeFileSync(exec, FAKE_SANDBOX, { mode: 0o755 });
  const file = path.join(root, "argv");
  return { exec, argv: () => fs.readFileSync(file, "utf8").split("\0").slice(0, -1) };
}

function job(cwd: string, extra: Partial<EngineJob> = {}): EngineJob {
  const ok = () => Promise.resolve({ ok: true, message: "" });
  return {
    role: "lead",
    agent: "главный",
    taskId: null,
    taskFile: null,
    cwd,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    readOnly: true,
    noShell: true,
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok },
    signal: new AbortController().signal,
    ...extra,
  };
}

async function drain(a: EngineAdapter, j: EngineJob): Promise<EngineEvent[]> {
  const evs: EngineEvent[] = [];
  for await (const e of a.run(j)) evs.push(e);
  return evs;
}

test("claude: задание с chatIsolation — профиль чата; без него — прежний профиль исполнителя", async (t) => {
  const l = layout(t);
  const sbx = fake(l.root);
  const bin = path.join(l.root, "agent");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const env = { ...process.env, SHEBERHANA_HOME: l.link, SBX_ARGV: path.join(l.root, "argv") };
  const a = createClaudeAdapter({ bin, env, sandboxExec: sbx.exec });

  await drain(a, job(l.own, { chatIsolation: l.iso }));
  const chat = sbx.argv()[1]!;
  for (const d of [l.link, l.real, l.other]) assert.ok(chat.includes(`(subpath ${sbplString(d)})`), d);
  assert.ok(chat.includes(`(allow file-read* file-write* (subpath ${sbplString(l.chat)})`), chat);
  // секреты закрыты и в профиле чата, последним правилом
  assert.ok(chat.lastIndexOf(`(literal ${sbplString(path.join(l.real, "token"))})`) > chat.indexOf("(allow file-"), chat);

  const plain = job(l.own);
  await drain(a, plain);
  const argv = sbx.argv();
  assert.equal(argv[1], sandboxProfile(deniedPaths(l.link)));
  assert.ok(!argv[1]!.includes("subpath"));
  assert.deepEqual(argv.slice(2), ["/usr/bin/env", `${SANDBOX_MARKER}=1`, bin, ...claudeArgs(plain)]);
});

test("sandboxed: chat — профиль чата с домашней папкой из userHome", (t) => {
  const l = layout(t);
  const sbx = fake(l.root);
  const cmd = sandboxed("/bin/sh", [], { home: l.real, env: process.env, cwd: l.own, sandboxExec: sbx.exec, userHome: l.user, chat: l.iso });
  assert.equal(cmd.args[1], sandboxProfile(deniedPaths(l.real, l.user), chatSandboxRules(l.real, l.user, l.iso)));
  assert.ok(cmd.args[1]!.includes(`(subpath ${sbplString(l.claudeProjects)})`));
});

test("sandboxed: chat без userHome — ~/.claude/projects домашней папки процесса", (t) => {
  const l = layout(t);
  const sbx = fake(l.root);
  const cmd = sandboxed("/bin/sh", [], { home: l.real, env: process.env, cwd: l.own, sandboxExec: sbx.exec, chat: l.iso });
  assert.equal(cmd.args[1], sandboxProfile(deniedPaths(l.real), chatSandboxRules(l.real, os.homedir(), l.iso)));
  assert.ok(cmd.args[1]!.includes(`(subpath ${sbplString(path.join(os.homedir(), ".claude", "projects"))})`));
  assert.ok(!cmd.args[1]!.includes(`(subpath ${sbplString(l.claudeProjects)})`));
});

// ---------- настоящий sandbox-exec ----------

// Пробует прочитать (файл — содержимое, папку — список) и записать (файл — дописать, папку — создать файл) каждый путь.
const PROBE = `
const fs = require("node:fs");
const path = require("node:path");
const out = [];
for (const f of process.env.STUB_TRY.split("\\n")) {
  let r, w;
  try { r = fs.statSync(f).isDirectory() ? "list:" + fs.readdirSync(f).length : "read:" + fs.readFileSync(f, "utf8"); } catch (e) { r = "read:" + e.code; }
  try {
    if (fs.statSync(f).isDirectory()) fs.writeFileSync(path.join(f, "probe-new"), "N"); else fs.appendFileSync(f, "X");
    w = "write:ok";
  } catch (e) { w = "write:" + e.code; }
  out.push(r + " " + w);
}
fs.writeFileSync(process.env.STUB_OUT, out.join("\\n") + "\\n");
`;

function probe(l: ReturnType<typeof layout>, home: string, chat: ChatIsolation | undefined, tries: string[]): string[] {
  const out = path.join(l.root, "out");
  const cmd = sandboxed(process.execPath, ["-e", PROBE], {
    home,
    env: process.env,
    cwd: l.own,
    userHome: l.user,
    ...(chat ? { chat } : {}),
  });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { env: { ...process.env, STUB_TRY: tries.join("\n"), STUB_OUT: out }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return fs.readFileSync(out, "utf8").trim().split("\n");
}

const DENIED = "read:EPERM write:EPERM";

test("песочница чата: база, -wal, -shm, logs/, backups/, чужой чат и токен закрыты; свой чат и kbDir читаются и пишутся", { skip: REAL_SKIP }, (t) => {
  const l = layout(t);
  const closed = [
    path.join(l.link, "sheberhana.db"),
    path.join(l.real, "sheberhana.db"),
    path.join(l.real, "sheberhana.db-wal"),
    path.join(l.real, "sheberhana.db-shm"),
    path.join(l.real, "logs", "run-1.log"),
    path.join(l.real, "backups", "b.db"),
    path.join(l.alien, "thread.md"),
    path.join(l.real, "token"),
  ];
  const lines = probe(l, l.link, l.iso, [...closed, l.alien, path.join(l.chat, "thread.md"), path.join(l.kb, "INDEX.md"), l.chat, path.join(l.link, "chats", "chat-1", "thread.md")]);
  closed.forEach((f, i) => assert.equal(lines[i], DENIED, f));
  // список чужой папки чата и запись в неё — тоже нет
  assert.equal(lines[closed.length], DENIED);
  const own = lines.slice(closed.length + 1);
  assert.deepEqual(own, ["read:THREAD write:ok", "read:KB write:ok", "list:2 write:ok", "read:THREADX write:ok"]);
  // закрытые файлы не тронуты, свои — дописаны
  assert.equal(fs.readFileSync(path.join(l.real, "sheberhana.db"), "utf8"), "DB");
  assert.equal(fs.readFileSync(path.join(l.alien, "thread.md"), "utf8"), "ALIEN");
  assert.ok(!fs.existsSync(path.join(l.alien, "probe-new")));
  assert.ok(fs.existsSync(path.join(l.chat, "probe-new")));
});

test("песочница чата: другой проект и его папка Claude Code закрыты; свой проект читается, но не пишется; своя папка Claude Code и ~/.claude доступны", { skip: REAL_SKIP }, (t) => {
  const l = layout(t);
  const lines = probe(l, l.real, l.iso, [
    path.join(l.other, "README.md"),
    path.join(l.otherMem, "s.jsonl"),
    l.claudeProjects,
    // проект выше своего: его файл и список закрыты
    path.join(l.projects, "TOP.md"),
    l.projects,
    path.join(l.own, "README.md"),
    path.join(l.ownMem, "s.jsonl"),
    path.join(l.user, ".claude", "settings.json"),
  ]);
  assert.deepEqual(lines, [DENIED, DENIED, DENIED, DENIED, DENIED, "read:OWN write:EPERM", "read:OWNMEM write:ok", "read:SETTINGS write:ok"]);
  assert.equal(fs.readFileSync(path.join(l.other, "README.md"), "utf8"), "OTHER");
  assert.equal(fs.readFileSync(path.join(l.own, "README.md"), "utf8"), "OWN");
  assert.equal(fs.readFileSync(path.join(l.projects, "TOP.md"), "utf8"), "TOP");
});

test("песочница чата: проект внутри SHEBERHANA_HOME читается (не пишется), база рядом — нет; realpath своего проекта работает", { skip: REAL_SKIP }, (t) => {
  const l = layout(t);
  const inHome = path.join(l.real, "projects", "p");
  fs.mkdirSync(inHome, { recursive: true });
  fs.writeFileSync(path.join(inHome, "README.md"), "INHOME");
  const iso: ChatIsolation = { projectDir: inHome, otherProjects: [l.own], allow: [l.chat] };
  const lines = probe(l, l.real, iso, [path.join(inHome, "README.md"), path.join(l.real, "sheberhana.db"), path.join(l.own, "README.md")]);
  assert.deepEqual(lines, ["read:INHOME write:EPERM", DENIED, DENIED]);
  // stat папок над своим проектом (realpath JS обходит их lstat) разрешён: метаданные, не список
  const out = path.join(l.root, "rp");
  const cmd = sandboxed(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(out)}, require("node:fs").realpathSync(${JSON.stringify(inHome)}))`], {
    home: l.real,
    env: process.env,
    cwd: inHome,
    userHome: l.user,
    chat: iso,
  });
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(out, "utf8"), inHome);
});

test("песочница исполнителя (без chat): sheberhana.db, logs/ и другой проект по-прежнему читаются, токен — нет", { skip: REAL_SKIP }, (t) => {
  const l = layout(t);
  const lines = probe(l, l.real, undefined, [
    path.join(l.real, "sheberhana.db"),
    path.join(l.real, "logs", "run-1.log"),
    path.join(l.other, "README.md"),
    path.join(l.real, "token"),
  ]);
  assert.deepEqual(lines, ["read:DB write:ok", "read:LOG write:ok", "read:OTHER write:ok", DENIED]);
});

test("песочница чата (sh): cat, ln, cp базы, перенос SHEBERHANA_HOME и папки над другим проектом — Operation not permitted", { skip: REAL_SKIP }, (t) => {
  const l = layout(t);
  // папка над другим проектом, но не над своим: её перенос открыл бы проект по новому пути
  const parent = path.join(l.root, "elsewhere");
  const far = path.join(parent, "far");
  fs.mkdirSync(far, { recursive: true });
  fs.writeFileSync(path.join(far, "README.md"), "FAR");
  const iso = { ...l.iso, otherProjects: [...l.iso.otherProjects, far] };
  const db = path.join(l.real, "sheberhana.db");
  const script = [
    `cat "$1" || true`,
    `ln "$1" "$2/hl" && echo ln:ok`,
    `cp "$1" "$2/cp" && echo cp:ok`,
    `mv "$3" "$2/home2" && echo mvhome:ok`,
    `mv "$4" "$2/else2" && echo mvparent:ok`,
    `cat "$5/README.md" && echo`,
  ].join("\n");
  const cmd = sandboxed("/bin/sh", ["-c", `exec 2>&1\n${script}`, "sh", db, l.root, l.real, parent, l.own], {
    home: l.real,
    env: process.env,
    cwd: l.own,
    userHome: l.user,
    chat: iso,
  });
  const r = spawnSync(cmd.bin, cmd.args, { encoding: "utf8" });
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 6, r.stdout);
  for (const [i, name] of [[0, "cat"], [1, "ln"], [2, "cp"], [3, "mv"], [4, "mv"]] as const) {
    assert.ok(lines[i]!.startsWith(`${name}: `) && lines[i]!.endsWith(": Operation not permitted"), `${i}: ${lines[i]}`);
  }
  assert.equal(lines[5], "OWN");
  for (const f of ["hl", "cp", "home2", "else2"]) assert.ok(!fs.existsSync(path.join(l.root, f)), f);
});

// ---------- кто применяет профиль чата ----------

test("within: «..backup» — внутри, «..» и «../x» — выше", () => {
  assert.equal(within("/p/own/..backup", "/p/own"), true);
  assert.equal(within("/p/own/..backup/x", "/p/own"), true);
  assert.equal(within("/p/own", "/p/own"), true);
  assert.equal(within("/p", "/p/own"), false);
  assert.equal(within("/p/own-2", "/p/own"), false);
  assert.equal(within("/q", "/p/own"), false);
});

test("флаг chatIsolation: claude и claude-api — да; codex и antigravity — нет (ход чата им не дают)", (t) => {
  const root = tmp(t);
  assert.equal(createClaudeAdapter({ bin: "/нет/claude" }).chatIsolation, true);
  assert.equal(createClaudeApiAdapter({ bin: "/нет/claude", keyFile: path.join(root, "key") }).chatIsolation, true);
  assert.notEqual(createCodexAdapter({ bin: "/нет/codex" }).chatIsolation, true);
  assert.notEqual(createAntigravityAdapter({ bin: "/нет/agy" }).chatIsolation, true);
});

test("claude-api: задание с chatIsolation доходит до песочницы — профиль чата", async (t) => {
  const l = layout(t);
  const sbx = fake(l.root);
  const bin = path.join(l.root, "agent");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const keyFile = path.join(l.root, "anthropic-key");
  fs.writeFileSync(keyFile, "sk-test-key\n", { mode: 0o600 });
  const proxy: ClaudeApiProxy = { url: async () => "http://127.0.0.1:9", issue: () => "run-token", revoke: () => {}, close: async () => {} };
  const env = { ...process.env, SHEBERHANA_HOME: l.link, SBX_ARGV: path.join(l.root, "argv") };
  const a = createClaudeApiAdapter({ bin, env, keyFile, proxy, sandboxExec: sbx.exec });
  await drain(a, job(l.own, { chatIsolation: l.iso }));
  const profile = sbx.argv()[1]!;
  for (const d of [l.link, l.real, l.other]) assert.ok(profile.includes(`(subpath ${sbplString(d)})`), d);
  assert.ok(profile.includes(`(allow file-read* (subpath ${sbplString(l.own)}))`), profile);
  assert.ok(profile.includes(`(allow file-read* file-write* (subpath ${sbplString(l.chat)})`), profile);
  // без поля — профиль исполнителя
  await drain(a, job(l.own));
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(l.link)));
});

test("ход чата без песочницы не запускается и при SHEBERHANA_ALLOW_UNSANDBOXED=1: нет sandbox-exec и вложенная песочница", async (t) => {
  const l = layout(t);
  const warn = () => {};
  const base = { home: l.real, env: process.env, cwd: l.own, userHome: l.user, allowUnsandboxed: true, warn };
  // нет sandbox-exec
  const missing = path.join(l.root, "нет-sandbox-exec");
  assert.throws(() => sandboxed("/bin/sh", [], { ...base, sandboxExec: missing, chat: l.iso }), /ход чата не запущен: нет .*база доски/);
  assert.equal(sandboxed("/bin/sh", [], { ...base, sandboxExec: missing }).sandboxed, false);
  // вложенная песочница с нашим маркером: исполнителя запускаем без обёртки, ход чата — нет
  const nested = path.join(l.root, "nested-sandbox-exec");
  fs.writeFileSync(nested, "#!/bin/sh\necho 'sandbox_apply: Operation not permitted' >&2\nexit 71\n", { mode: 0o755 });
  // запас на спавн под нагрузкой полного прогона: проверяется исход пробы, а не тайминг
  assert.equal(await probeSandbox(nested, 30_000), "nested");
  assert.throws(
    () => sandboxed("/bin/sh", [], { ...base, sandboxExec: nested, inside: true, chat: l.iso }),
    /ход чата не запущен: вложенный .* не применяется/,
  );
  assert.equal(sandboxed("/bin/sh", [], { ...base, sandboxExec: nested, inside: true }).sandboxed, false);
});

test("claude: ход чата без песочницы — end с ошибкой, claude не запускается", async (t) => {
  const l = layout(t);
  const bin = path.join(l.root, "agent");
  const mark = path.join(l.root, "started");
  fs.writeFileSync(bin, `#!/bin/sh\ntouch ${JSON.stringify(mark)}\n`, { mode: 0o755 });
  const env = { ...process.env, SHEBERHANA_HOME: l.real, SHEBERHANA_ALLOW_UNSANDBOXED: "1" };
  const a = createClaudeAdapter({ bin, env, sandboxExec: path.join(l.root, "нет-sandbox-exec") });
  const evs = await drain(a, job(l.own, { chatIsolation: l.iso }));
  const end = evs.at(-1);
  assert.equal(end?.type, "end");
  assert.match(end?.type === "end" ? (end.error ?? "") : "", /ход чата не запущен/);
  assert.equal(fs.existsSync(mark), false);
});
