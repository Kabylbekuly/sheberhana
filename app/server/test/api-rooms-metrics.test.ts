import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, RoomMetricsSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { PHONE_ACTOR } from "../src/api/pair.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMessage, createTopic, ensureProjectRoom, moveTopic } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember, patchUser } from "../src/db/users.ts";

// Метрики чата через API (SPR-47-SERVER-ROOM_METRICS): владелец видит цену, участник — без цены, чужому — 404; CSV.

const TOKEN = "t";
const NOW = "2026-12-01 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (a === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
    else if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-01 09:00").id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other", check: "true", review: false }), "2026-12-01 09:00").id;
  const user = (name: string, role: "owner" | "member" | "viewer" | null, project = pid) => {
    const u = createUser(db, { name, time: NOW });
    if (role) ensureProjectMember(db, { project_id: project, user_id: u.id, role, time: NOW, added_by: 1 });
    return u.id;
  };
  const member = user("Аня", "member");
  const viewer = user("Вера", "viewer");
  const projOwner = user("Пётр", "owner");
  const stranger = user("Чужой", "member", other);
  const off = user("Отключённый", "member");
  patchUser(db, off, { disabled: true });

  const room = ensureProjectRoom(db, pid, "demo", NOW);
  const c = createTopic(db, { room_id: room.id, kind: "case", title: 'Ошибка, "кавычки"\nи перевод строки', author: "owner", time: NOW });
  moveTopic(db, c.id, "triage", "owner", "2026-12-01 10:30:00");
  const r = db.prepare("INSERT INTO runs (project_id, agent, role, engine, started, status) VALUES (?, 'a', 'worker', 'claude', ?, 'ok')").run(pid, "2026-12-01 10:40:00");
  db.prepare("INSERT INTO usage (run_id, status, cost_usd, model) VALUES (?, 'ok', 0.5, 'm')").run(Number(r.lastInsertRowid));
  addMessage(db, "owner", { room_id: room.id, topic_id: c.id, text: "смотрю", run_id: Number(r.lastInsertRowid), time: "2026-12-01 10:40:00" });

  const get = async (url: string, actor?: string) => {
    const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) } });
    return { status: res.statusCode, body: res.body, headers: res.headers };
  };
  const url = (q = "?from=2026-12-01&to=2026-12-01", p = pid) => `/api/projects/${p}/room/metrics${q}`;
  return { app, pid, other, member, viewer, projOwner, stranger, off, get, url };
}

test("API метрик: владелец с ценой, участник и наблюдатель без цены, чужой и отключённый — 404", async () => {
  const s = setup();
  try {
    const owner = await s.get(s.url());
    assert.equal(owner.status, 200, owner.body);
    const m = RoomMetricsSchema.parse(JSON.parse(owner.body));
    assert.equal(m.cases.opened, 1);
    assert.equal(m.cases.to_triage.median_s, 1800);
    assert.equal(m.cost?.total, 0.5);
    assert.deepEqual(m.headline.cost, { was: 0, now: 0.5 });
    // время рабочее, часы комнаты — по умолчанию напоминаний
    assert.equal(m.period.working_hours, true);
    assert.deepEqual(m.period.work_hours, { start: 9, end: 19, days: "12345" });

    for (const who of [s.member, s.viewer]) {
      const res = await s.get(s.url(), `user:${who}`);
      assert.equal(res.status, 200, res.body);
      const pm = RoomMetricsSchema.parse(JSON.parse(res.body));
      assert.equal(pm.cases.opened, 1);
      assert.equal(pm.cost, null);
      assert.equal(pm.headline.cost, null);
      assert.ok(pm.people.every((p) => p.cost === null));
    }
    // владелец проекта и телефон владельца видят цену
    assert.equal(RoomMetricsSchema.parse(JSON.parse((await s.get(s.url(), `user:${s.projOwner}`)).body)).cost?.total, 0.5);
    assert.equal(RoomMetricsSchema.parse(JSON.parse((await s.get(s.url(), "phone")).body)).cost?.total, 0.5);

    assert.equal((await s.get(s.url(), `user:${s.stranger}`)).status, 404);
    assert.equal((await s.get(s.url(), `user:${s.off}`)).status, 404);
    assert.equal((await s.get(s.url("", 999))).status, 404);
    assert.equal((await s.get(s.url("", 999) + ".csv")).status, 404);
    assert.equal((await s.get(`/api/projects/${s.pid}/room/metrics.csv`, `user:${s.stranger}`)).status, 404);
    // без токена — 401
    assert.equal((await s.app.inject({ method: "GET", url: s.url() })).statusCode, 401);
  } finally {
    await s.app.close();
  }
});

test("API метрик: неверный период — 400; без периода — последние 7 дней", async () => {
  const s = setup();
  try {
    assert.equal((await s.get(s.url("?from=вчера"))).status, 400);
    assert.equal((await s.get(s.url("?from=2026-12-02&to=2026-12-01"))).status, 400);
    assert.equal((await s.get(s.url("?from=2020-01-01&to=2026-12-01"))).status, 400);
    const res = await s.get(s.url(""));
    assert.equal(res.status, 200, res.body);
    const m = RoomMetricsSchema.parse(JSON.parse(res.body));
    assert.ok(m.period.to > m.period.from);
  } finally {
    await s.app.close();
  }
});

test("API CSV: text/csv, BOM, заголовок, экранирование; участнику колонка цены пустая", async () => {
  const s = setup();
  try {
    const res = await s.get(`/api/projects/${s.pid}/room/metrics.csv?from=2026-12-01&to=2026-12-01`);
    assert.equal(res.status, 200, res.body);
    assert.match(String(res.headers["content-type"]), /^text\/csv; charset=utf-8/);
    assert.match(String(res.headers["content-disposition"]), /attachment; filename="room-\d+-metrics\.csv"/);
    assert.ok(res.body.startsWith("﻿код,вид,заголовок,статус,автор,открыта,закрыта,рабочее время по статусам (пн–пт 9–19),попытки,цена $\r\n"));
    assert.ok(res.body.includes('BUG-1,case,"Ошибка, ""кавычки""\nи перевод строки",triage,'));
    assert.ok(res.body.endsWith(",0,0.5000\r\n"));
    const hidden = await s.get(`/api/projects/${s.pid}/room/metrics.csv?from=2026-12-01&to=2026-12-01`, `user:${s.member}`);
    assert.equal(hidden.status, 200);
    assert.ok(hidden.body.endsWith(",0,\r\n"));
  } finally {
    await s.app.close();
  }
});
