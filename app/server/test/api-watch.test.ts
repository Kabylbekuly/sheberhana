import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApiErrorSchema,
  AttentionListSchema,
  CreateProjectSchema,
  CreateTaskSchema,
  WatchSettingsSchema,
} from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { listAudit } from "../src/db/audit.ts";
import { insertProject } from "../src/db/projects.ts";
import { runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { buildApp } from "../src/api/app.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import { setRunStep } from "../src/runner/session.ts";
import { SESSION_COOKIE } from "../src/token.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";

const TOKEN = "t".repeat(64);
const USER_HOST = "mac.tail1234.ts.net";
const AUTH = { authorization: `Bearer ${TOKEN}` };

function cookieSecret(header: string | string[] | undefined): string {
  const list = Array.isArray(header) ? header : header ? [header] : [];
  for (const h of list) {
    const m = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(h);
    if (m) return m[1]!;
  }
  throw new Error("нет куки сессии телефона");
}

test("GET/PUT /api/watch/settings: токен, умолчание 15, сохранение 30, аудит и 400 bad_request", async (t) => {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test" });
  t.after(() => app.close());

  // без токена — 401
  const unauth = await app.inject({ method: "GET", url: "/api/watch/settings" });
  assert.equal(unauth.statusCode, 401);
  assert.equal(ApiErrorSchema.parse(unauth.json()).error, "unauthorized");

  // по умолчанию 15
  const def = await app.inject({ method: "GET", url: "/api/watch/settings", headers: AUTH });
  assert.equal(def.statusCode, 200);
  assert.deepEqual(WatchSettingsSchema.parse(def.json()), { run_silent_minutes: 15 });

  // PUT 30 → GET 30 + запись аудита с target: "watch:settings"
  const put = await app.inject({
    method: "PUT",
    url: "/api/watch/settings",
    headers: AUTH,
    payload: { run_silent_minutes: 30 },
  });
  assert.equal(put.statusCode, 200);
  assert.deepEqual(WatchSettingsSchema.parse(put.json()), { run_silent_minutes: 30 });

  const after = await app.inject({ method: "GET", url: "/api/watch/settings", headers: AUTH });
  assert.equal(after.statusCode, 200);
  assert.deepEqual(WatchSettingsSchema.parse(after.json()), { run_silent_minutes: 30 });

  const audit = listAudit(db, { limit: 10 }).items.find((e) => e.target === "watch:settings");
  assert.ok(audit, "должна быть запись в аудите с target = watch:settings");
  assert.equal(audit.details.run_silent_minutes, 30);

  // неверные значения → 400 с error: "bad_request", настройка не меняется
  for (const payload of [
    { run_silent_minutes: 0 },
    { run_silent_minutes: 1441 },
    { run_silent_minutes: "15" },
    { run_silent_minutes: 12.5 },
    {},
  ]) {
    const res = await app.inject({ method: "PUT", url: "/api/watch/settings", headers: AUTH, payload });
    assert.equal(res.statusCode, 400, `payload=${JSON.stringify(payload)}`);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "bad_request");
  }

  const unchanged = await app.inject({ method: "GET", url: "/api/watch/settings", headers: AUTH });
  assert.deepEqual(WatchSettingsSchema.parse(unchanged.json()), { run_silent_minutes: 30 });
});

test("доступ с телефона к /api/watch/settings: GET открыт намеренно (200), PUT закрыт (403)", async (t) => {
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    phone: { tailscaleName: async () => "mac.tail1.ts.net" },
  });
  t.after(() => app.close());

  const pair = await app.inject({ method: "POST", url: "/api/pair", headers: AUTH });
  assert.equal(pair.statusCode, 200);
  const { code } = pair.json() as { code: string };
  const open = await app.inject({
    method: "GET",
    url: `/pair/${code}`,
    headers: { host: "mac.tail1.ts.net" },
  });
  assert.equal(open.statusCode, 302);
  const secret = cookieSecret(open.headers["set-cookie"]);
  const phoneHeaders = {
    host: "mac.tail1.ts.net",
    origin: "https://mac.tail1.ts.net",
    cookie: `${SESSION_COOKIE}=${secret}`,
  };

  const getRes = await app.inject({ method: "GET", url: "/api/watch/settings", headers: phoneHeaders });
  assert.equal(getRes.statusCode, 200);
  assert.deepEqual(WatchSettingsSchema.parse(getRes.json()), { run_silent_minutes: 15 });

  const putRes = await app.inject({
    method: "PUT",
    url: "/api/watch/settings",
    headers: phoneHeaders,
    payload: { run_silent_minutes: 20 },
  });
  assert.equal(putRes.statusCode, 403);
  assert.equal(ApiErrorSchema.parse(putRes.json()).error, "forbidden");
});

function createSilentEngine(onReady: () => void): EngineAdapter {
  return {
    name: "claude",
    async probe() {
      return { installed: true };
    },
    async *run(job): AsyncIterable<EngineEvent> {
      yield { type: "step", tool: "Bash", text: "npm test" };
      onReady();
      await new Promise<void>((resolve) => {
        if (job.signal.aborted) resolve();
        else job.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  };
}

test("GET /api/dashboard/attention: показывает пункт run_silent и реагирует на порог из PUT /api/watch/settings", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-watch-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  let readyResolve!: () => void;
  const ready = new Promise<void>((r) => {
    readyResolve = r;
  });
  const engine = createSilentEngine(() => readyResolve());
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", engines: { claude: engine }, pollMs: 50 });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const pid = insertProject(
    db,
    CreateProjectSchema.parse({ name: "watch-proj", path: repo, check: "true" }),
    "2026-12-01 09:00",
  ).id;

  const board = createBoard({ db, bus: new EventBus() });
  board.create(
    pid,
    CreateTaskSchema.parse({
      id: "SPR-1-A-HANG",
      title: "Зависшая задача",
      scope: ["a.txt"],
      engine: "claude",
      model: "claude-opus-5-5",
    }),
  );

  const startRes = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/runners`,
    headers: AUTH,
    payload: { count: 1, engine: "claude" },
  });
  assert.equal(startRes.statusCode, 201);
  const { started } = startRes.json() as { started: string[] };
  assert.equal(started.length, 1);
  const runnerName = started[0]!;

  await ready;
  const liveRun = runningRuns(db, pid)[0];
  assert.ok(liveRun, "должен быть идущий запуск в базе");

  // Сдвигаем время последнего шага на 20 минут назад
  const stepAt = nowSecond(new Date(Date.now() - 20 * 60_000));
  setRunStep(db, liveRun.id, pid, "SPR-1-A-HANG", { kind: "run", text: "запускает npm test", at: stepAt });

  // При пороге по умолчанию (15 мин) пункт run_silent виден в GET /api/dashboard/attention
  const att1 = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(att1.statusCode, 200);
  const list1 = AttentionListSchema.parse(att1.json());
  const item = list1.items.find((i) => i.kind === "run_silent");
  assert.ok(item, "должен быть пункт run_silent");
  assert.equal(item.project_id, pid);
  assert.equal(item.task_id, "SPR-1-A-HANG");
  assert.equal(item.title, "Зависшая задача");
  assert.equal(item.who, runnerName);
  assert.equal(item.engine, "claude");
  assert.equal(item.model, "claude-opus-5-5");
  assert.equal(item.run_id, liveRun.id);
  assert.equal(item.last_output, stepAt);
  assert.equal(item.last_step, "запускает npm test");
  assert.ok((item.silent_minutes ?? 0) >= 20);
  assert.match(item.text, /^нет вывода \d+ мин · claude \/ claude-opus-5-5 · последний шаг: запускает npm test$/);

  // Человек со входом (участник чужого проекта и даже участник этого) пункт run_silent не получает:
  // /api/dashboard* только владельцу (403), в /api/me/waiting нет «ждёт меня» главной.
  const other = insertProject(
    db,
    CreateProjectSchema.parse({ name: "other-proj", path: path.join(root, "other"), check: "true" }),
    "2026-12-01 09:00",
  ).id;
  const T0 = "2026-12-01 09:00:00";
  const stranger = createUser(db, { name: "Чужой", time: T0 }).id;
  const member = createUser(db, { name: "Свой", time: T0 }).id;
  ensureProjectMember(db, { project_id: other, user_id: stranger, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pid, user_id: member, role: "member", time: T0, added_by: 1 });
  for (const uid of [stranger, member]) {
    const login = await app.inject({
      url: `/login/${issueLoginCode(db, uid, Date.now()).code}`,
      headers: { host: USER_HOST, "user-agent": "Firefox" },
    });
    assert.equal(login.statusCode, 302, login.body);
    const secret = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(login.headers["set-cookie"]))![1]!;
    const headers = { host: USER_HOST, origin: `https://${USER_HOST}`, cookie: `${USER_COOKIE}=${secret}` };

    for (const url of ["/api/dashboard/attention", "/api/dashboard"]) {
      const denied = await app.inject({ method: "GET", url, headers });
      assert.equal(denied.statusCode, 403, `${url} для user:${uid}: ${denied.body}`);
      assert.equal(ApiErrorSchema.parse(denied.json()).error, "forbidden");
      assert.ok(!denied.body.includes("Зависшая задача"), denied.body);
    }
    const mine = await app.inject({ method: "GET", url: "/api/me/waiting", headers });
    assert.equal(mine.statusCode, 200, mine.body);
    const w = mine.json() as { attention?: unknown };
    assert.equal(w.attention, undefined);
    assert.ok(!mine.body.includes("run_silent"), mine.body);
    assert.ok(!mine.body.includes("Зависшая задача"), mine.body);
  }

  // Повышаем порог до 30 мин — пункт пропадает
  const put30 = await app.inject({
    method: "PUT",
    url: "/api/watch/settings",
    headers: AUTH,
    payload: { run_silent_minutes: 30 },
  });
  assert.equal(put30.statusCode, 200);

  const att2 = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(att2.statusCode, 200);
  const list2 = AttentionListSchema.parse(att2.json());
  assert.equal(list2.items.find((i) => i.kind === "run_silent"), undefined);
});
