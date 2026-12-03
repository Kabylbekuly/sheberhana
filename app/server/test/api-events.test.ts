import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { ServerEventSchema, type ServerEvent } from "@sheberhana/shared";
import type { DatabaseSync } from "node:sqlite";
import { registerEvents } from "../src/api/events.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertPairSession, revokeAllPairSessions } from "../src/db/pair.ts";
import { SESSION_COOKIE, SESSION_MAX_AGE_SEC } from "../src/token.ts";

const TOKEN = "t".repeat(64);
const NOW = Date.parse("2026-11-30T12:00:00Z");
const TAILNET = "box.tail1234.ts.net";

function ev(project_id: number): ServerEvent {
  return { type: "runner.state", project_id, name: "dev-1", task_id: null, alive: true, idle: true };
}

async function setup(opts: { db?: DatabaseSync } = {}) {
  const bus = new EventBus();
  // счётчик подписчиков: у шины нет публичного
  let subs = 0;
  const origOn = bus.on.bind(bus);
  bus.on = (fn) => {
    subs++;
    const off = origOn(fn);
    let done = false;
    return () => {
      if (!done) {
        done = true;
        subs--;
      }
      off();
    };
  };
  const app = Fastify();
  registerEvents(app, { bus, token: TOKEN, ...(opts.db ? { db: opts.db, now: () => NOW } : {}) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  return { bus, app, subs: () => subs, url: `ws://127.0.0.1:${port}/api/events` };
}

/** База с одним входом телефона, созданным `ageSec` секунд назад. */
function phoneDb(secret: string, ageSec = 60): DatabaseSync {
  const db = openDb(":memory:");
  insertPairSession(db, secret, nowSecond(new Date(NOW - ageSec * 1000)), "iPhone");
  return db;
}

/** Сокет через injectWS (как от tailscale serve): итог — открыт и подписан на шину или закрыт с кодом. */
async function injectPhone(
  s: Awaited<ReturnType<typeof setup>>,
  headers: Record<string, string>,
): Promise<{ code: number | null }> {
  const ws = await s.app.injectWS("/api/events", { headers });
  const closed = new Promise<number>((resolve) => ws.on("close", (code: number) => resolve(code)));
  const subscribed = (async () => {
    for (let i = 0; i < 100 && s.subs() === 0; i++) await new Promise((r) => setTimeout(r, 20));
  })();
  const code = await Promise.race([closed, subscribed.then(() => null)]);
  if (code === null) ws.terminate();
  return { code };
}

/** Сокет к настоящему адресу с заголовками (WebSocket из undici принимает `headers`). */
function openWith(url: string, headers: Record<string, string>): Promise<{ ws: WebSocket; code: number | null }> {
  return new Promise((resolve) => {
    const Ctor = WebSocket as unknown as new (u: string, init: { headers: Record<string, string> }) => WebSocket;
    const ws = new Ctor(url, { headers });
    ws.onopen = () => {
      // закрытие 4401 приходит сразу после открытия — подождать его
      const t = setTimeout(() => resolve({ ws, code: null }), 200);
      ws.onclose = (e) => {
        clearTimeout(t);
        resolve({ ws, code: e.code });
      };
    };
    ws.onclose = (e) => resolve({ ws, code: e.code });
  });
}

test("кука входа с телефона через tailscale serve (Host *.ts.net) — подписка на шину", async () => {
  const db = phoneDb("phone-secret");
  const s = await setup({ db });
  try {
    const r = await injectPhone(s, { host: TAILNET, origin: `https://${TAILNET}`, cookie: `${SESSION_COOKIE}=phone-secret` });
    assert.equal(r.code, null);
    assert.equal(s.subs(), 1);
    const row = db.prepare("SELECT last_seen FROM pair_sessions").get() as { last_seen: string | null };
    assert.equal(row.last_seen, nowSecond(new Date(NOW)));
  } finally {
    await s.app.close();
  }
});

test("кука входа с телефона со своего адреса (127.0.0.1) — клиент получает событие", async () => {
  const s = await setup({ db: phoneDb("phone-secret") });
  try {
    const { ws, code } = await openWith(s.url, { cookie: `${SESSION_COOKIE}=phone-secret` });
    assert.equal(code, null);
    const msg = new Promise<string>((resolve) => {
      ws.onmessage = (m) => resolve(String(m.data));
    });
    await until(() => s.subs() === 1);
    s.bus.emit(ev(1));
    assert.equal(ServerEventSchema.parse(JSON.parse(await msg)).type, "runner.state");
    ws.close();
  } finally {
    await s.app.close();
  }
});

test("кука телефона: отозванная, просроченная, неизвестная, с чужого Host или без базы — 4401", async () => {
  const revoked = phoneDb("phone-secret");
  revokeAllPairSessions(revoked, nowSecond(new Date(NOW)));
  const cases: { name: string; db?: DatabaseSync; headers: Record<string, string> }[] = [
    { name: "отозвана", db: revoked, headers: { host: TAILNET, cookie: `${SESSION_COOKIE}=phone-secret` } },
    {
      name: "просрочена",
      db: phoneDb("phone-secret", SESSION_MAX_AGE_SEC + 60),
      headers: { host: TAILNET, cookie: `${SESSION_COOKIE}=phone-secret` },
    },
    { name: "чужой секрет", db: phoneDb("phone-secret"), headers: { host: TAILNET, cookie: `${SESSION_COOKIE}=other` } },
    { name: "чужой Host", db: phoneDb("phone-secret"), headers: { host: "evil.example.com", cookie: `${SESSION_COOKIE}=phone-secret` } },
    {
      name: "чужой Origin",
      db: phoneDb("phone-secret"),
      headers: { host: TAILNET, origin: "https://evil.example.com", cookie: `${SESSION_COOKIE}=phone-secret` },
    },
    { name: "без базы", headers: { host: TAILNET, cookie: `${SESSION_COOKIE}=phone-secret` } },
  ];
  for (const c of cases) {
    const s = await setup(c.db ? { db: c.db } : {});
    try {
      const r = await injectPhone(s, c.headers);
      assert.equal(r.code, 4401, c.name);
      assert.equal(s.subs(), 0, c.name);
    } finally {
      await s.app.close();
    }
  }
});

function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("не открылся"));
  });
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond());
}

test("верный токен параметром — клиент получает событие шины", async () => {
  const { bus, app, subs, url } = await setup();
  try {
    const ws = await open(`${url}?token=${TOKEN}`);
    const msg = new Promise<string>((resolve) => {
      ws.onmessage = (m) => resolve(String(m.data));
    });
    await until(() => subs() === 1);
    bus.emit(ev(1));
    const got = ServerEventSchema.parse(JSON.parse(await msg));
    assert.equal(got.type, "runner.state");
    ws.close();
  } finally {
    await app.close();
  }
});

test("?project= отсекает чужой проект", async () => {
  const { bus, app, subs, url } = await setup();
  try {
    const ws = await open(`${url}?token=${TOKEN}&project=2`);
    const msg = new Promise<string>((resolve) => {
      ws.onmessage = (m) => resolve(String(m.data));
    });
    await until(() => subs() === 1);
    bus.emit(ev(1));
    bus.emit(ev(2));
    const got = ServerEventSchema.parse(JSON.parse(await msg));
    assert.ok(got.type === "runner.state" && got.project_id === 2);
    ws.close();
  } finally {
    await app.close();
  }
});

test("без токена — закрытие с кодом 4401", async () => {
  const { app, subs, url } = await setup();
  try {
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(url);
      ws.onclose = (e) => resolve(e.code);
    });
    assert.equal(code, 4401);
    assert.equal(subs(), 0);
  } finally {
    await app.close();
  }
});

test("после закрытия клиента подписчик шины снят", async () => {
  const { app, subs, url } = await setup();
  try {
    const ws = await open(`${url}?token=${TOKEN}`);
    await until(() => subs() === 1);
    ws.close();
    await until(() => subs() === 0);
  } finally {
    await app.close();
  }
});
