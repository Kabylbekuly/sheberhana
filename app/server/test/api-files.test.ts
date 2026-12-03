import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { AttachmentSchema, CreateProjectSchema, safeFileName, uniqueFileName } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { registerFiles } from "../src/api/files.ts";
import { attachmentsPromptBlock, copyAttachments } from "../src/core/attachments.ts";

const ID = "SPR-1-WEB-ONE";

async function setup(withDir = true) {
  const db = openDb(":memory:");
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-files-")));
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: tmp, check: "" }), "2026-11-27 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  const filesDir = path.join(tmp, "files");
  registerFiles(app, { db, ...(withDir ? { filesDir } : {}) });
  await app.ready();
  const base = `/api/projects/${p.id}/tasks/${ID}/files`;
  assert.equal(
    (await app.inject({ method: "POST", url: `/api/projects/${p.id}/tasks`, payload: { id: ID, title: "З", scope: ["a"] } }))
      .statusCode,
    201,
  );
  const upload = (name: string, data: Buffer) =>
    app.inject({
      method: "POST",
      url: `${base}?name=${encodeURIComponent(name)}`,
      headers: { "content-type": "application/octet-stream" },
      payload: data,
    });
  return { app, pid: p.id, base, filesDir, upload };
}

test("загрузка, список, отдача, Range и удаление вложения", async () => {
  const s = await setup();
  const png = Buffer.from("89504e470d0a1a0a00000000", "hex");
  const up = await s.upload("Снимок экрана (1).png", png);
  assert.equal(up.statusCode, 201, up.body);
  const a = AttachmentSchema.parse(up.json());
  assert.equal(a.name, "Снимок-экрана-1.png");
  assert.equal(a.type, "image/png");
  assert.equal(a.size, png.length);

  const list = await s.app.inject({ method: "GET", url: s.base });
  assert.deepEqual(
    AttachmentSchema.array().parse(list.json()).map((x) => x.name),
    ["Снимок-экрана-1.png"],
  );

  const file = await s.app.inject({ method: "GET", url: a.url });
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers["content-type"], "image/png");
  assert.deepEqual(file.rawPayload, png);

  const part = await s.app.inject({ method: "GET", url: a.url, headers: { range: "bytes=2-4" } });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers["content-range"], `bytes 2-4/${png.length}`);
  assert.deepEqual(part.rawPayload, png.subarray(2, 5));

  assert.equal((await s.app.inject({ method: "DELETE", url: a.url })).statusCode, 204);
  assert.deepEqual((await s.app.inject({ method: "GET", url: s.base })).json(), []);
  assert.equal((await s.app.inject({ method: "GET", url: a.url })).statusCode, 404);
});

test("имя с путём не выходит из папки задачи; без имени и пустой файл — 400", async () => {
  const s = await setup();
  const up = await s.upload("../../etc/passwd", Buffer.from("x"));
  assert.equal(up.statusCode, 201);
  assert.equal(AttachmentSchema.parse(up.json()).name, "passwd");
  assert.equal((await s.app.inject({ method: "GET", url: `${s.base}/..%2F..%2Fsheberhana.db` })).statusCode, 404);
  assert.equal((await s.upload("", Buffer.from("x"))).statusCode, 400);
  assert.equal((await s.upload("a.txt", Buffer.alloc(0))).statusCode, 400);
});

test("нет задачи — 404; у сервиса нет папки файлов — 409", async () => {
  const s = await setup();
  assert.equal((await s.app.inject({ method: "GET", url: s.base.replace(ID, "SPR-1-WEB-NONE") })).statusCode, 404);
  const n = await setup(false);
  assert.equal((await n.app.inject({ method: "GET", url: n.base })).statusCode, 409);
});

test("вложения выкладываются исполнителю и попадают в задание", async () => {
  const s = await setup();
  await s.upload("shot.png", Buffer.from("png"));
  await s.upload("demo.mp4", Buffer.from("mp4"));
  const to = path.join(s.filesDir, "..", ".tasks", "files", ID);
  const names = await copyAttachments(s.filesDir, s.pid, ID, to);
  assert.deepEqual(names, ["demo.mp4", "shot.png"]);
  assert.equal(fs.readFileSync(path.join(to, "shot.png"), "utf-8"), "png");
  const block = attachmentsPromptBlock(to, names);
  assert.match(block, /attachment:<имя>/);
  assert.ok(block.includes(path.join(to, "demo.mp4")));
  assert.equal(attachmentsPromptBlock(to, []), "");
});

test("безопасное и уникальное имя", () => {
  assert.equal(safeFileName("a/b\\c d.png"), "c-d.png");
  assert.equal(safeFileName("..."), "file");
  assert.equal(uniqueFileName("shot.png", ["shot.png", "shot-2.png"]), "shot-3.png");
  assert.equal(uniqueFileName("x", []), "x");
});
