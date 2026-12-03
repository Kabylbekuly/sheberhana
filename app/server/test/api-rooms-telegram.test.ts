import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, RoomInviteSchema, RoomTelegramLinkCodeSchema, RoomTelegramStatusSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRoomsTelegram } from "../src/api/rooms-telegram.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { BOT_TOKEN, GROUP, group, setupRooms } from "./rooms-telegram-link-fake.ts";

// Маршруты /api/projects/:pid/room/telegram… и …/room/members/invite (SPR-45-SERVER-TG_ROOM_LINK).
// Канал Telegram — с поддельным Bot API; настоящий Telegram не вызывается.

const NOW = new Date("2026-12-01T12:00:00");

function setupApi() {
  const ctx = setupRooms({ now: () => NOW });
  const app = Fastify();
  registerErrorHandler(app);
  registerRoomsTelegram(app, { db: ctx.db, telegram: ctx.channel, now: () => NOW });
  const req = async (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, raw: res.body, body: res.body ? (res.json() as unknown) : undefined };
  };
  const base = `/api/projects/${ctx.pid}/room`;
  return { ...ctx, app, req, base };
}

test("API: без токена бота код связи и приглашение — 409; состояние — не настроен", async () => {
  const ctx = setupApi();
  try {
    const st = await ctx.req("GET", `${ctx.base}/telegram`);
    assert.equal(st.status, 200);
    const s = RoomTelegramStatusSchema.parse(st.body);
    assert.equal(s.configured, false);
    assert.equal(s.linked, false);
    const link = await ctx.req("POST", `${ctx.base}/telegram/link`);
    assert.equal(link.status, 409);
    assert.match(ApiErrorSchema.parse(link.body).message, /токен бота/);
    const inv = await ctx.req("POST", `${ctx.base}/members/invite`, { name: "Аня", role: "tester" });
    assert.equal(inv.status, 409);
    assert.equal((await ctx.req("GET", `/api/projects/999/room/telegram`)).status, 404);
  } finally {
    await ctx.app.close();
    await ctx.cleanup();
  }
});

test("API: код связи → /link в группе → состояние «связана, форум, бот админ» → отвязка", async () => {
  const ctx = setupApi();
  try {
    await ctx.pairOwner();
    ctx.tg.memberStatus.set(GROUP, "administrator");
    ctx.tg.chats.set(GROUP, { title: "QA", is_forum: true });

    const r = await ctx.req("POST", `${ctx.base}/telegram/link`);
    assert.equal(r.status, 201);
    const link = RoomTelegramLinkCodeSchema.parse(r.body);
    assert.equal(link.bot, "sheberhana_test_bot");
    assert.equal(link.expires, "2026-12-01 12:10:00");
    assert.equal(RoomTelegramStatusSchema.parse((await ctx.req("GET", `${ctx.base}/telegram`)).body).pending_code, true);

    await ctx.say(group(), 1, link.command);
    const st = RoomTelegramStatusSchema.parse((await ctx.req("GET", `${ctx.base}/telegram`)).body);
    assert.deepEqual(
      { linked: st.linked, title: st.title, is_forum: st.is_forum, bot_admin: st.bot_admin, pending: st.pending_code, configured: st.configured },
      { linked: true, title: "QA", is_forum: true, bot_admin: true, pending: false, configured: true },
    );

    // приглашение и вход человека видны в состоянии
    const inv = RoomInviteSchema.parse((await ctx.req("POST", `${ctx.base}/members/invite`, { name: "Аня", role: "tester" })).body);
    assert.equal(inv.expires, "2026-12-02 12:00:00");
    await ctx.say(group(), 21, inv.command);
    const st2 = RoomTelegramStatusSchema.parse((await ctx.req("GET", `${ctx.base}/telegram`)).body);
    assert.deepEqual(st2.members.map((m) => [m.name, m.role, m.telegram_user_id]), [["Аня", "tester", 21]]);

    const del = await ctx.req("DELETE", `${ctx.base}/telegram`);
    assert.equal(del.status, 200);
    assert.equal(RoomTelegramStatusSchema.parse(del.body).linked, false);
    // после отвязки сообщения группы снова игнорируются
    const before = ctx.tg.sent().length;
    await ctx.say(group(), 66, "есть кто?");
    assert.equal(ctx.tg.sent().length, before);
  } finally {
    await ctx.app.close();
    await ctx.cleanup();
  }
});

test("API: приглашение — проверка тела: без имени, роль owner и зарезервированное имя — 400", async () => {
  const ctx = setupApi();
  try {
    await ctx.pairOwner();
    for (const body of [{ name: "", role: "tester" }, { name: "Аня", role: "owner" }, { name: "owner", role: "dev" }, { name: "Аня", role: "boss" }]) {
      const r = await ctx.req("POST", `${ctx.base}/members/invite`, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  } finally {
    await ctx.app.close();
    await ctx.cleanup();
  }
});

test("API: токен бота не попадает в ответы — ни в код связи, ни в состояние с ошибкой Telegram", async () => {
  const ctx = setupApi();
  try {
    await ctx.pairOwner();
    ctx.tg.memberStatus.set(GROUP, "administrator");
    const link = await ctx.req("POST", `${ctx.base}/telegram/link`);
    assert.ok(!link.raw.includes(BOT_TOKEN));
    await ctx.say(group(), 1, RoomTelegramLinkCodeSchema.parse(link.body).command);
    ctx.tg.failChatMember(`Unauthorized: https://api.telegram.org/bot${BOT_TOKEN}/getChatMember`);
    const st = await ctx.req("GET", `${ctx.base}/telegram`);
    assert.equal(st.status, 200);
    assert.ok(!st.raw.includes(BOT_TOKEN), st.raw);
    const s = RoomTelegramStatusSchema.parse(st.body);
    assert.equal(s.bot_admin, null);
    assert.ok(s.error?.includes("***"));
  } finally {
    await ctx.app.close();
    await ctx.cleanup();
  }
});

test("API через buildApp: маршруты подключаются автозагрузкой, без токена — 409", async () => {
  const db = openDb(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-tg-room-"));
  const app = buildApp({
    db,
    token: "t",
    version: "test",
    telegram: { tokenFile: path.join(dir, "telegram-token"), fetch: (async () => new Response("{}")) as typeof fetch },
    afterClose: () => db.close(),
  });
  try {
    const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 10:00").id;
    const headers = { authorization: "Bearer t" };
    const st = await app.inject({ method: "GET", url: `/api/projects/${pid}/room/telegram`, headers });
    assert.equal(st.statusCode, 200);
    assert.equal(RoomTelegramStatusSchema.parse(st.json()).configured, false);
    const link = await app.inject({ method: "POST", url: `/api/projects/${pid}/room/telegram/link`, headers });
    assert.equal(link.statusCode, 409);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
