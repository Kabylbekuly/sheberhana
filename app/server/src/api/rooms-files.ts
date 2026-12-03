import crypto from "node:crypto";
import fs from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { MessageAttachmentSchema } from "@sheberhana/shared";
import type { Room } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { actorOf } from "./users.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom, getProjectRoom, getTopicByNum } from "../db/rooms.ts";
import { getUser, listProjectMembers } from "../db/users.ts";
import {
  GENERAL_SEG,
  ROOM_FILE_MAX_BYTES,
  copyTopicShotsToTask,
  displayName,
  roomFilePath,
  roomFileUrl,
  saveRoomFile,
  sniffType,
  storedName,
  storedType,
} from "../rooms/attachments.ts";

// Файлы чата проекта (SPR-45-SERVER-TG_ROOM_MEDIA): отдача GET …/room/files/<тема|general>/<имя>, загрузка с сайта
// POST …/room/files?topic=<номер>&name=<имя> (тело — сам файл). Файл ищется только в папке комнаты этого проекта:
// чужой проект, кривое имя или выход из папки — 404. Человек со своим входом видит файлы только своих проектов.
// Здесь же: задача из обращения (tasks.topic_id) получает картинки темы во вложения (rooms/attachments.ts).

type P = { Params: { pid: string } };
type PF = { Params: { pid: string; seg: string; name: string } };

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoomFiles(app, { db: ctx.db, ...(ctx.filesDir ? { filesDir: ctx.filesDir } : {}) });
  if (ctx.filesDir) {
    const off = watchCaseTaskFiles({ db: ctx.db, bus: ctx.bus, filesDir: ctx.filesDir, log: (m) => app.log.warn(m) });
    app.addHook("onClose", async () => off());
  }
}

export function registerRoomFiles(app: FastifyInstance, deps: { db: DatabaseSync; filesDir?: string }): void {
  const { db, filesDir } = deps;

  /** Проект и право смотреть его чат: владелец, телефон, MCP и агенты — да; человек — только участник проекта. */
  function projectOf(req: FastifyRequest, raw: string): number {
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(pid) || !getProject(db, pid)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    const actor = actorOf(req, db);
    if (actor.kind === "user") {
      const uid = actor.user_id ?? -1;
      const member = listProjectMembers(db, pid).some((m) => m.user_id === uid && !m.disabled);
      // чужому — как будто проекта нет: не раскрывать, что файл существует
      if (!member || getUser(db, uid)?.disabled) throw new BoardError("not_found", `Проект ${raw} не найден`);
    }
    return pid;
  }

  function needDir(): string {
    if (!filesDir) throw new BoardError("conflict", "файлы чата не настроены: у сервиса нет папки файлов");
    return filesDir;
  }

  void app.register(async (sub) => {
    sub.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: ROOM_FILE_MAX_BYTES }, (_req, body, done) => done(null, body));

    sub.get<PF>("/api/projects/:pid/room/files/:seg/:name", async (req, reply) => {
      const pid = projectOf(req, req.params.pid);
      const dir = needDir();
      const room = getProjectRoom(db, pid);
      const { seg, name } = req.params;
      const file = room ? roomFilePath(dir, room.id, seg, name) : null;
      const type = storedType(name);
      const st = file ? await fs.promises.stat(file).catch(() => null) : null;
      if (!file || !type || !st?.isFile()) throw new BoardError("not_found", "нет такого файла в чате проекта");
      reply.header("content-type", type === "text/plain" ? "text/plain; charset=utf-8" : type);
      reply.header("content-length", st.size);
      reply.header("x-content-type-options", "nosniff");
      reply.header("cache-control", "private, max-age=60");
      reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      const inline = /^(image|video|audio)\//.test(type) || type === "text/plain";
      reply.header("content-disposition", `${inline ? "inline" : "attachment"}; filename="${name}"`);
      return reply.send(fs.createReadStream(file));
    });

    sub.post<P & { Querystring: { topic?: string; name?: string } }>("/api/projects/:pid/room/files", async (req, reply) => {
      const pid = projectOf(req, req.params.pid);
      const dir = needDir();
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new BoardError("bad_request", "пустой файл");
      if (body.length > ROOM_FILE_MAX_BYTES) throw new BoardError("bad_request", "файл слишком большой: до 20 МБ");
      const mime = sniffType(body);
      if (!mime) throw new BoardError("bad_request", "такой тип файла не берётся: картинки, видео, аудио, PDF, ZIP и текст");
      const project = getProject(db, pid)!;
      const room: Room = ensureProjectRoom(db, pid, project.name, nowSecond());
      let seg = GENERAL_SEG;
      if (req.query.topic !== undefined && req.query.topic !== "") {
        const num = /^\d+$/.test(req.query.topic) ? Number(req.query.topic) : NaN;
        const t = Number.isSafeInteger(num) && num > 0 ? getTopicByNum(db, room.id, num) : undefined;
        if (!t) throw new BoardError("not_found", `Темы №${req.query.topic} нет в чате проекта`);
        seg = String(t.num);
      }
      // имя на диске — хэш содержимого: тот же файл второй раз не пишется
      const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 32);
      const name = storedName("site", hash, mime);
      await saveRoomFile(dir, room.id, seg, name, body);
      return reply.code(201).send(
        MessageAttachmentSchema.parse({ name: displayName(req.query.name, name), url: roomFileUrl(pid, seg, name), mime, size: body.length }),
      );
    });
  });
}

/**
 * Задача из обращения (SPR-43-SERVER-CASE_FLOW) получает картинки темы во вложения. Черновик создаётся внутри транзакции
 * caseTask, topic_id ставится после board.create — поэтому копия делается после событий, на следующем шаге цикла.
 */
export function watchCaseTaskFiles(deps: {
  db: DatabaseSync;
  bus: EventBus;
  filesDir: string;
  log?: (m: string) => void;
  /** Копия закончена (тесты). */
  onCopied?: (taskId: string, names: string[]) => void;
}): () => void {
  const { db, bus, filesDir } = deps;
  return bus.on((ev) => {
    if (ev.type !== "task.event" || ev.event.kind !== "created") return;
    const pid = ev.project_id;
    const taskId = ev.task_id;
    setImmediate(() => {
      let r: { topic_id: number | null } | undefined;
      try {
        r = db.prepare("SELECT topic_id FROM tasks WHERE project_id = ? AND id = ?").get(pid, taskId) as typeof r;
      } catch {
        return; // база уже закрыта (остановка сервиса)
      }
      if (!r || r.topic_id === null) return;
      copyTopicShotsToTask(db, filesDir, pid, Number(r.topic_id), taskId).then(
        (names) => deps.onCopied?.(taskId, names),
        (err: unknown) => deps.log?.(`файлы темы → ${taskId}: ${err instanceof Error ? err.message : String(err)}`),
      );
    });
  });
}
