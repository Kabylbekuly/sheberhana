import { test } from "node:test";
import assert from "node:assert/strict";
import { AttentionListSchema, CreateProjectSchema, DashboardSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createTopic, ensureProjectRoom, moveTopic } from "../src/db/rooms.ts";
import { reworkDiscussion } from "../src/rooms/discussion-outcome.ts";

// «Ждёт меня» на панели (SPR-43-SERVER-ROOM_ATTENTION): пункты чата команды в /api/dashboard/attention и в счётчике waiting.

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

test("/api/dashboard/attention и /api/dashboard: room_waiting вывода обсуждения появляется и пропадает", async (t) => {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", afterClose: () => db.close() });
  t.after(() => app.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "q", path: "/tmp/q", check: "true" }), "2026-12-01 10:00").id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "w", path: "/tmp/w", check: "true" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "q", "2026-12-01 10:00:00");
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "Как делить роли", author: "owner", brief: "", time: "2026-12-01 10:01:00" });
  for (const to of ["ideas", "converge", "conclusion"] as const) moveTopic(db, d.id, to, "owner", "2026-12-01 10:02:00");

  const attention = async (q = "") =>
    AttentionListSchema.parse((await app.inject({ method: "GET", url: `/api/dashboard/attention${q}`, headers: auth })).json()).items;
  const waiting = async () =>
    DashboardSchema.parse((await app.inject({ method: "GET", url: "/api/dashboard", headers: auth })).json()).projects.find((p) => p.id === pid)!.waiting;

  const items = (await attention()).filter((i) => i.kind === "room_waiting");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.room_waiting, "conclusion");
  assert.equal(items[0]!.room_link, `/p/${pid}/room/${d.num}`);
  assert.equal(items[0]!.project_name, "q");
  assert.equal((await attention(`?project=${pid}`)).filter((i) => i.kind === "room_waiting").length, 1);
  assert.equal((await attention(`?project=${other}`)).filter((i) => i.kind === "room_waiting").length, 0);
  const before = await waiting();
  assert.ok(before >= 1);

  reworkDiscussion(db, d.id, { comment: "мало вариантов", actor: "owner", time: "2026-12-01 10:03:00" });
  assert.equal((await attention()).filter((i) => i.kind === "room_waiting").length, 0);
  assert.equal(await waiting(), before - 1);
});
