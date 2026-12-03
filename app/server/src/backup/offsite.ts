import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { OffsiteRunSchema, OffsiteSettingsSchema, type OffsiteRun, type OffsiteSettings } from "@sheberhana/shared";
import { backupDb, dayStamp } from "../db/backup.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { nowSecond } from "../core/time.ts";
import { git } from "../git/exec.ts";

/**
 * Копия базы вне компьютера. Раз в сутки (и по кнопке) свежий снимок базы уходит:
 * - в папку — как есть или зашифрованным (`.db.gz.enc`);
 * - в git-репозиторий — всегда зашифрованным; в истории репозитория один коммит с N последними копиями
 *   (каждый раз новый коммит без истории и push --force), чтобы репозиторий не рос без конца.
 */

const SETTINGS_KEY = "backup_offsite";
const LAST_KEY = "backup_offsite_last";
const LAST_OK_KEY = "backup_offsite_last_ok";

const MAGIC = Buffer.from("QJBK1");
const FILE_RE = /^sheberhana-(\d{4}-\d{2}-\d{2})(?:-(\d{6}))?\.db(?:\.gz\.enc)?$/;

export interface OffsitePaths {
  /** Файл ключа шифрования (32 байта в hex), создаётся при первой нужде с правами 600. */
  keyFile: string;
  /** Рабочая папка git-копии. */
  gitDir: string;
}

export function getOffsiteSettings(db: DatabaseSync): OffsiteSettings {
  const raw = getSetting(db, SETTINGS_KEY);
  const parsed = raw ? OffsiteSettingsSchema.safeParse(JSON.parse(raw)) : null;
  return parsed?.success ? parsed.data : OffsiteSettingsSchema.parse({ kind: "none" });
}

export function setOffsiteSettings(db: DatabaseSync, s: OffsiteSettings): void {
  setSetting(db, SETTINGS_KEY, JSON.stringify(s));
}

function readRun(db: DatabaseSync, key: string): OffsiteRun | null {
  const raw = getSetting(db, key);
  if (!raw) return null;
  const p = OffsiteRunSchema.safeParse(JSON.parse(raw));
  return p.success ? p.data : null;
}

export const lastOffsite = (db: DatabaseSync): OffsiteRun | null => readRun(db, LAST_KEY);
export const lastOffsiteOk = (db: DatabaseSync): OffsiteRun | null => readRun(db, LAST_OK_KEY);

// --- шифрование

/** Ключ из файла; нет файла — создаётся новый (права 600). */
export function loadOrCreateKey(keyFile: string): Buffer {
  try {
    const hex = fs.readFileSync(keyFile, "utf-8").trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, "hex");
    throw new Error(`ключ копий в ${keyFile} испорчен: ожидалось 64 шестнадцатеричных знака`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, key.toString("hex") + "\n", { mode: 0o600 });
  return key;
}

/** gzip + AES-256-GCM: `QJBK1 | iv(12) | tag(16) | шифртекст`. */
export function encryptBackup(data: Buffer, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(zlib.gzipSync(data)), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

export function decryptBackup(blob: Buffer, key: Buffer): Buffer {
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("это не зашифрованная копия sheberhana");
  const iv = blob.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = blob.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  try {
    return zlib.gunzipSync(Buffer.concat([d.update(blob.subarray(MAGIC.length + 28)), d.final()]));
  } catch {
    throw new Error("не удалось расшифровать: другой ключ или файл повреждён");
  }
}

// --- отправка

/** Оставляет keep последних копий sheberhana в папке; возвращает удалённые имена. */
export function pruneOffsite(dir: string, keep: number): string[] {
  const names = fs.readdirSync(dir).filter((n) => FILE_RE.test(n)).sort();
  const doomed = names.slice(0, Math.max(0, names.length - keep));
  for (const n of doomed) fs.rmSync(path.join(dir, n), { force: true });
  return doomed;
}

function stampName(now: Date, encrypted: boolean): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `sheberhana-${dayStamp(now)}-${time}.db${encrypted ? ".gz.enc" : ""}`;
}

async function gitStep(dir: string, args: string[]): Promise<void> {
  // без запроса пароля в терминале (сервис его не увидит) и не дольше 2 минут
  const r = await git(dir, args, { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 120_000 });
  if (r.code !== 0) {
    const text = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
    throw new Error(`git ${args[0]}: ${text || `код ${r.code}`}`);
  }
}

async function toFolder(s: OffsiteSettings, snapshot: Buffer, key: () => Buffer, now: Date): Promise<string> {
  if (!fs.existsSync(s.folder)) throw new Error(`папки ${s.folder} нет — создайте её или укажите другую`);
  const name = stampName(now, s.encrypt);
  const tmp = path.join(s.folder, `.${name}.tmp`);
  fs.writeFileSync(tmp, s.encrypt ? encryptBackup(snapshot, key()) : snapshot);
  fs.renameSync(tmp, path.join(s.folder, name));
  pruneOffsite(s.folder, s.keep);
  return name;
}

async function toGit(s: OffsiteSettings, snapshot: Buffer, key: () => Buffer, now: Date, gitDir: string): Promise<string> {
  fs.mkdirSync(gitDir, { recursive: true });
  const name = stampName(now, true);
  fs.writeFileSync(path.join(gitDir, name), encryptBackup(snapshot, key()));
  pruneOffsite(gitDir, s.keep);
  fs.writeFileSync(
    path.join(gitDir, "README.md"),
    [
      "# Копии базы sheberhana",
      "",
      "Файлы `sheberhana-*.db.gz.enc` зашифрованы ключом из `~/.sheberhana/backup-key` (AES-256-GCM, внутри gzip).",
      "Без этого ключа копию не прочитать — храните его отдельно от репозитория.",
      "",
      "Восстановить: `node app/server/src/backup/restore.ts <файл.enc> <куда.db>` в папке sheberhana, затем остановить сервис",
      "и положить полученный файл на место `~/.sheberhana/sheberhana.db`.",
      "",
    ].join("\n"),
  );
  // каждый раз — новый репозиторий с одним коммитом: история не копит старые копии
  fs.rmSync(path.join(gitDir, ".git"), { recursive: true, force: true });
  await gitStep(gitDir, ["init", "-q", "-b", "main"]);
  await gitStep(gitDir, ["add", "-A"]);
  await gitStep(gitDir, [
    "-c", "user.name=sheberhana",
    "-c", "user.email=sheberhana@localhost",
    "commit", "-q", "-m", `Копия базы sheberhana ${dayStamp(now)}`,
  ]);
  await gitStep(gitDir, ["push", "-q", "--force", s.repo, "main:main"]);
  return name;
}

/** Снимок базы в память (через VACUUM INTO во временный файл). */
function snapshotOf(db: DatabaseSync, tmpDir: string): Buffer {
  const name = `sheberhana-offsite-${process.pid}-${Date.now()}.db`;
  const file = backupDb(db, tmpDir, name);
  try {
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Отправляет свежий снимок базы по настройке. Не настроено — ничего не делает и возвращает null.
 * Итог (удачный или нет) записывается в настройки — его показывает сайт.
 */
export async function runOffsite(
  db: DatabaseSync,
  paths: OffsitePaths,
  now: Date = new Date(),
  settings: OffsiteSettings = getOffsiteSettings(db),
): Promise<OffsiteRun | null> {
  if (settings.kind === "none") return null;
  let run: OffsiteRun;
  try {
    const snapshot = snapshotOf(db, path.dirname(paths.gitDir));
    const key = () => loadOrCreateKey(paths.keyFile);
    const file =
      settings.kind === "folder"
        ? await toFolder(settings, snapshot, key, now)
        : await toGit(settings, snapshot, key, now, paths.gitDir);
    const where = settings.kind === "folder" ? `в папку ${settings.folder}` : `в репозиторий ${settings.repo}`;
    run = { time: nowSecond(), ok: true, kind: settings.kind, file, message: `копия отправлена ${where}` };
  } catch (e) {
    run = { time: nowSecond(), ok: false, kind: settings.kind, file: "", message: e instanceof Error ? e.message : String(e) };
  }
  setSetting(db, LAST_KEY, JSON.stringify(run));
  if (run.ok) setSetting(db, LAST_OK_KEY, JSON.stringify(run));
  return run;
}

/** Пора отправлять: настроено и сегодня удачной отправки ещё не было (попытки — не чаще раза в час). */
export function offsiteDue(db: DatabaseSync, now: Date = new Date()): boolean {
  if (getOffsiteSettings(db).kind === "none") return false;
  const today = dayStamp(now);
  if (lastOffsiteOk(db)?.time.startsWith(today)) return false;
  const last = lastOffsite(db);
  if (last && !last.ok) {
    const t = Date.parse(last.time.replace(" ", "T"));
    if (Number.isFinite(t) && now.getTime() - t < 60 * 60 * 1000) return false;
  }
  return true;
}
