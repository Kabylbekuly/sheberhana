import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, PushKeySchema, PushSubscribeResultSchema } from "@sheberhana/shared";
import type { Notification, ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { listPushSubscriptions, savePushSubscription } from "../src/db/notifications.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import {
  PUSH_MAX_PLAINTEXT,
  createPushChannel,
  encryptPushPayload,
  loadOrCreateVapidKeys,
  pushMessage,
  vapidAuthorization,
} from "../src/notify/push.ts";
import type { PushRequest } from "../src/notify/push.ts";

const TOKEN = "w".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function tmpFile(name: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-push-")), name);
}

/** Браузер-подписчик: ключи P-256 и секрет auth, как у PushSubscription. */
function browser(endpoint = "https://fcm.googleapis.com/fcm/send/abc123") {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh,
    auth,
    json: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } },
  };
}

/** Расшифровка aes128gcm на стороне браузера (RFC 8291) — проверка, что сервис шифрует по стандарту. */
function decrypt(body: Buffer, ua: crypto.ECDH, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  assert.equal(rs, 4096);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const data = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, auth, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, "разделитель последней записи");
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

test("ключи VAPID: создаются с правами 0600, при повторном запуске те же; права шире — сужаются", () => {
  const file = tmpFile("vapid.json");
  const a = loadOrCreateVapidKeys(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(Buffer.from(a.publicKey, "base64url").length, 65);
  fs.chmodSync(file, 0o644);
  const b = loadOrCreateVapidKeys(file);
  assert.equal(b.publicKey, a.publicKey);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("подпись VAPID: JWT ES256 проверяется открытым ключом, aud — origin службы push", () => {
  const keys = loadOrCreateVapidKeys(tmpFile("vapid.json"));
  const header = vapidAuthorization("https://push.example.com/send/xyz?x=1", keys, "mailto:me@example.com", 1_800_000_000);
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  assert.ok(m, header);
  assert.equal(m[4], keys.publicKey);
  const claims = JSON.parse(Buffer.from(m[2]!, "base64url").toString()) as { aud: string; exp: number; sub: string };
  assert.deepEqual(claims, { aud: "https://push.example.com", exp: 1_800_000_000 + 12 * 3600, sub: "mailto:me@example.com" });
  const raw = Buffer.from(keys.publicKey, "base64url");
  const pub = crypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") },
    format: "jwk",
  });
  const ok = crypto.verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3]!, "base64url"));
  assert.ok(ok);
});

test("шифрование aes128gcm: браузер расшифровывает своим ключом; чужой ключ подписки — ошибка", () => {
  const b = browser();
  const body = encryptPushPayload(Buffer.from("привет"), b.json.keys);
  assert.equal(decrypt(body, b.ecdh, b.auth), "привет");
  // каждое сообщение — новый эфемерный ключ и соль
  assert.notDeepEqual(encryptPushPayload(Buffer.from("привет"), b.json.keys), body);
  assert.throws(() => encryptPushPayload(Buffer.from("x"), { p256dh: "AAAA", auth: b.json.keys.auth }));
});

test("шифрование совпадает с примером RFC 8291 (приложение A)", () => {
  const ephemeral = crypto.createECDH("prime256v1");
  ephemeral.setPrivateKey(Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"));
  const body = encryptPushPayload(
    Buffer.from("When I grow up, I want to be a watermelon"),
    {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    { ephemeral, salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url") },
  );
  assert.equal(
    body.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

function makeApp(sent: PushRequest[], status = 201) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({
    db,
    bus,
    token: TOKEN,
    version: "1.0.0",
    push: {
      vapidFile: tmpFile("vapid.json"),
      send: async (req) => {
        sent.push(req);
        return { status };
      },
    },
  });
  return { db, bus, app };
}

test("POST /api/push/subscribe сохраняет подписку; повтор того же endpoint — обновляет; плохое тело — 400", async () => {
  const { app, db } = makeApp([]);
  const key = PushKeySchema.parse((await app.inject({ url: "/api/push/key", headers: AUTH })).json());
  assert.equal(Buffer.from(key.public_key, "base64url").length, 65);
  const b = browser();
  const r1 = await app.inject({ method: "POST", url: "/api/push/subscribe", headers: AUTH, payload: b.json });
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(PushSubscribeResultSchema.parse(r1.json()).count, 1);
  const again = { ...b.json, keys: { ...b.json.keys, auth: crypto.randomBytes(16).toString("base64url") } };
  const r2 = await app.inject({ method: "POST", url: "/api/push/subscribe", headers: AUTH, payload: again });
  assert.equal(PushSubscribeResultSchema.parse(r2.json()).count, 1);
  assert.equal(listPushSubscriptions(db)[0]!.auth, again.keys.auth);
  const bad = await app.inject({ method: "POST", url: "/api/push/subscribe", headers: AUTH, payload: { endpoint: "http://x.example/p" } });
  assert.equal(bad.statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: "/api/push/subscribe", payload: b.json })).statusCode, 401);
  const del = await app.inject({ method: "DELETE", url: "/api/push/subscribe", headers: AUTH, payload: { endpoint: b.json.endpoint } });
  assert.deepEqual(del.json(), { removed: true });
  assert.equal(listPushSubscriptions(db).length, 0);
  await app.close();
});

test("без ключей VAPID push выключен: 503", async () => {
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "1.0.0" });
  assert.equal((await app.inject({ url: "/api/push/key", headers: AUTH })).statusCode, 503);
  await app.close();
});

async function until(cond: () => boolean): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 5000) throw new Error("не дождались");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function event(pid: number, kind: "hold" | "merged", text: string): ServerEvent {
  return {
    type: "task.event",
    project_id: pid,
    task_id: "SPR-37-SERVER-ONE",
    event: { id: Math.floor(Math.random() * 1e6), task_id: "SPR-37-SERVER-ONE", time: "2026-11-30 10:00", who: "dev-1", text, kind },
  };
}

test("вопрос агента уходит в канал push (отправка подменена); «влито» — нет", async () => {
  const sent: PushRequest[] = [];
  const { app, db, bus } = makeApp(sent);
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/sheber-push-demo" }), "2026-11-30 09:00");
  insertTask(
    db,
    {
      id: "SPR-37-SERVER-ONE", project_id: project.id, title: "Задача", sprint: 37, area: "SERVER", priority: "P1",
      status: "work", branch: "task/SPR-37-SERVER-ONE", scope: ["a.ts"], depends_on: [], check: "", cost: 0, tokens: 0,
      returns: 0, created: "2026-11-30 09:00", updated: "2026-11-30 09:00",
    },
    "## Цель\nТест",
  );
  const b = browser();
  await app.inject({ method: "POST", url: "/api/push/subscribe", headers: AUTH, payload: b.json });

  bus.emit(event(project.id, "merged", "влита в main"));
  bus.emit(event(project.id, "hold", "HOLD: какой формат даты?"));
  await until(() => sent.length > 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 1);
  const req = sent[0]!;
  assert.equal(req.endpoint, b.json.endpoint);
  assert.equal(req.headers["content-encoding"], "aes128gcm");
  assert.match(req.headers.authorization!, /^vapid t=.+, k=.+$/);
  assert.equal(req.headers.ttl, "86400");
  const msg = JSON.parse(decrypt(req.body, b.ecdh, b.auth)) as { kind: string; title: string; url: string; task_id: string };
  assert.equal(msg.kind, "hold_question");
  assert.equal(msg.task_id, "SPR-37-SERVER-ONE");
  assert.match(msg.url, /SPR-37-SERVER-ONE/);
  await app.close();
});

test("служба push ответила 410 — подписка удаляется; правило без browser и telegram — не шлётся", async () => {
  const db = openDb(":memory:");
  const sent: PushRequest[] = [];
  const ch = createPushChannel({
    db,
    keys: loadOrCreateVapidKeys(tmpFile("vapid.json")),
    send: async (r) => {
      sent.push(r);
      return { status: 410 };
    },
  });
  const sub = browser().json;
  savePushSubscription(db, { endpoint: sub.endpoint, ...sub.keys }, "2026-11-30 10:00:00");
  const n: Notification = {
    id: 1, kind: "failed", project_id: 1, title: "Сбой", text: "упало", url: "/p/1", time: "2026-11-30 10:00:00", read: false,
  };
  await ch.sink.send(n, { app: true, browser: false, telegram: false });
  assert.equal(sent.length, 0);
  await ch.sink.send(n, { app: true, browser: false, telegram: true });
  assert.equal(sent.length, 1);
  assert.equal(listPushSubscriptions(db).length, 0);
  // нет подписок — ничего не отправляется и не падает
  await ch.deliver(n);
  assert.equal(sent.length, 1);
});

const N: Notification = {
  id: 1, kind: "failed", project_id: 1, title: "Сбой", text: "упало", url: "/p/1", time: "2026-11-30 10:00:00", read: false,
};

test("404 — подписка удаляется; сбой одной подписки не мешает другим; чужой хост в базе — не отправляется", async () => {
  const db = openDb(":memory:");
  const sent: string[] = [];
  const logs: string[] = [];
  const gone = browser("https://fcm.googleapis.com/fcm/send/gone").json;
  const broken = browser("https://updates.push.services.mozilla.com/wpush/v2/broken").json;
  const fine = browser("https://web.push.apple.com/fine").json;
  const internal = browser("https://10.0.0.5/push").json;
  for (const s of [gone, broken, fine, internal]) savePushSubscription(db, { endpoint: s.endpoint, ...s.keys }, "2026-11-30 10:00:00");
  const ch = createPushChannel({
    db,
    keys: loadOrCreateVapidKeys(tmpFile("vapid.json")),
    log: (m) => logs.push(m),
    send: async (r) => {
      sent.push(r.endpoint);
      if (r.endpoint === broken.endpoint) throw new Error("сеть упала");
      return { status: r.endpoint === gone.endpoint ? 404 : 201 };
    },
  });
  await ch.deliver(N);
  assert.deepEqual(sent.sort(), [broken.endpoint, gone.endpoint, fine.endpoint].sort());
  assert.deepEqual(listPushSubscriptions(db).map((s) => s.endpoint).sort(), [broken.endpoint, fine.endpoint, internal.endpoint].sort());
  assert.ok(logs.some((m) => m.includes("сеть упала")), logs.join("; "));
  assert.ok(logs.some((m) => m.includes("не известной службы")), logs.join("; "));
});

test("подписка на внутренний или чужой адрес — 400", async () => {
  const { app } = makeApp([]);
  for (const endpoint of ["https://127.0.0.1/p", "https://example.com/push", "https://fcm.googleapis.com:444/x"]) {
    const r = await app.inject({ method: "POST", url: "/api/push/subscribe", headers: AUTH, payload: browser(endpoint).json });
    assert.equal(r.statusCode, 400, endpoint);
  }
  await app.close();
});

test("ключи VAPID: битый файл откладывается в .bad и создаются новые; временных файлов не остаётся", () => {
  for (const content of ["", "{нет", JSON.stringify({ kty: "RSA" })]) {
    const file = tmpFile("vapid.json");
    fs.writeFileSync(file, content, { mode: 0o600 });
    const logs: string[] = [];
    const keys = loadOrCreateVapidKeys(file, (m) => logs.push(m));
    assert.equal(Buffer.from(keys.publicKey, "base64url").length, 65);
    assert.equal(fs.readFileSync(`${file}.bad`, "utf8"), content);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(loadOrCreateVapidKeys(file).publicKey, keys.publicKey);
    assert.equal(logs.length, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["vapid.json", "vapid.json.bad"]);
  }
});

test("ключи VAPID: содержимое битого файла (часть ключа d) не попадает в лог", () => {
  const file = tmpFile("vapid.json");
  const secret = "SECRETdPART0123456789";
  for (const content of [`{"d":"${secret}`, `${secret}`, `{"kty":"EC","crv":"P-256","d":"${secret}"}`]) {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, content, { mode: 0o600 });
    const logs: string[] = [];
    loadOrCreateVapidKeys(file, (m) => logs.push(m));
    assert.equal(logs.length, 1);
    assert.ok(!logs[0]!.includes("SECRET"), logs[0]);
  }
});

test("ключи VAPID: второй битый файл не затирает прошлый .bad", () => {
  const file = tmpFile("vapid.json");
  fs.writeFileSync(file, "first", { mode: 0o600 });
  loadOrCreateVapidKeys(file);
  fs.writeFileSync(file, "second", { mode: 0o600 });
  loadOrCreateVapidKeys(file);
  assert.equal(fs.readFileSync(`${file}.bad`, "utf8"), "first");
  assert.equal(fs.readFileSync(`${file}.bad.1`, "utf8"), "second");
});

test("ключи VAPID: ошибка доступа (не содержимое) не заменяет ключи — пробрасывается", () => {
  const file = tmpFile("vapid.json");
  fs.mkdirSync(file); // EISDIR при чтении — не битый JSON
  fs.chmodSync(file, 0o600);
  assert.throws(() => loadOrCreateVapidKeys(file));
  assert.ok(!fs.existsSync(`${file}.bad`));
  assert.ok(fs.statSync(file).isDirectory());
});

test("длинное уведомление укорачивается до предела записи push и шифруется", () => {
  const long: Notification = { ...N, title: "з".repeat(3000), text: "т".repeat(10000) };
  const msg = pushMessage(long);
  assert.ok(msg.length <= PUSH_MAX_PLAINTEXT, String(msg.length));
  const parsed = JSON.parse(msg.toString("utf8")) as { url: string; body: string };
  assert.equal(parsed.url, long.url);
  const b = browser();
  assert.ok(encryptPushPayload(msg, b.json.keys).length <= 4096);
  assert.throws(() => encryptPushPayload(Buffer.alloc(PUSH_MAX_PLAINTEXT + 1), b.json.keys));
  assert.equal(pushMessage(N).toString("utf8").includes(N.text), true);
});

test("подписка push: секрет auth и адрес подписки не попадают в журнал действий", async () => {
  const { app, db } = makeApp([]);
  const b = browser();
  assert.equal((await app.inject({ method: "POST", url: "/api/push/subscribe", headers: AUTH, payload: b.json })).statusCode, 200);
  await app.inject({ method: "DELETE", url: "/api/push/subscribe", headers: AUTH, payload: { endpoint: b.json.endpoint } });
  const rows = db.prepare("SELECT action, details FROM audit_log").all() as { action: string; details: string }[];
  const push = rows.filter((r) => r.details.includes("fcm.googleapis.com"));
  assert.equal(push.length, 2, JSON.stringify(rows));
  for (const r of rows) {
    assert.ok(!r.details.includes(b.json.keys.auth), r.details);
    assert.ok(!r.details.includes(b.json.keys.p256dh), r.details);
    assert.ok(!r.details.includes(b.json.endpoint), r.details);
  }
  await app.close();
});

test("ключи VAPID недоступны (нет папки) — сервис стартует, push выключен (503)", async () => {
  const app = buildApp({
    db: openDb(":memory:"),
    token: TOKEN,
    version: "1.0.0",
    push: { vapidFile: path.join(os.tmpdir(), `sheberhana-no-such-dir-${process.pid}`, "sub", "vapid.json") },
  });
  assert.equal((await app.inject({ url: "/api/health", headers: AUTH })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/push/key", headers: AUTH })).statusCode, 503);
  await app.close();
});
