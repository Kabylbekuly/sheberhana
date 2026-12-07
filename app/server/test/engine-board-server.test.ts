import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { createAntigravityAdapter } from "../src/engines/antigravity.ts";
import { createClaudeAdapter } from "../src/engines/claude.ts";
import { createCodexAdapter } from "../src/engines/codex.ts";
import {
  BOARD_BODY_LIMIT,
  BOARD_FAILED,
  BOARD_SCRIPT,
  boardCommand,
  boardScript,
  Channel,
  installBoardScript,
  killGroup,
  startBoard,
} from "../src/engines/board-server.ts";
import type { EngineJob, EngineRole, EngineSession } from "../src/engines/types.ts";

function fakeSession(calls: string[], over: Partial<EngineSession> = {}): EngineSession {
  const ok = (what: string) => {
    calls.push(what);
    return Promise.resolve({ ok: true, message: `сделано: ${what}` });
  };
  return {
    note: (t) => ok(`note ${t}`),
    hold: (r) => ok(`hold ${r}`),
    done: () => ok("done"),
    approve: (t) => ok(`approve ${t ?? ""}`),
    reject: (t) => ok(`reject ${t}`),
    expandScope: (p, r) => ok(`expand ${p} ${r}`),
    discover: (i) => ok(`discover ${JSON.stringify(i)}`),
    ...over,
  };
}

function job(role: EngineRole, calls: string[], extra: Partial<EngineJob> = {}): EngineJob {
  return {
    role,
    agent: "a1",
    taskId: "T-1",
    taskFile: "/tmp/sheberhana-test-tasks/T-1.md",
    cwd: "/tmp",
    prompt: "p",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: fakeSession(calls),
    signal: new AbortController().signal,
    ...extra,
  };
}

const form = (o: Record<string, string>) => new URLSearchParams(o);

test("чужая задача — отказ, session не вызывается", async () => {
  const calls: string[] = [];
  const a = await boardCommand(job("worker", calls), form({ cmd: "note", id: "T-2", text: "x" }));
  assert.deepEqual(a, { ok: false, message: "можно только свою задачу T-1" });
  // note без id — тоже чужая (id обязателен для всех, кроме expand-scope и discover)
  const b = await boardCommand(job("worker", calls), form({ cmd: "note", text: "x" }));
  assert.equal(b.message, "можно только свою задачу T-1");
  // задания без задачи — отказ с «(нет)»
  const c = await boardCommand(job("worker", calls, { taskId: null }), form({ cmd: "note", id: "", text: "x" }));
  assert.equal(c.message, "можно только свою задачу (нет)");
  assert.deepEqual(calls, []);
});

test("команда не своей роли — отказ с причиной по роли", async () => {
  const calls: string[] = [];
  const w = await boardCommand(job("worker", calls), form({ cmd: "approve", id: "T-1" }));
  assert.deepEqual(w, { ok: false, message: "approve: исполнитель не выносит решение проверки по своей задаче" });
  const r = await boardCommand(job("reviewer", calls), form({ cmd: "done", id: "T-1" }));
  assert.deepEqual(r, { ok: false, message: "done: проверяющий не закрывает задачу и не ставит её на паузу — только approve или reject" });
  const l = await boardCommand(job("lead", calls), form({ cmd: "done", id: "T-1" }));
  assert.deepEqual(l, { ok: false, message: "done: команда done недоступна" });
  assert.deepEqual(calls, []);
  // свои команды у каждой роли проходят
  assert.equal((await boardCommand(job("reviewer", calls), form({ cmd: "reject", id: "T-1", text: "плохо" }))).ok, true);
  assert.equal((await boardCommand(job("lead", calls), form({ cmd: "hold", id: "T-1", text: "ждём" }))).ok, true);
  assert.deepEqual(calls, ["reject плохо", "hold ждём"]);
});

test("линза (readOnly): отказ во всех командах своей роли; без readOnly те же команды проходят", async () => {
  const calls: string[] = [];
  const lens = job("reviewer", calls, { readOnly: true });
  for (const [cmd, text] of [["note", "x"], ["approve", "ок"], ["reject", "плохо"]] as const) {
    const a = await boardCommand(lens, form({ cmd, id: "T-1", text }));
    assert.deepEqual(a, { ok: false, message: `${cmd}: линза только читает — команд доски у неё нет` });
  }
  assert.deepEqual(calls, []);
  const passed = await boardCommand(job("reviewer", calls), form({ cmd: "note", id: "T-1", text: "x" }));
  assert.equal(passed.ok, true);
  assert.deepEqual(calls, ["note x"]);
});

test("done вызывает session.done; note/hold/reject без текста — отказ", async () => {
  const calls: string[] = [];
  const d = await boardCommand(job("worker", calls), form({ cmd: "done", id: "T-1" }));
  assert.deepEqual(d, { ok: true, message: "сделано: done" });
  assert.deepEqual(calls, ["done"]);
  assert.equal((await boardCommand(job("worker", calls), form({ cmd: "note", id: "T-1", text: "  " }))).message, "note: пустой текст");
  assert.equal((await boardCommand(job("worker", calls), form({ cmd: "hold", id: "T-1" }))).message, "hold: нужна причина");
  assert.equal((await boardCommand(job("reviewer", calls), form({ cmd: "reject", id: "T-1" }))).message, "reject: нужны замечания");
  assert.deepEqual(calls, ["done"]);
});

test("expand-scope: без причины и без пути — отказ; с ними — вызов без id", async () => {
  const calls: string[] = [];
  const noReason = await boardCommand(job("worker", calls), form({ cmd: "expand-scope", path: "a/b.ts" }));
  assert.deepEqual(noReason, { ok: false, message: "expand-scope: нужна причина (--reason)" });
  const noPath = await boardCommand(job("worker", calls), form({ cmd: "expand-scope", text: "зачем" }));
  assert.deepEqual(noPath, { ok: false, message: "expand-scope: нужен путь" });
  assert.deepEqual(calls, []);
  const ok = await boardCommand(job("worker", calls), form({ cmd: "expand-scope", path: " a/b.ts ", text: "зачем" }));
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, ["expand a/b.ts зачем"]);
  // чужой id у expand-scope — отказ
  const other = await boardCommand(job("worker", calls), form({ cmd: "expand-scope", id: "T-9", path: "x", text: "y" }));
  assert.equal(other.message, "можно только свою задачу T-1");
  // сессия без expandScope
  const j = job("worker", calls);
  j.session = fakeSession(calls, { expandScope: undefined });
  const na = await boardCommand(j, form({ cmd: "expand-scope", path: "x", text: "y" }));
  assert.equal(na.message, "expand-scope: команда недоступна в этой сессии");
});

test("expand-scope и discover со своим id проходят", async () => {
  const calls: string[] = [];
  assert.equal((await boardCommand(job("worker", calls), form({ cmd: "expand-scope", id: "T-1", path: "x", text: "y" }))).ok, true);
  assert.equal((await boardCommand(job("worker", calls), form({ cmd: "discover", id: "T-1", text: "Баг" }))).ok, true);
  assert.deepEqual(calls, ["expand x y", `discover ${JSON.stringify({ title: "Баг", scope: [] })}`]);
  // discover с чужим id — отказ
  const other = await boardCommand(job("worker", calls), form({ cmd: "discover", id: "T-9", text: "Баг" }));
  assert.equal(other.message, "можно только свою задачу T-1");
  assert.equal(calls.length, 2);
});

test("discover: разбор scope, необязательные поля только непустые", async () => {
  const calls: string[] = [];
  const no = await boardCommand(job("worker", calls), form({ cmd: "discover" }));
  assert.equal(no.message, "discover: нужен заголовок задачи");
  await boardCommand(job("worker", calls), form({ cmd: "discover", text: "Баг", scope: " a.ts, ,b.ts", body: " ", area: "WEB" }));
  assert.deepEqual(calls, [`discover ${JSON.stringify({ title: "Баг", scope: ["a.ts", "b.ts"], area: "WEB" })}`]);
});

test("approve: звёзды проверяются, без звёзд — session.approve", async () => {
  const calls: string[] = [];
  const bad = await boardCommand(job("reviewer", calls), form({ cmd: "approve", id: "T-1", stars: "9" }));
  assert.equal(bad.message, "approve: звёзды — целое число от 1 до 5");
  const ok = await boardCommand(job("reviewer", calls), form({ cmd: "approve", id: "T-1", text: "хорошо" }));
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, ["approve хорошо"]);
});

test("неизвестная команда отсекается проверкой роли", async () => {
  const calls: string[] = [];
  const a = await boardCommand(job("worker", calls), form({ cmd: "rm", id: "T-1" }));
  assert.equal(a.message, "rm: исполнитель не выносит решение проверки по своей задаче");
});

async function post(url: string, auth: string | null, body: string, method = "POST"): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (auth !== null) headers.authorization = auth;
  const r = await fetch(url, { method, headers, ...(method === "POST" ? { body } : {}) });
  return { status: r.status, text: await r.text() };
}

test("startBoard: неверный токен и не POST — 401; ok — 200; отказ — 409; исключение — 500", async (t) => {
  const calls: string[] = [];
  const j = job("worker", calls);
  j.session = fakeSession(calls, { hold: () => Promise.reject(new Error("база недоступна")) });
  const board = await startBoard(j, "secret-token");
  t.after(() => board.close());
  assert.match(board.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const body = "cmd=done&id=T-1";
  assert.deepEqual(await post(board.url, "Bearer wrong-token!", body), { status: 401, text: "нет доступа" });
  assert.deepEqual(await post(board.url, "Bearer secret-tokeX", body), { status: 401, text: "нет доступа" });
  assert.deepEqual(await post(board.url, null, body), { status: 401, text: "нет доступа" });
  assert.deepEqual(await post(board.url, "Bearer secret-token", body, "GET"), { status: 401, text: "нет доступа" });
  assert.deepEqual(calls, []);

  assert.deepEqual(await post(board.url, "Bearer secret-token", body), { status: 200, text: "сделано: done" });
  assert.deepEqual(calls, ["done"]);
  assert.deepEqual(await post(board.url, "Bearer secret-token", "cmd=note&id=T-2&text=x"), { status: 409, text: "можно только свою задачу T-1" });
  // 500: модели — общий текст без текста исключения, само исключение — в лог сервиса
  const logged = t.mock.method(console, "error", () => {});
  const failed = await post(board.url, "Bearer secret-token", "cmd=hold&id=T-1&text=x");
  assert.deepEqual(failed, { status: 500, text: BOARD_FAILED });
  assert.doesNotMatch(failed.text, /база недоступна/);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0]!.arguments[0], "доска T-1: база недоступна");
});

test("startBoard: клиент обрывает соединение посреди тела — команда не выполнена, доска отвечает дальше", async (t) => {
  const calls: string[] = [];
  const board = await startBoard(job("worker", calls), "tok");
  t.after(() => board.close());
  const { port } = new URL(board.url);
  const req = http.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    headers: { authorization: "Bearer tok", "content-type": "application/x-www-form-urlencoded", "content-length": "1000" },
  });
  req.on("error", () => {});
  const closed = new Promise<void>((r) => req.once("close", () => r()));
  // первая часть тела дошла до сервиса (сокет её отправил) — затем обрыв
  await new Promise<void>((r) => req.write("cmd=done&id=T-1&text=", () => r()));
  req.destroy();
  await closed;
  assert.deepEqual(calls, []);
  assert.deepEqual(await post(board.url, "Bearer tok", "cmd=done&id=T-1"), { status: 200, text: "сделано: done" });
  assert.deepEqual(calls, ["done"]);
});

test("startBoard: тело ровно в предел проходит, на байт больше — 413 без вызова session", async (t) => {
  const calls: string[] = [];
  const board = await startBoard(job("worker", calls), "tok");
  t.after(() => board.close());
  const head = "cmd=note&id=T-1&text=";
  const fit = head + "a".repeat(BOARD_BODY_LIMIT - head.length);
  assert.equal((await post(board.url, "Bearer tok", fit)).status, 200);
  assert.equal(calls.length, 1);
  const r = await post(board.url, "Bearer tok", fit + "a");
  assert.deepEqual(r, { status: 413, text: `тело запроса больше ${BOARD_BODY_LIMIT} байт` });
  assert.equal(calls.length, 1);
  // после 413 доска продолжает отвечать
  assert.equal((await post(board.url, "Bearer tok", "cmd=done&id=T-1")).status, 200);
});

// Заглушка движка для всех трёх адаптеров: читает stdin, зовёт скрипт доски командами из STUB_CMDS
// (по строке, аргументы через \x1f) и пишет «rc=<код> <ответ>» по строке в STUB_OUT.
const ENGINE_STUB = `#!/usr/bin/env bash
cat > /dev/null
while IFS= read -r line; do
  IFS=$'\\x1f' read -r -a args <<< "$line"
  out="$("$STUB_SHEBER" "\${args[@]}" 2>&1)"; echo "rc=$? $out" >> "$STUB_OUT"
done < "$STUB_CMDS"
`;

type AdapterName = "claude" | "codex" | "antigravity";

async function runAdapter(name: AdapterName, readOnly: boolean): Promise<{ calls: string[]; out: string[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sheberhana-board-${name}-`));
  try {
    const bin = path.join(root, "engine");
    fs.writeFileSync(bin, ENGINE_STUB, { mode: 0o755 });
    fs.mkdirSync(path.join(root, ".tasks"));
    fs.mkdirSync(path.join(root, "wt"));
    // вход codex для его папки настроек (home: root)
    fs.mkdirSync(path.join(root, ".codex"));
    fs.writeFileSync(path.join(root, ".codex", "auth.json"), "{}");
    const calls: string[] = [];
    const j = job("reviewer", calls, { taskFile: path.join(root, ".tasks", "T-1.md"), cwd: path.join(root, "wt"), readOnly });
    fs.writeFileSync(j.taskFile!, "# задача\n");
    const cmds = [["note", "T-1", "a1", "заметка"], ["approve", "T-1", "a1", "ок"], ["reject", "T-1", "a1", "плохо"]];
    fs.writeFileSync(path.join(root, "cmds"), cmds.map((c) => c.join("\x1f")).join("\n") + "\n");
    const env = { ...process.env, STUB_SHEBER: boardScript(j), STUB_CMDS: path.join(root, "cmds"), STUB_OUT: path.join(root, "out") };
    const adapter = name === "claude"
      ? createClaudeAdapter({ bin, env })
      : name === "codex"
        ? createCodexAdapter({ bin, env, home: root })
        : createAntigravityAdapter({ bin, env });
    let end: EngineEvent | undefined;
    for await (const e of adapter.run(j)) if (e.type === "end") end = e;
    const outFile = path.join(root, "out");
    assert.ok(fs.existsSync(outFile), `заглушка ${name} не дошла до доски: ${JSON.stringify(end)}`);
    const out = fs.readFileSync(outFile, "utf8").trim().split("\n");
    return { calls, out };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const name of ["claude", "codex", "antigravity"] as const) {
  test(`адаптер ${name}: линза (readOnly) получает отказ доски во всех командах`, async () => {
    const lens = await runAdapter(name, true);
    assert.deepEqual(lens.calls, []);
    assert.equal(lens.out.length, 3);
    for (const [i, cmd] of ["note", "approve", "reject"].entries()) {
      assert.match(lens.out[i]!, new RegExp(`^rc=1 .*${cmd}: линза только читает`));
    }
    // тот же проверяющий без readOnly — команды доходят до session (заглушка правда зовёт доску)
    const plain = await runAdapter(name, false);
    assert.deepEqual(plain.calls, ["note заметка", "approve ок", "reject плохо"]);
  });
}

test("Channel отдаёт события по порядку до end и закрывается", async () => {
  const ch = new Channel();
  const got: EngineEvent[] = [];
  const reader = (async () => {
    for await (const e of ch.drain()) got.push(e);
  })();
  ch.push({ type: "text", text: "a" });
  await new Promise((r) => setImmediate(r));
  ch.push({ type: "text", text: "b" });
  assert.equal(ch.closed, false);
  ch.push({ type: "end", exit_code: 0 });
  assert.equal(ch.closed, true);
  ch.push({ type: "text", text: "после end" });
  ch.push({ type: "end", exit_code: 1 });
  await reader;
  assert.deepEqual(got, [
    { type: "text", text: "a" },
    { type: "text", text: "b" },
    { type: "end", exit_code: 0 },
  ]);
});

test("Channel: события до начала чтения не теряются", async () => {
  const ch = new Channel();
  ch.push({ type: "text", text: "x" });
  ch.push({ type: "end", exit_code: null, error: "остановлен" });
  const got: EngineEvent[] = [];
  for await (const e of ch.drain()) got.push(e);
  assert.deepEqual(got, [{ type: "text", text: "x" }, { type: "end", exit_code: null, error: "остановлен" }]);
});

test("installBoardScript: два одновременных вызова оставляют целый исполняемый файл без временных", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-board-srv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // крупный источник: при записи без rename второй вызов застал бы файл недописанным
  const src = path.join(root, "src.sh");
  const content = "#!/usr/bin/env bash\n" + "# строка заполнения\n".repeat(50_000);
  fs.writeFileSync(src, content);
  const file = path.join(root, "nested", "dir", "sheber");
  await Promise.all([installBoardScript(file, src), installBoardScript(file, src)]);
  assert.equal(fs.readFileSync(file, "utf8"), content);
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["sheber"]);
});

test("installBoardScript по умолчанию копирует claude-board.sh", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-board-srv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "sheber");
  await installBoardScript(file);
  assert.equal(fs.readFileSync(file, "utf8"), fs.readFileSync(BOARD_SCRIPT, "utf8"));
  assert.equal(fs.statSync(file).mode & 0o111, 0o111);
});

test("installBoardScript: сбой rename — временный файл удалён, ошибка наружу", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-board-srv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // на месте скрипта — непустая папка: rename файла поверх неё падает
  const file = path.join(root, "sheber");
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, "x"), "x");
  await assert.rejects(installBoardScript(file));
  assert.deepEqual(fs.readdirSync(root), ["sheber"]);
});

test("installBoardScript: временный файл с тем же именем уже есть (EEXIST) — чужой файл не удалён", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-board-srv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(crypto, "randomBytes", () => Buffer.from("00000000", "hex"));
  const file = path.join(root, "sheber");
  const foreign = `${file}.${process.pid}.00000000`;
  fs.writeFileSync(foreign, "чужой");
  await assert.rejects(installBoardScript(file), { code: "EEXIST" });
  assert.equal(fs.readFileSync(foreign, "utf8"), "чужой");
  assert.ok(!fs.existsSync(file));
});

test("installBoardScript: сбой уборки не перекрывает исходную ошибку rename", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-board-srv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "sheber");
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, "x"), "x");
  const rm = t.mock.method(fsp, "rm", () => Promise.reject(new Error("rm сломан")));
  await assert.rejects(installBoardScript(file), (e: NodeJS.ErrnoException) => {
    assert.notEqual(e.message, "rm сломан");
    assert.ok(e.code, "ошибка rename с кодом");
    return true;
  });
  assert.equal(rm.mock.callCount(), 1);
});

test("installBoardScript: папка, открытая на запись всем, — отказ без записи", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-board-srv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "open");
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o777);
  await assert.rejects(installBoardScript(path.join(dir, "sheber")), /папка доски .* чужая или открыта на запись другим/);
  assert.deepEqual(fs.readdirSync(dir), []);
  // ссылка вместо папки — тоже отказ
  const link = path.join(root, "link");
  fs.symlinkSync(root, link);
  await assert.rejects(installBoardScript(path.join(link, "sheber")), /чужая/);
  assert.ok(!fs.existsSync(path.join(root, "sheber")));
});

test("boardScript: рядом с файлом задачи, без него — в своей закрытой папке пользователя", async (t) => {
  const calls: string[] = [];
  assert.equal(boardScript(job("worker", calls)), "/tmp/sheberhana-test-tasks/sheber");
  const own = boardScript(job("worker", calls, { taskFile: null }));
  assert.equal(own, path.join(os.tmpdir(), `sheberhana-board-${process.getuid!()}`, "sheber"));
  await installBoardScript(own);
  t.after(() => fs.rmSync(own, { force: true }));
  const st = fs.statSync(path.dirname(own));
  assert.equal(st.uid, process.getuid!());
  assert.equal(st.mode & 0o002, 0);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("killGroup снимает всю группу: и процесс движка, и его дочерний процесс", { timeout: 20_000 }, async (t) => {
  // sh запускает sleep в фоне и ждёт его; сигнал только sh (без минуса) оставил бы sleep живым.
  // sleep не держит stdout: иначе 'close' ждал бы его конца и тест прошёл бы и на сломанном killGroup
  const child = spawn("sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!; wait"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const grandchild = await new Promise<number>((r) => child.stdout.once("data", (b: Buffer) => r(Number(String(b).trim()))));
  t.after(() => {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  });
  assert.ok(alive(grandchild));
  const closed = new Promise<NodeJS.Signals | null>((r) => child.once("close", (_c, sig) => r(sig)));
  killGroup(child.pid, "SIGTERM");
  assert.equal(await closed, "SIGTERM");
  for (let i = 0; i < 100 && alive(grandchild); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!alive(grandchild), "дочерний sleep снят вместе с группой");
});

test("killGroup: без pid и для несуществующей группы молча ничего не делает", () => {
  assert.doesNotThrow(() => killGroup(undefined, "SIGTERM"));
  assert.doesNotThrow(() => killGroup(2_147_483_646, "SIGTERM"));
});
