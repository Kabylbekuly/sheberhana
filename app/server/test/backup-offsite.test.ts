import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { BackupStatusSchema, OffsiteSettingsSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerBackup } from "../src/api/backup.ts";
import {
  decryptBackup,
  encryptBackup,
  loadOrCreateKey,
  offsiteDue,
  pruneOffsite,
  runOffsite,
  setOffsiteSettings,
} from "../src/backup/offsite.ts";

function tmp(t: { after: (fn: () => void) => void }): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-offsite-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function setup(t: { after: (fn: () => void) => void }) {
  const root = tmp(t);
  const db = openDb(path.join(root, "sheberhana.db"));
  db.exec("CREATE TABLE IF NOT EXISTS probe (v TEXT); INSERT INTO probe VALUES ('копия на месте')");
  const paths = { keyFile: path.join(root, "backup-key"), gitDir: path.join(root, "offsite", "git"), localDir: path.join(root, "backups") };
  return { root, db, paths };
}

/** Прочитать таблицу probe из байтов базы. */
function probeOf(bytes: Buffer, dir: string): string {
  const f = path.join(dir, `probe-${Math.random()}.db`);
  fs.writeFileSync(f, bytes);
  const db = new DatabaseSync(f);
  const v = String((db.prepare("SELECT v FROM probe").get() as { v: string }).v);
  db.close();
  return v;
}

test("шифрование: туда и обратно; чужой ключ и не копия — понятная ошибка", (t) => {
  const dir = tmp(t);
  const key = loadOrCreateKey(path.join(dir, "k"));
  assert.equal(fs.statSync(path.join(dir, "k")).mode & 0o777, 0o600);
  assert.deepEqual(loadOrCreateKey(path.join(dir, "k")), key);
  const data = Buffer.from("SQLite format 3\0".repeat(100));
  const enc = encryptBackup(data, key);
  assert.ok(enc.length < data.length);
  assert.deepEqual(decryptBackup(enc, key), data);
  assert.throws(() => decryptBackup(enc, Buffer.alloc(32, 1)), /другой ключ/);
  assert.throws(() => decryptBackup(data, key), /не зашифрованная копия/);
});

test("папка: копия читается, хранятся keep последних, чужие файлы не трогаются", async (t) => {
  const s = setup(t);
  const folder = path.join(s.root, "cloud");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "мой-файл.txt"), "x");
  const settings = OffsiteSettingsSchema.parse({ kind: "folder", folder, keep: 2 });
  for (const sec of [1, 2, 3]) {
    const r = await runOffsite(s.db, s.paths, new Date(2026, 10, 28, 3, 0, sec), settings);
    assert.equal(r?.ok, true, r?.message);
  }
  const files = fs.readdirSync(folder).sort();
  assert.deepEqual(files, ["sheberhana-2026-11-28-030002.db", "sheberhana-2026-11-28-030003.db", "мой-файл.txt"]);
  assert.equal(probeOf(fs.readFileSync(path.join(folder, files[1]!)), s.root), "копия на месте");

  const enc = await runOffsite(s.db, s.paths, new Date(2026, 10, 28, 4), { ...settings, encrypt: true });
  assert.ok(enc?.file.endsWith(".db.gz.enc"));
  const key = loadOrCreateKey(s.paths.keyFile);
  assert.equal(probeOf(decryptBackup(fs.readFileSync(path.join(folder, enc!.file)), key), s.root), "копия на месте");
});

test("git: зашифрованная копия уходит в репозиторий одним коммитом, ключа в репозитории нет", async (t) => {
  const s = setup(t);
  const remote = path.join(s.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const settings = OffsiteSettingsSchema.parse({ kind: "git", repo: `https://example.invalid/x.git`, keep: 2 });
  // адрес проверяется схемой; для теста пушим в локальный bare-репозиторий
  const local = { ...settings, repo: remote };
  for (const h of [1, 2, 3]) {
    const r = await runOffsite(s.db, s.paths, new Date(2026, 10, 28, h), local);
    assert.equal(r?.ok, true, r?.message);
  }
  const log = execFileSync("git", ["--git-dir", remote, "log", "--format=%s", "main"], { encoding: "utf-8" }).trim().split("\n");
  assert.equal(log.length, 1);
  const tree = execFileSync("git", ["--git-dir", remote, "ls-tree", "--name-only", "main"], { encoding: "utf-8" }).trim().split("\n");
  assert.deepEqual(tree, ["README.md", "sheberhana-2026-11-28-020000.db.gz.enc", "sheberhana-2026-11-28-030000.db.gz.enc"]);
  const blob = execFileSync("git", ["--git-dir", remote, "show", "main:sheberhana-2026-11-28-030000.db.gz.enc"]);
  assert.equal(probeOf(decryptBackup(blob, loadOrCreateKey(s.paths.keyFile)), s.root), "копия на месте");
});

test("ошибка отправки записывается; срок: раз в сутки, после ошибки — не чаще раза в час", async (t) => {
  const s = setup(t);
  const now = new Date(2026, 10, 28, 10);
  assert.equal(offsiteDue(s.db, now), false);
  setOffsiteSettings(s.db, OffsiteSettingsSchema.parse({ kind: "folder", folder: path.join(s.root, "нет") }));
  assert.equal(offsiteDue(s.db, now), true);
  const bad = await runOffsite(s.db, s.paths, now);
  assert.equal(bad?.ok, false);
  assert.match(bad!.message, /папки .* нет/);
  assert.equal(offsiteDue(s.db, new Date()), false);
  fs.mkdirSync(path.join(s.root, "нет"));
  const ok = await runOffsite(s.db, s.paths, new Date());
  assert.equal(ok?.ok, true);
  assert.equal(offsiteDue(s.db, new Date()), false);
});

test("pruneOffsite оставляет последние по имени", (t) => {
  const dir = tmp(t);
  for (const n of ["sheberhana-2026-11-01-000000.db", "sheberhana-2026-11-02-000000.db.gz.enc", "sheberhana-2026-11-03-000000.db", "x.db"]) {
    fs.writeFileSync(path.join(dir, n), "");
  }
  assert.deepEqual(pruneOffsite(dir, 1), ["sheberhana-2026-11-01-000000.db", "sheberhana-2026-11-02-000000.db.gz.enc"]);
});

test("API: состояние, настройка с проверкой папки, «сделать сейчас»", async (t) => {
  const s = setup(t);
  const app = Fastify();
  registerErrorHandler(app);
  registerBackup(app, { db: s.db, paths: s.paths });
  const st = BackupStatusSchema.parse((await app.inject({ method: "GET", url: "/api/backup" })).json());
  assert.equal(st.settings.kind, "none");
  assert.equal(st.last, null);
  assert.equal((await app.inject({ method: "POST", url: "/api/backup/run" })).statusCode, 409);
  const bad = await app.inject({ method: "PUT", url: "/api/backup", payload: { kind: "folder", folder: path.join(s.root, "нет") } });
  assert.equal(bad.statusCode, 400);
  const rel = await app.inject({ method: "PUT", url: "/api/backup", payload: { kind: "folder", folder: "relative" } });
  assert.equal(rel.statusCode, 400);
  const put = await app.inject({ method: "PUT", url: "/api/backup", payload: { kind: "folder", folder: s.root, keep: 3 } });
  assert.equal(put.statusCode, 200, put.body);
  const run = await app.inject({ method: "POST", url: "/api/backup/run" });
  assert.equal(run.statusCode, 200, run.body);
  const after = BackupStatusSchema.parse((await app.inject({ method: "GET", url: "/api/backup" })).json());
  assert.equal(after.last_ok?.ok, true);
  assert.equal(after.settings.keep, 3);
});
