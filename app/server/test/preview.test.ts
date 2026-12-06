import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, PreviewSchema } from "@sheberhana/shared";
import { createPreviewManager } from "../src/runner/preview.ts";
import type { PreviewManagerOptions } from "../src/runner/preview.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { register, registerPreview } from "../src/api/preview.ts";
import type { ApiContext } from "../src/api/context.ts";
import { getTask } from "../src/db/tasks.ts";
import { gitOk } from "../src/git/exec.ts";

// заглушка dev-сервера: слушает порт из аргумента и пишет строку «listening <port>».
// Аргументы: порт, адрес (по умолчанию 127.0.0.1), число повторов при занятом порту (по умолчанию 100 по 50 мс).
// Между проверкой свободы порта менеджером и listen порт может занять другой процесс (параллельные прогоны
// тестов, скриншоты, живой сервис). Упавшая заглушка выпадала из предела, и тест «не больше трёх» видел
// [A,B,C,D] или мёртвый pid. Поэтому при EADDRINUSE заглушка пишет «busy <port>» и повторяет listen, но не
// дольше ~5 с: порт, занятый насовсем, по-прежнему кончается выходом (код 2) и failed, как раньше.
// Любая другая ошибка listen — сразу выход с кодом 2, без повторов.
const STUB =
  `node -e "const p=Number(process.argv[1]),h=process.argv[2]||'127.0.0.1',max=Number(process.argv[3]||100);let n=0;const s=require('http').createServer((q,r)=>r.end('ok'));s.on('error',e=>{if(e.code!=='EADDRINUSE'||++n>max){console.error('listen failed '+e.code);process.exit(2)}console.log('busy '+p);setTimeout(()=>s.listen(p,h),50)});s.on('listening',()=>console.log('listening '+p));s.listen(p,h)" {port}`;
// «listening» — постоянный обработчик события, а не колбэк listen: строка печатается и после успешного повтора

// запускает заглушку напрямую (без менеджера), args — то, что встанет на место {port}
async function spawnStub(t: { after: (fn: () => void) => void }, args: string) {
  const { spawn } = await import("node:child_process");
  const child = spawn("/bin/sh", ["-c", "exec " + STUB.replaceAll("{port}", args)], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => void child.kill("SIGKILL"));
  const st = { out: "", err: "", code: undefined as number | null | undefined };
  child.stdout.on("data", (c: Buffer) => (st.out += c.toString()));
  child.stderr.on("data", (c: Buffer) => (st.err += c.toString()));
  // 'close', а не 'exit': после 'exit' stdout/stderr могут быть ещё не дочитаны
  const exited = new Promise<number | null>((r) => child.once("close", (code) => r((st.code = code))));
  // ждём сигнал: нужную строку вывода или выход процесса
  const until = async (pred: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!pred() && st.code === undefined && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  };
  return { child, st, exited, until };
}

async function holdPort(t: { after: (fn: () => Promise<void> | void) => void }) {
  const net = await import("node:net");
  const holder = net.createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", () => r()));
  const port = (holder.address() as import("node:net").AddressInfo).port;
  let held = true;
  const release = () => {
    if (!held) return Promise.resolve();
    held = false;
    return new Promise<void>((r) => holder.close(() => r()));
  };
  t.after(release);
  return { port, release };
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number | undefined): Promise<boolean> {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

// порт может ответить раньше, чем вывод stdout дойдёт по трубе до родителя (особенно под нагрузкой)
async function waitLog(read: () => Promise<string[]> | string[], line: string, timeoutMs = 5000): Promise<string[]> {
  const until = Date.now() + timeoutMs;
  let log = await read();
  while (!log.includes(line) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
    log = await read();
  }
  return log;
}

function manager(t: { after: (fn: () => Promise<void> | void) => void }, opts: PreviewManagerOptions = {}) {
  const clock = { t: 1_000_000 };
  // по умолчанию в тестах — свободные эфемерные порты ОС, чтобы параллельные прогоны не сталкивались на 4400
  const m = createPreviewManager({
    now: () => clock.t,
    sweepMs: 0,
    pollMs: 50,
    stopGraceMs: 1000,
    ports: { min: 0, max: 0 },
    ...opts,
  });
  t.after(() => m.stopAll());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-preview-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { m, clock, dir };
}

async function freePortRange(t: { after: (fn: () => Promise<void> | void) => void }, span = 10) {
  for (let i = 0; i < 10; i++) {
    const held = await holdPort(t);
    if (held.port + span <= 65535) return { held, min: held.port, max: held.port + span };
    await held.release();
  }
  throw new Error("не удалось подобрать свободный диапазон портов");
}

test("предпросмотр: заглушка слушает {port} → ready, url с путём; повторный вызов — тот же процесс", async (t) => {
  const { m, dir } = manager(t);
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB, urlPath: "/projects" });
  assert.equal(a.status, "ready", a.log.join("\n") + (a.error ?? ""));
  assert.ok(a.port > 0);
  assert.equal(a.url, `http://127.0.0.1:${a.port}/projects`);
  // ready значит «порт ответил»; ответить мог и чужой процесс, ненадолго занявший порт (заглушка тогда ждёт
  // в повторах) — поэтому в заглушку стучимся только после её собственной строки «listening»
  const ownLog = await waitLog(() => m.get("1/A")?.log ?? [], `listening ${a.port}`);
  assert.ok(ownLog.includes(`listening ${a.port}`), ownLog.join("\n"));
  const res = await fetch(`http://127.0.0.1:${a.port}/`);
  assert.equal(await res.text(), "ok");
  const b = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB, urlPath: "/projects" });
  assert.equal(b.pid, a.pid);
  assert.equal(b.port, a.port);
  assert.equal(m.list().length, 1);
  assert.ok(alive(a.pid));
  assert.ok(PreviewSchema.safeParse({ ...b, key: undefined, pid: undefined }).success);
  const log = await waitLog(() => m.get("1/A")?.log ?? [], `listening ${a.port}`);
  assert.ok(log.includes(`listening ${a.port}`), log.join("\n"));
});

test("предпросмотр: диапазон портов по умолчанию — 4400–4499", async (t) => {
  const { m, dir } = manager(t, { ports: undefined });
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB });
  assert.equal(a.status, "ready", a.log.join("\n") + (a.error ?? ""));
  assert.ok(a.port >= 4400 && a.port <= 4499, `ожидался порт 4400–4499, получили ${a.port}`);
});

test("предпросмотр: одновременные вызовы запускают один сервер", async (t) => {
  const { m, dir } = manager(t);
  const req = { key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB };
  const [a, b] = await Promise.all([m.start(req), m.start(req)]);
  assert.equal(a.pid, b.pid);
  assert.equal(m.list().length, 1);
});

test("предпросмотр: stop гасит всю группу процессов; повторный stop — false", async (t) => {
  const { m, dir } = manager(t);
  // sh запускает сервер фоном — внук должен погаснуть вместе с группой
  const pidFile = path.join(dir, "child.pid");
  const cmd = `${STUB} & echo $! > ${pidFile}; wait`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "ready", a.log.join("\n"));
  const grandchild = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(alive(grandchild));
  assert.equal(await m.stop("1/A"), true);
  assert.ok(await waitDead(a.pid));
  assert.ok(await waitDead(grandchild));
  assert.equal(m.get("1/A"), undefined);
  assert.equal(await m.stop("1/A"), false);
});

async function startWithOrphan(m: ReturnType<typeof createPreviewManager>, dir: string, key: string) {
  // sh запускает сервер фоном и сразу выходит: в группе остаётся живой потомок
  const pidFile = path.join(dir, key.replace("/", "_") + ".pid");
  const cmd = `${STUB} & echo $! > ${pidFile}; exit 0`;
  const a = await m.start({ key, taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.ok(await waitDead(a.pid));
  // команда отмечена вышедшей (alive = false): менеджер снимает alive не позже 500 мс после выхода и тогда же
  // переводит поднятый предпросмотр в failed — ждём этого признака, а не фиксированные 700 мс
  for (let end = Date.now() + 3000; m.get(key)?.status !== "failed" && Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const orphan = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(alive(orphan));
  return { a, orphan };
}

test("предпросмотр: stop гасит потомков, даже когда сама команда уже вышла", async (t) => {
  const { m, dir } = manager(t);
  const { orphan } = await startWithOrphan(m, dir, "1/A");
  assert.equal(await m.stop("1/A"), true);
  assert.ok(await waitDead(orphan));
});

test("предпросмотр: повторный запуск после выхода команды догашивает старую группу", async (t) => {
  const { m, dir } = manager(t);
  const { orphan } = await startWithOrphan(m, dir, "1/A");
  const b = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB });
  assert.ok(await waitDead(orphan));
  assert.equal(b.status, "ready", b.log.join("\n"));
  assert.equal(m.list().length, 1);
});

test("предпросмотр: stopAll гасит осиротевших потомков", async (t) => {
  const { m, dir } = manager(t);
  const { orphan } = await startWithOrphan(m, dir, "1/A");
  await m.stopAll();
  assert.ok(await waitDead(orphan));
});

test("предпросмотр: в окружении PORT и PATH есть, секретов сервиса нет (белый список)", async (t) => {
  const { m, dir } = manager(t);
  process.env.SHEBERHANA_TEST_SECRET = "s3cret";
  process.env.GITHUB_TOKEN_TEST = "gh";
  t.after(() => {
    delete process.env.SHEBERHANA_TEST_SECRET;
    delete process.env.GITHUB_TOKEN_TEST;
  });
  const cmd = `echo "PORT=$PORT SECRET=\${SHEBERHANA_TEST_SECRET:-none} GH=\${GITHUB_TOKEN_TEST:-none} PATH=\${PATH:+set}"; ${STUB}`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "ready", a.log.join("\n"));
  const expected = `PORT=${a.port} SECRET=none GH=none PATH=set`;
  const log = await waitLog(() => m.get("1/A")?.log ?? [], expected);
  assert.ok(log.includes(expected), log.join("\n"));
});

test("предпросмотр: многобайтовый символ на стыке кусков вывода не портится", async (t) => {
  const { m, dir } = manager(t);
  // «ж» = d0 b6: пишем байты двумя write с паузой, чтобы они пришли разными кусками
  const cmd = `node -e "process.stdout.write(Buffer.from([0xd0]));setTimeout(()=>{process.stdout.write(Buffer.from([0xb6,0x0a]));process.exit(1)},100)"`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "failed");
  assert.deepEqual(a.log, ["ж"]);
});

test("предпросмотр: простой — без GET 30 минут гаснет, GET продлевает", async (t) => {
  const { m, clock, dir } = manager(t);
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB });
  const b = await m.start({ key: "1/B", taskId: "SPR-1-X-B", cwd: dir, command: STUB });
  clock.t += 20 * 60_000;
  assert.ok(m.get("1/B"));
  assert.deepEqual(await m.sweep(), []);
  clock.t += 10 * 60_000;
  assert.deepEqual(await m.sweep(), ["1/A"]);
  assert.ok(await waitDead(a.pid));
  assert.ok(alive(b.pid));
  assert.equal(m.get("1/A"), undefined);
  clock.t += 30 * 60_000;
  assert.deepEqual(await m.sweep(), ["1/B"]);
  assert.ok(await waitDead(b.pid));
});

test("предпросмотр: не больше трёх — четвёртый гасит самый старый", async (t) => {
  const { m, clock, dir } = manager(t);
  const started = [];
  for (const k of ["A", "B", "C", "D"]) {
    started.push(await m.start({ key: "1/" + k, taskId: "SPR-1-X-" + k, cwd: dir, command: STUB }));
    clock.t += 1000;
  }
  assert.deepEqual(m.list().map((p) => p.key).sort(), ["1/B", "1/C", "1/D"]);
  assert.ok(await waitDead(started[0]!.pid));
  assert.equal(new Set(started.slice(1).map((p) => p.port)).size, 3);
  for (const p of started.slice(1)) assert.ok(alive(p.pid));
});

test("предпросмотр: не больше трёх — порт A занят чужим процессом после выбора менеджером, A всё равно вытесняется", async (t) => {
  const { m, clock, dir } = manager(t);
  // команда A: сначала «чужой» процесс занимает выбранный менеджером {port} и держит его, пока в рабочей копии
  // нет файла release; только после его «held» стартует заглушка — она гарантированно натыкается на занятый порт
  const hold =
    `node -e "const p=Number(process.argv[1]),fs=require('fs');const s=require('net').createServer().listen(p,'127.0.0.1',()=>{console.log('held '+p);setInterval(()=>{if(fs.existsSync('release'))s.close(()=>process.exit(0))},20)})" {port}`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: `${hold} | (read l; echo "$l"; exec ${STUB})` });
  const log = () => m.get("1/A")?.log ?? [];
  // сигнал, а не пауза: заглушка A хотя бы раз упёрлась в занятый порт и не упала
  assert.ok((await waitLog(log, `busy ${a.port}`)).includes(`busy ${a.port}`), log().join("\n"));
  assert.ok(log().includes(`held ${a.port}`), log().join("\n"));
  assert.notEqual(m.get("1/A")?.status, "failed", m.get("1/A")?.error);
  fs.writeFileSync(path.join(dir, "release"), "");
  assert.ok((await waitLog(log, `listening ${a.port}`)).includes(`listening ${a.port}`), log().join("\n"));
  assert.equal(await (await fetch(`http://127.0.0.1:${a.port}/`)).text(), "ok");
  clock.t += 1000;
  const rest = [];
  for (const k of ["B", "C", "D"]) {
    rest.push(await m.start({ key: "1/" + k, taskId: "SPR-1-X-" + k, cwd: dir, command: STUB }));
    clock.t += 1000;
  }
  // со старой заглушкой A падала на EADDRINUSE, выпадала из предела и оставалась в списке: [A,B,C,D]
  assert.deepEqual(m.list().map((p) => p.key).sort(), ["1/B", "1/C", "1/D"]);
  assert.ok(await waitDead(a.pid));
  for (const p of rest) assert.ok(alive(p.pid));
});

test("заглушка: порт, занятый другим процессом после выбора, не валит её — дождётся и займёт", async (t) => {
  const { port, release } = await holdPort(t);
  const { child, st, until } = await spawnStub(t, String(port));
  // ждём не паузу, а сигнал: две неудачные попытки listen («busy» дважды) — значит, первая ошибка не уронила
  // заглушку и повтор действительно идёт. Старая заглушка «busy» не писала и выходила на первой ошибке.
  const busy = () => st.out.split("\n").filter((l) => l === `busy ${port}`).length;
  await until(() => busy() >= 2);
  assert.equal(st.code, undefined, `заглушка вышла на занятом порту: ${st.err}`);
  assert.ok(busy() >= 2, st.out);
  assert.ok(alive(child.pid));
  await release();
  await until(() => st.out.includes(`listening ${port}`));
  assert.ok(st.out.includes(`listening ${port}`), st.out);
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await res.text(), "ok");
});

test("заглушка: порт занят насовсем — повторы ограничены, выход с кодом 2 (менеджер увидит failed)", async (t) => {
  const { port } = await holdPort(t);
  const { st, exited } = await spawnStub(t, `${port} 127.0.0.1 3`);
  assert.equal(await exited, 2);
  assert.equal(st.out.split("\n").filter((l) => l === `busy ${port}`).length, 3, st.out);
  assert.match(st.err, /listen failed EADDRINUSE/);
});

test("заглушка: ошибка listen кроме EADDRINUSE — сразу выход с кодом 2, без повторов", async (t) => {
  // 192.0.2.1 (TEST-NET-1) не назначен локальным интерфейсам → EADDRNOTAVAIL
  const { st, exited } = await spawnStub(t, "0 192.0.2.1");
  assert.equal(await exited, 2);
  assert.match(st.err, /listen failed EADDRNOTAVAIL/);
  assert.doesNotMatch(st.out, /busy/);
});

test("предпросмотр: упавшая команда → failed с хвостом вывода (последние 100 строк)", async (t) => {
  const { m, dir } = manager(t);
  const cmd = `node -e "for(let i=1;i<=150;i++)console.log('line '+i);console.error('boom: сборка упала');process.exit(3)"`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "failed");
  assert.match(a.error ?? "", /код.* 3/);
  assert.equal(a.log.length, 100);
  assert.ok(a.log.includes("boom: сборка упала"));
  assert.ok(!a.log.includes("line 1"));
  // упавший виден в GET; повторный запуск — заново
  assert.equal(m.get("1/A")!.status, "failed");
  const b = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB });
  assert.equal(b.status, "ready");
});

test("предпросмотр: порт не ответил за отведённое время → failed, процесс погашен", async (t) => {
  const { m, dir } = manager(t, { readyTimeoutMs: 300 });
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: `node -e "setInterval(()=>{},1000)"` });
  assert.equal(a.status, "failed");
  assert.match(a.error ?? "", /не ответил/);
  assert.ok(await waitDead(a.pid));
});

test("предпросмотр: занятый порт пропускается", async (t) => {
  const { held, min, max } = await freePortRange(t, 10);
  const { m, dir } = manager(t, { ports: { min, max } });
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: STUB });
  assert.equal(a.status, "ready", a.log.join("\n") + (a.error ?? ""));
  assert.notEqual(a.port, held.port);
  assert.ok(a.port > min && a.port <= max, `порт вне диапазона: ${a.port}`);
});

test("предпросмотр: гонка — порт занят посторонним процессом между выбором и запуском → поднимается на другом порту", async (t) => {
  const net = await import("node:net");
  const { held, min, max } = await freePortRange(t, 10);
  await held.release();
  const { m, dir } = manager(t, { ports: { min, max } });
  const wantFile = path.join(dir, "want.port");
  const heldFile = path.join(dir, "held.flag");
  // на первой попытке dev-сервер сообщает выбранный порт, ждёт, пока посторонний сервер в процессе теста
  // займёт этот порт, и пытается слушать его (без собственных повторов) → EADDRINUSE;
  // на второй попытке слушает новый порт и отвечает "own:<port>"
  const cmd =
    `node -e "const fs=require('fs'),http=require('http'),p=Number(process.argv[1]);` +
    `if(!fs.existsSync('want.port')){fs.writeFileSync('want.port',String(p));` +
    `const t=setInterval(()=>{if(fs.existsSync('held.flag')){clearInterval(t);` +
    `http.createServer((q,r)=>r.end('own:'+p)).listen(p,'127.0.0.1',()=>console.log('listening '+p))}},10)}` +
    `else{http.createServer((q,r)=>r.end('own:'+p)).listen(p,'127.0.0.1',()=>console.log('listening '+p))}" {port}`;

  const startPromise = m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  // ждём сигнал want.port (без фиксированной паузы)
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(wantFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.ok(fs.existsSync(wantFile), "dev-сервер не сообщил выбранный порт");
  const stolenPort = Number(fs.readFileSync(wantFile, "utf8").trim());
  const foreign = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.end("foreign");
  });
  await new Promise<void>((r) => foreign.listen(stolenPort, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => foreign.close(() => r())));
  fs.writeFileSync(heldFile, "1");

  const a = await startPromise;
  assert.equal(a.status, "ready", a.log.join("\n") + (a.error ?? ""));
  assert.notEqual(a.port, stolenPort, "должен был перейти на другой порт");
  assert.ok(a.port >= min && a.port <= max, `порт вне диапазона: ${a.port}`);
  assert.ok(
    a.log.some((l) => l.includes(String(stolenPort)) && /EADDRINUSE|занят/i.test(l)),
    a.log.join("\n"),
  );
  const res = await fetch(`http://127.0.0.1:${a.port}/`);
  assert.equal(await res.text(), `own:${a.port}`);
  assert.equal(m.get("1/A")?.status, "ready");
});

test("предпросмотр: порт открыл чужой процесс, а наш жив и не слушает → не ready, переход на другой порт", async (t) => {
  const net = await import("node:net");
  const { held, min, max } = await freePortRange(t, 10);
  await held.release();
  const { m, dir } = manager(t, { ports: { min, max } });
  const wantFile = path.join(dir, "want.port");
  // первая попытка сообщает порт и живёт, не слушая его (как зависший dev-сервер); вторая слушает свой порт
  const cmd =
    `node -e "const fs=require('fs'),http=require('http'),p=Number(process.argv[1]);` +
    `if(!fs.existsSync('want.port')){fs.writeFileSync('want.port',String(p));setInterval(()=>{},1000)}` +
    `else{http.createServer((q,r)=>r.end('own:'+p)).listen(p,'127.0.0.1',()=>console.log('listening '+p))}" {port}`;
  const startPromise = m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(wantFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.ok(fs.existsSync(wantFile), "dev-сервер не сообщил выбранный порт");
  const firstPid = m.get("1/A")?.pid;
  assert.ok(firstPid, "нет pid первой попытки");
  const stolenPort = Number(fs.readFileSync(wantFile, "utf8").trim());
  const foreign = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.end("foreign");
  });
  await new Promise<void>((r) => foreign.listen(stolenPort, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => foreign.close(() => r())));

  const a = await startPromise;
  assert.equal(a.status, "ready", a.log.join("\n") + (a.error ?? ""));
  assert.notEqual(a.port, stolenPort);
  assert.notEqual(a.pid, firstPid);
  assert.ok(a.log.some((l) => l.includes(`порт ${stolenPort} занят`)), a.log.join("\n"));
  // первая попытка погашена, а не брошена
  assert.ok(await waitDead(firstPid));
  const res = await fetch(`http://127.0.0.1:${a.port}/`);
  assert.equal(await res.text(), `own:${a.port}`);
});

test("предпросмотр: повтор при выходе dev-сервера с EADDRINUSE до ответа порта → поднимается на следующем свободном", async (t) => {
  const { held, min, max } = await freePortRange(t, 10);
  await held.release();
  // большой pollMs гарантирует, что ветка повтора сработает именно по выходу с EADDRINUSE в логе
  const { m, dir } = manager(t, { ports: { min, max }, pollMs: 500 });
  const attemptsFile = path.join(dir, "attempts.txt");
  const cmd =
    `node -e "const fs=require('fs'),http=require('http'),p=Number(process.argv[1]);` +
    `const n=fs.existsSync('attempts.txt')?fs.readFileSync('attempts.txt','utf8').trim().split('\\n').length:0;` +
    `fs.appendFileSync('attempts.txt',p+'\\n');` +
    `if(n===0){console.error('Error: listen EADDRINUSE: address already in use 127.0.0.1:'+p);process.exit(1)}` +
    `http.createServer((q,r)=>r.end('ok:'+p)).listen(p,'127.0.0.1',()=>console.log('listening '+p))" {port}`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "ready", a.log.join("\n") + (a.error ?? ""));
  const tried = fs.readFileSync(attemptsFile, "utf8").trim().split("\n").map(Number);
  assert.equal(tried.length, 2, `ожидались 2 попытки, было: ${tried}`);
  assert.notEqual(tried[0], tried[1]);
  assert.equal(a.port, tried[1]);
  assert.ok(a.log.some((l) => l.includes(`порт ${tried[0]} занят (EADDRINUSE)`)), a.log.join("\n"));
  const res = await fetch(`http://127.0.0.1:${a.port}/`);
  assert.equal(await res.text(), `ok:${a.port}`);
});

test("предпросмотр: ошибка запуска кроме EADDRINUSE не повторяется → сразу failed", async (t) => {
  const { m, dir } = manager(t, { portRetries: 3 });
  const attemptsFile = path.join(dir, "attempts.txt");
  const cmd =
    `node -e "const fs=require('fs'),p=process.argv[1];` +
    `fs.appendFileSync('attempts.txt',p+'\\n');` +
    `console.error('listen failed EADDRNOTAVAIL');process.exit(2)" {port}`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "failed");
  assert.match(a.error ?? "", /код.* 2/);
  const tried = fs.readFileSync(attemptsFile, "utf8").trim().split("\n");
  assert.equal(tried.length, 1, `не должно быть повторов при EADDRNOTAVAIL: ${tried}`);
});

test("предпросмотр: исчерпание повторов EADDRINUSE → failed с числом попыток", async (t) => {
  const { held, min, max } = await freePortRange(t, 10);
  await held.release();
  const { m, dir } = manager(t, { ports: { min, max }, portRetries: 2 });
  const attemptsFile = path.join(dir, "attempts.txt");
  const cmd =
    `node -e "const fs=require('fs'),p=process.argv[1];` +
    `fs.appendFileSync('attempts.txt',p+'\\n');` +
    `console.error('Error: listen EADDRINUSE: address already in use 127.0.0.1:'+p);process.exit(1)" {port}`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "failed");
  assert.match(a.error ?? "", /EADDRINUSE/);
  assert.match(a.error ?? "", /3/);
  const tried = fs.readFileSync(attemptsFile, "utf8").trim().split("\n").map(Number);
  assert.equal(tried.length, 3, `ожидались 3 попытки (1 + 2 повтора), было: ${tried}`);
  assert.equal(new Set(tried).size, 3, `порты должны быть разными: ${tried}`);
});

test("предпросмотр: EADDRINUSE при одном порте в диапазоне → failed «нет свободного порта»", async (t) => {
  const { held, min } = await freePortRange(t, 1);
  await held.release();
  const { m, dir } = manager(t, { ports: { min, max: min }, portRetries: 2 });
  const cmd = `node -e "console.error('Error: listen EADDRINUSE');process.exit(1)" {port}`;
  const a = await m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  assert.equal(a.status, "failed");
  assert.match(a.error ?? "", /нет свободного порта/);
});

test("предпросмотр: stop во время старта отменяет запуск без утечки процесса", async (t) => {
  const { m, dir } = manager(t);
  const startedFile = path.join(dir, "started.pid");
  const cmd = `node -e "require('fs').writeFileSync('started.pid',String(process.pid));setInterval(()=>{},1000)"`;
  const startPromise = m.start({ key: "1/A", taskId: "SPR-1-X-A", cwd: dir, command: cmd });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(startedFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.ok(fs.existsSync(startedFile));
  const childPid = Number(fs.readFileSync(startedFile, "utf8").trim());
  assert.equal(await m.stop("1/A"), true);
  await startPromise;
  assert.equal(m.list().length, 0);
  assert.ok(await waitDead(childPid));
});

// --- API

async function api(t: { after: (fn: () => Promise<void> | void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-apipreview-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-11-30 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const previews = createPreviewManager({ sweepMs: 0, pollMs: 50, stopGraceMs: 1000, ports: { min: 0, max: 0 } });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  const off = registerPreview(app, { db, bus, previews });
  t.after(async () => {
    off();
    await previews.stopAll();
    await app.close();
  });
  const base = `/api/projects/${p.id}`;
  const created = await app.inject({ method: "POST", url: base + "/tasks", payload: { id: "SPR-1-X-A", title: "Задача", scope: ["a.txt"] } });
  assert.equal(created.statusCode, 201, created.body);
  return { app, db, bus, board, repo, pid: p.id, base, previews, url: base + "/tasks/SPR-1-X-A/preview" };
}

test("API предпросмотра: без настройки — 400, без копии и ветки — 409, неизвестная задача — 404", async (t) => {
  const s = await api(t);
  let res = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(res.statusCode, 400, res.body);
  updateProject(s.db, s.pid, { preview: { command: STUB } });
  res = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(res.statusCode, 409, res.body);
  res = await s.app.inject({ method: "POST", url: s.base + "/tasks/SPR-1-X-NONE/preview" });
  assert.equal(res.statusCode, 404, res.body);
  res = await s.app.inject({ method: "GET", url: s.url });
  assert.equal(res.statusCode, 404, res.body);
  res = await s.app.inject({ method: "DELETE", url: s.url });
  assert.deepEqual(res.json(), { stopped: false });
});

test("API предпросмотра: по ветке создаётся копия, сервер в ней; GET — хвост; DELETE гасит", async (t) => {
  const s = await api(t);
  await gitOk(s.repo, ["branch", "task/SPR-1-X-A"]);
  // команда пишет файл в свою рабочую папку — так видно, что запущена в копии задачи
  updateProject(s.db, s.pid, { preview: { command: `pwd > where.txt; ${STUB}`, url_path: "/board" } });
  let res = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(res.statusCode, 200, res.body);
  const body = PreviewSchema.parse(res.json());
  assert.equal(body.status, "ready", body.log.join("\n"));
  assert.equal(body.url, `http://127.0.0.1:${body.port}/board`);
  const wt = path.join(path.dirname(s.repo), "proj-wt", "SPR-1-X-A");
  assert.equal(fs.realpathSync(fs.readFileSync(path.join(wt, "where.txt"), "utf8").trim()), fs.realpathSync(wt));
  const pid = s.previews.list()[0]!.pid;

  res = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(res.json().port, body.port);
  assert.equal(s.previews.list().length, 1);
  assert.equal(s.previews.list()[0]!.pid, pid);

  const log = await waitLog(async () => {
    const r = await s.app.inject({ method: "GET", url: s.url });
    assert.equal(r.statusCode, 200, r.body);
    return PreviewSchema.parse(r.json()).log;
  }, `listening ${body.port}`);
  assert.ok(log.includes(`listening ${body.port}`), log.join("\n"));

  res = await s.app.inject({ method: "DELETE", url: s.url });
  assert.deepEqual(res.json(), { stopped: true });
  assert.ok(await waitDead(pid));
  res = await s.app.inject({ method: "GET", url: s.url });
  assert.equal(res.statusCode, 404);
});

test("API предпросмотра: лог, записанный после открытия порта, появляется в GET при опросе", async (t) => {
  const s = await api(t);
  await gitOk(s.repo, ["branch", "task/SPR-1-X-A"]);
  // сервер отвечает на порт сразу, а строку в stdout пишет с задержкой — воспроизводит гонку под нагрузкой
  const delayed =
    `node -e "const p=Number(process.argv[1]);require('http').createServer((q,s)=>s.end('ok')).listen(p,'127.0.0.1',()=>setTimeout(()=>console.log('listening '+p),200))" {port}`;
  updateProject(s.db, s.pid, { preview: { command: delayed } });
  const post = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(post.statusCode, 200, post.body);
  const body = PreviewSchema.parse(post.json());
  assert.equal(body.status, "ready", body.log.join("\n"));

  const log = await waitLog(async () => {
    const r = await s.app.inject({ method: "GET", url: s.url });
    assert.equal(r.statusCode, 200, r.body);
    return PreviewSchema.parse(r.json()).log;
  }, `listening ${body.port}`);
  assert.ok(log.includes(`listening ${body.port}`), log.join("\n"));
});

test("API предпросмотра: архивация задачи гасит предпросмотр", async (t) => {
  const s = await api(t);
  await gitOk(s.repo, ["branch", "task/SPR-1-X-A"]);
  updateProject(s.db, s.pid, { preview: { command: STUB } });
  const res = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(res.json().status, "ready", res.body);
  const pid = s.previews.list()[0]!.pid;
  s.board.archive(s.pid, "SPR-1-X-A", "дубль", "lead");
  assert.ok(await waitDead(pid));
  assert.equal(s.previews.list().length, 0);
  // задача в архиве — запуск отказывает
  const again = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(again.statusCode, 409, again.body);
  assert.equal(s.previews.list().length, 0);
});

test("API предпросмотра: слияние задачи гасит предпросмотр", async (t) => {
  const s = await api(t);
  await gitOk(s.repo, ["branch", "task/SPR-1-X-A"]);
  updateProject(s.db, s.pid, { preview: { command: STUB } });
  const res = await s.app.inject({ method: "POST", url: s.url });
  assert.equal(res.json().status, "ready", res.body);
  const pid = s.previews.list()[0]!.pid;
  // изменение без слияния не гасит
  const task = getTask(s.db, s.pid, "SPR-1-X-A")!;
  s.bus.emit({ type: "task.changed", project_id: s.pid, task });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(alive(pid));
  s.bus.emit({ type: "task.changed", project_id: s.pid, task: { ...task, merged: "abc1234" } });
  assert.ok(await waitDead(pid));
  assert.equal(s.previews.list().length, 0);
});

test("API предпросмотра: два одновременных POST по ветке — одна копия, один сервер", async (t) => {
  const s = await api(t);
  await gitOk(s.repo, ["branch", "task/SPR-1-X-A"]);
  updateProject(s.db, s.pid, { preview: { command: STUB } });
  const [a, b] = await Promise.all([
    s.app.inject({ method: "POST", url: s.url }),
    s.app.inject({ method: "POST", url: s.url }),
  ]);
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(b.statusCode, 200, b.body);
  assert.equal(a.json().port, b.json().port);
  assert.equal(s.previews.list().length, 1);
});

test("API предпросмотра: register() гасит предпросмотры при закрытии сервиса (onClose)", async (t) => {
  const s = await api(t);
  await gitOk(s.repo, ["branch", "task/SPR-1-X-A"]);
  updateProject(s.db, s.pid, { preview: { command: `echo $$ > ${path.join(s.repo, "..", "pg.pid")}; exec ${STUB}` } });
  const app = Fastify();
  registerErrorHandler(app);
  register(app, { db: s.db, bus: s.bus } as unknown as ApiContext);
  let closed = false;
  t.after(async () => {
    if (!closed) await app.close();
  });
  const res = await app.inject({ method: "POST", url: s.url });
  assert.equal(res.json().status, "ready", res.body);
  const pid = Number(fs.readFileSync(path.join(s.repo, "..", "pg.pid"), "utf8").trim());
  assert.ok(alive(pid));
  await app.close();
  closed = true;
  assert.ok(await waitDead(pid));
});
