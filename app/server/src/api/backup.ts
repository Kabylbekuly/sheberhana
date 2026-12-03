import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { BackupStatusSchema, OffsiteRunSchema, OffsiteSettingsSchema, type LocalBackup } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import {
  getOffsiteSettings,
  lastOffsite,
  lastOffsiteOk,
  runOffsite,
  setOffsiteSettings,
  type OffsitePaths,
} from "../backup/offsite.ts";
import { lastLocalBackup, lastLocalBackupOk } from "../db/backup.ts";
import { parseBody } from "./errors.ts";

export interface BackupPaths extends OffsitePaths {
  /** Папка суточных копий на этом компьютере. */
  localDir: string;
}

function localList(dir: string): LocalBackup[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /^sheberhana-.*\.db$/.test(n));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return { name, size: st.size, time: nowSecond(st.mtime) };
    })
    .sort((a, b) => (a.time < b.time ? 1 : -1));
}

/** Резервная копия: состояние, настройка отправки наружу и «сделать сейчас». */
/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerBackup(app, { db: ctx.db, ...(ctx.backup ? { paths: ctx.backup } : {}) });
}

export function registerBackup(app: FastifyInstance, opts: { db: DatabaseSync; paths?: BackupPaths }): void {
  const { db, paths } = opts;
  const need = (): BackupPaths => {
    if (!paths) throw new BoardError("conflict", "резервные копии не настроены у этого сервиса");
    return paths;
  };

  const status = () => {
    const p = need();
    return BackupStatusSchema.parse({
      settings: getOffsiteSettings(db),
      last: lastOffsite(db),
      last_ok: lastOffsiteOk(db),
      local_last: lastLocalBackup(db),
      local_last_ok: lastLocalBackupOk(db),
      local_dir: p.localDir,
      local: localList(p.localDir),
      key_file: p.keyFile,
      restore_hint: `node app/server/src/backup/restore.ts <копия.db.gz.enc> <новый.db> — затем остановить сервис и положить файл на место ${path.join(path.dirname(p.keyFile), "sheberhana.db")}`,
    });
  };

  app.get("/api/backup", async () => status());

  app.put("/api/backup", async (req) => {
    need();
    const s = parseBody(OffsiteSettingsSchema, req.body);
    if (s.kind === "folder" && !fs.existsSync(s.folder)) {
      throw new BoardError("bad_request", `папки ${s.folder} нет — создайте её или укажите другую`);
    }
    setOffsiteSettings(db, s);
    return status();
  });

  app.post("/api/backup/run", async () => {
    const run = await runOffsite(db, need());
    if (!run) throw new BoardError("conflict", "отправка наружу не настроена: выберите папку или репозиторий");
    return OffsiteRunSchema.parse(run);
  });
}
