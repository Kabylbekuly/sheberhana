import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, MessageAttachmentSchema } from "@sheberhana/shared";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRoomFiles } from "../src/api/rooms-files.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { saveRoomFile } from "../src/rooms/attachments.ts";

// SPR-45-SERVER-TG_ROOM_MEDIA: GET/POST /api/projects/:pid/room/files… — файл только из комнаты этого проекта,
// человек со своим входом — только участник проекта; кривые имена и выход из папки — 404.

const T = "2026-12-01 12:00:00";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 3)]);

async function setup(withDir = true) {
  const db = openDb(":memory:");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-room-files-"));
  const filesDir = path.join(tmp, "files");
  const p1 = insertProject(db, CreateProjectSchema.parse({ name: "Один", path: "/tmp/one" }), "2026-12-01 10:00").id;
  const p2 = insertProject(db, CreateProjectSchema.parse({ name: "Два", path: "/tmp/two" }), "2026-12-01 10:00").id;
  const r1 = ensureProjectRoom(db, p1, "Один", T);
  const r2 = ensureProjectRoom(db, p2, "Два", T);
  const topic = createTopic(db, { room_id: r1.id, kind: "case", title: "Баг", author: "owner", time: T });
  await saveRoomFile(filesDir, r1.id, "general", "tg-shot1.png", PNG);
  await saveRoomFile(filesDir, r1.id, String(topic.num), "tg-log1.txt", Buffer.from("ERROR\n"));
  // секрет рядом с папкой файлов: до него не должно дотянуться ни одно имя
  fs.writeFileSync(path.join(tmp, "x"), "секрет");
  const anna = createUser(db, { name: "Анна", time: T });
  ensureProjectMember(db, { project_id: p2, user_id: anna.id, role: "member", time: T, added_by: 1 });

  const app = Fastify();
  registerErrorHandler(app);
  // вход человека (как SPR-46-SERVER-USER_LOGIN): заголовок теста → actor user:<id>
  app.addHook("onRequest", async (req) => {
    const uid = req.headers["x-test-user"];
    if (typeof uid === "string") setAuditMeta(req, { actor: `user:${uid}` });
  });
  registerRoomFiles(app, { db, ...(withDir ? { filesDir } : {}) });
  await app.ready();
  const get = (url: string, user?: number) => app.inject({ method: "GET", url, ...(user ? { headers: { "x-test-user": String(user) } } : {}) });
  const cleanup = async () => {
    await app.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  return { db, app, filesDir, p1, p2, r1, r2, topic, anna, get, cleanup };
}

test("GET: файл комнаты отдаётся с типом по сервисному имени и nosniff", async () => {
  const s = await setup();
  try {
    const res = await s.get(`/api/projects/${s.p1}/room/files/general/tg-shot1.png`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.match(String(res.headers["content-security-policy"]), /default-src 'none'/);
    assert.deepEqual(res.rawPayload, PNG);
    const log = await s.get(`/api/projects/${s.p1}/room/files/${s.topic.num}/tg-log1.txt`);
    assert.equal(log.statusCode, 200);
    assert.equal(log.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(log.body, "ERROR\n");
  } finally {
    await s.cleanup();
  }
});

test("GET: чужой проект не получает файл (404); имя ../../x и прочие пути — 404", async () => {
  const s = await setup();
  try {
    // тот же путь, но проект 2 — его комната другая, файла нет
    assert.equal((await s.get(`/api/projects/${s.p2}/room/files/general/tg-shot1.png`)).statusCode, 404);
    assert.equal((await s.get(`/api/projects/999/room/files/general/tg-shot1.png`)).statusCode, 404);
    for (const tail of [
      "general/..%2F..%2Fx",
      "general/..%2F..%2F..%2Fx",
      "..%2F..%2F..%2F/x",
      "general/%2Fetc%2Fpasswd",
      "general/tg-shot1.svg",
      "1/tg-shot1.png",
      "abc/tg-shot1.png",
      `${s.r1.id}/tg-shot1.png`,
    ]) {
      const res = await s.get(`/api/projects/${s.p1}/room/files/${tail}`);
      assert.equal(res.statusCode, 404, tail);
      assert.doesNotMatch(res.body, /секрет/);
    }
  } finally {
    await s.cleanup();
  }
});

test("GET: человек со своим входом видит файлы только своих проектов", async () => {
  const s = await setup();
  try {
    assert.equal((await s.get(`/api/projects/${s.p1}/room/files/general/tg-shot1.png`, s.anna.id)).statusCode, 404);
    await saveRoomFile(s.filesDir, s.r2.id, "general", "tg-own.png", PNG);
    assert.equal((await s.get(`/api/projects/${s.p2}/room/files/general/tg-own.png`, s.anna.id)).statusCode, 200);
    // владелец (без пометки входа) видит всё
    assert.equal((await s.get(`/api/projects/${s.p2}/room/files/general/tg-own.png`)).statusCode, 200);
  } finally {
    await s.cleanup();
  }
});

test("POST: загрузка с сайта — тип по содержимому, имя своё, повтор не пишет второй файл; exe и чужая тема — отказ", async () => {
  const s = await setup();
  try {
    const up = (url: string, body: Buffer) => s.app.inject({ method: "POST", url, payload: body, headers: { "content-type": "application/octet-stream" } });
    const res = await up(`/api/projects/${s.p1}/room/files?topic=${s.topic.num}&name=..%2F..%2Fэкран.jpg`, PNG);
    assert.equal(res.statusCode, 201);
    const a = MessageAttachmentSchema.parse(res.json());
    assert.equal(a.name, "экран.jpg");
    assert.equal(a.mime, "image/png");
    assert.match(a.url!, new RegExp(`^/api/projects/${s.p1}/room/files/${s.topic.num}/site-[0-9a-f]{32}\\.png$`));
    const again = MessageAttachmentSchema.parse((await up(`/api/projects/${s.p1}/room/files?topic=${s.topic.num}`, PNG)).json());
    assert.equal(again.url, a.url);
    const dir = path.join(s.filesDir, "rooms", String(s.r1.id), String(s.topic.num));
    assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith("site-")).length, 1);
    assert.equal((await s.get(a.url!)).statusCode, 200);

    assert.equal((await up(`/api/projects/${s.p1}/room/files`, Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]))).statusCode, 400);
    assert.equal((await up(`/api/projects/${s.p1}/room/files?topic=99`, PNG)).statusCode, 404);
    assert.equal((await up(`/api/projects/${s.p1}/room/files?topic=..`, PNG)).statusCode, 404);
  } finally {
    await s.cleanup();
  }
});

test("без папки файлов — 409", async () => {
  const s = await setup(false);
  try {
    assert.equal((await s.get(`/api/projects/${s.p1}/room/files/general/tg-shot1.png`)).statusCode, 409);
  } finally {
    await s.cleanup();
  }
});
