import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, TaskDetailSchema, TaskSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { PHONE_ACTOR } from "../src/api/pair.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { listAudit } from "../src/db/audit.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";

// Задачи для человека через API (SPR-46-SERVER-HUMAN_TASKS): take-human, done-human, release-human, assign и права.

const TOKEN = "t";
const NOW = "2026-12-02 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  // x-test-actor — как вход человека (user:<id>) или телефона помечают запрос (см. api-users.test.ts)
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (a === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
    else if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
    else if (typeof a === "string" && a.startsWith("agent:")) setAuditMeta(req, { actor: a as `agent:${string}` });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-02 10:00").id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other", check: "true", review: false }), "2026-12-02 10:00").id;
  const user = (name: string, role?: "owner" | "member" | "viewer", project = pid) => {
    const u = createUser(db, { name, time: NOW });
    if (role) ensureProjectMember(db, { project_id: project, user_id: u.id, role, time: NOW, added_by: 1 });
    return u.id;
  };
  const anya = user("Аня", "member");
  const bob = user("Боб", "member");
  const vera = user("Вера", "viewer");
  const lead = user("Лида", "member");
  const stranger = user("Чужой", "member", other);
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  const leadMember = addMember(db, { room_id: room.id, kind: "human", name: "Лида", role: "lead" });
  db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(lead, leadMember.id);
  const req = async (method: "GET" | "POST", url: string, payload?: unknown, actor?: string) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const t = (id: string, action: string) => `/api/projects/${pid}/tasks/${id}/${action}`;
  return { db, app, pid, anya, bob, vera, lead, stranger, req, t };
}

test("API: назначить → взять → готово с комментарием; закрыть может только назначенный или владелец", async () => {
  const s = setup();
  try {
    const c = await s.req("POST", `/api/projects/${s.pid}/tasks`, { id: "SPR-1-OPS-PHONE", title: "Проверить на телефоне", scope: ["-"] });
    assert.equal(c.status, 201, JSON.stringify(c.body));

    // назначает только владелец или лид комнаты
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "assign"), { user_id: s.anya }, `user:${s.bob}`)).status, 403);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "assign"), { user_id: s.stranger })).status, 400); // не участник
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "assign"), { user_id: s.vera })).status, 400); // наблюдатель
    const a = await s.req("POST", s.t("SPR-1-OPS-PHONE", "assign"), { user_id: s.bob }, `user:${s.lead}`);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const assigned = TaskSchema.parse(a.body);
    assert.equal(assigned.kind, "human");
    assert.equal(assigned.assignee_user_id, s.bob);
    // владелец переназначает
    assert.equal(TaskSchema.parse((await s.req("POST", s.t("SPR-1-OPS-PHONE", "assign"), { user_id: s.anya })).body).assignee_user_id, s.anya);

    // агент и MCP-подобные не берут; чужому, наблюдателю и не назначенному — 403
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "take-human"), {}, "agent:w1")).status, 403);
    assert.equal((await s.req("POST", `/api/projects/${s.pid}/tasks/SPR-1-OPS-PHONE/take`, { agent: "w1" })).status, 409);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "take-human"), {}, `user:${s.stranger}`)).status, 403);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "take-human"), {}, `user:${s.vera}`)).status, 403);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "take-human"), {}, `user:${s.bob}`)).status, 403);

    const took = await s.req("POST", s.t("SPR-1-OPS-PHONE", "take-human"), {}, `user:${s.anya}`);
    assert.equal(took.status, 200, JSON.stringify(took.body));
    assert.equal(TaskSchema.parse(took.body).status, "work");
    assert.equal(TaskSchema.parse(took.body).owner, `user:${s.anya}`);

    // закрыть: не назначенный (даже лид) — нет; без комментария — 400
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "done-human"), { comment: "готово" }, `user:${s.bob}`)).status, 403);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "done-human"), { comment: "готово" }, `user:${s.lead}`)).status, 403);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-PHONE", "done-human"), {}, `user:${s.anya}`)).status, 400);
    const done = await s.req("POST", s.t("SPR-1-OPS-PHONE", "done-human"), { comment: "проверила — работает" }, `user:${s.anya}`);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const closed = TaskSchema.parse(done.body);
    assert.equal(closed.status, "done");
    assert.equal(closed.closed_by, s.anya);

    const detail = TaskDetailSchema.parse((await s.req("GET", `/api/projects/${s.pid}/tasks/SPR-1-OPS-PHONE`)).body);
    const ev = detail.events.find((e) => e.kind === "done")!;
    assert.equal(ev.who_name, "Аня");
    assert.match(ev.text, /проверила — работает/);
    const audit = listAudit(s.db, { limit: 50 }).items.map((x) => x.action);
    assert.ok(audit.includes("task.done_human"));
    assert.ok(audit.includes("task.assign"));
  } finally {
    await s.app.close();
  }
});

test("API: владелец закрывает чужую задачу для человека; вернуть — назначенный; задача агента — 409", async () => {
  const s = setup();
  try {
    await s.req("POST", `/api/projects/${s.pid}/tasks`, { id: "SPR-1-OPS-CALL", title: "Позвонить клиенту", scope: ["-"] });
    await s.req("POST", s.t("SPR-1-OPS-CALL", "assign"), { user_id: s.anya }, "phone");
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-CALL", "take-human"), {}, `user:${s.anya}`)).status, 200);
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-CALL", "release-human"), {}, `user:${s.bob}`)).status, 403);
    const back = await s.req("POST", s.t("SPR-1-OPS-CALL", "release-human"), { reason: "клиент не отвечает" }, `user:${s.anya}`);
    assert.equal(back.status, 200);
    assert.equal(TaskSchema.parse(back.body).status, "new");
    assert.equal((await s.req("POST", s.t("SPR-1-OPS-CALL", "take-human"), {}, `user:${s.anya}`)).status, 200);
    const done = await s.req("POST", s.t("SPR-1-OPS-CALL", "done-human"), { comment: "дозвонился" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(TaskSchema.parse(done.body).closed_by, 1);

    await s.req("POST", `/api/projects/${s.pid}/tasks`, { id: "SPR-1-API-FIX", title: "Починить", scope: ["app/x.ts"] });
    assert.equal((await s.req("POST", s.t("SPR-1-API-FIX", "take-human"), {}, `user:${s.anya}`)).status, 409);
    assert.equal((await s.req("POST", s.t("SPR-1-NOPE-X", "take-human"), {}, `user:${s.anya}`)).status, 404);
  } finally {
    await s.app.close();
  }
});
