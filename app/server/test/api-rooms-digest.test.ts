import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { linkRoomTelegram } from "../src/db/rooms-telegram.ts";
import { createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { DEFAULT_DIGEST_SETTINGS } from "../src/rooms/digest-settings.ts";

// API сводок чата (SPR-47-SERVER-ROOM_DIGEST): расписание только владельцу, проверка cron, preview — текст без отправки.

const TOKEN = "t";
const NOW = "2026-12-01 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-01 09:00").id;
  const u = createUser(db, { name: "Аня", time: NOW });
  ensureProjectMember(db, { project_id: pid, user_id: u.id, role: "owner", time: NOW, added_by: 1 });
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  linkRoomTelegram(db, { room_id: room.id, chat_id: -100777, title: "demo", is_forum: true, time: NOW });
  // preview считает от настоящего «сейчас»: тема — час назад
  createTopic(db, { room_id: room.id, kind: "case", title: "Падает вход", author: "owner", time: nowSecond(new Date(Date.now() - 3_600_000)) });
  const req = async (method: "GET" | "PUT" | "POST", url: string, body?: unknown, actor?: string) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  return { app, db, pid, user: u.id, req, base: `/api/projects/${pid}/room/digest` };
}

test("API сводок: расписание по умолчанию, правка с проверкой cron, выключение пустой строкой", async () => {
  const s = setup();
  try {
    const got = await s.req("GET", s.base);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.settings, DEFAULT_DIGEST_SETTINGS);
    assert.deepEqual(got.body.runs, []);

    const bad = await s.req("PUT", s.base, { owner_cron: "каждое утро" });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));

    const put = await s.req("PUT", s.base, { group_cron: "" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(put.body.settings, { owner_cron: DEFAULT_DIGEST_SETTINGS.owner_cron, group_cron: "" });
    const put2 = await s.req("PUT", s.base, { owner_cron: "15 8 * * 1,3,5" });
    assert.deepEqual(put2.body.settings, { owner_cron: "15 8 * * 1,3,5", group_cron: "" });

    assert.equal((await s.req("GET", `/api/projects/999/room/digest`)).status, 404);
    // человек со входом (даже владелец проекта) — нет
    assert.ok([403, 404].includes((await s.req("GET", s.base, undefined, `user:${s.user}`)).status));
    assert.ok([403, 404].includes((await s.req("PUT", s.base, { group_cron: "" }, `user:${s.user}`)).status));
  } finally {
    await s.app.close();
  }
});

test("preview возвращает текст и ничего не отправляет и не отмечает", async () => {
  const s = setup();
  try {
    const owner = await s.req("POST", `${s.base}/preview`, { kind: "owner" });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.equal(owner.body.kind, "owner");
    assert.match(String(owner.body.text), /^\*\*Утро · demo\*\*/);
    assert.match(String(owner.body.text), /BUG-1 · Падает вход/);
    assert.match(String(owner.body.text), /Расход чата за сутки: \$0\.00/);

    const group = await s.req("POST", `${s.base}/preview`, { kind: "group" });
    assert.equal(group.status, 200);
    assert.match(String(group.body.text), /^\*\*Неделя в чате · demo\*\*/);
    assert.ok(!String(group.body.text).includes("$"));

    assert.equal((await s.req("POST", `${s.base}/preview`, { kind: "month" })).status, 400);
    assert.ok([403, 404].includes((await s.req("POST", `${s.base}/preview`, { kind: "owner" }, `user:${s.user}`)).status));

    // ничего не отправлено: ни отметок, ни уведомлений
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM room_digest_runs").get() as { n: number }).n, 0);
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n, 0);
  } finally {
    await s.app.close();
  }
});
