import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { ATTACHMENT_MAX_BYTES, AttachmentSchema, attachmentType } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { attachmentPath, listAttachments, saveAttachment } from "../core/attachments.ts";
import { getProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";

type PT = { Params: { pid: string; id: string } };
type PTN = { Params: { pid: string; id: string; name: string } };

/**
 * Вложения задачи: список, загрузка (тело — сам файл, `application/octet-stream`, имя — `?name=`),
 * отдача с поддержкой Range (видео перематывается) и удаление.
 */
/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerFiles(app, { db: ctx.db, ...(ctx.filesDir ? { filesDir: ctx.filesDir } : {}) });
}

export function registerFiles(app: FastifyInstance, opts: { db: DatabaseSync; filesDir?: string }): void {
  const { db, filesDir } = opts;

  function taskOf(rawPid: string, id: string): { pid: number; dir: string } {
    const pid = /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
    if (!Number.isSafeInteger(pid) || !getProject(db, pid)) throw new BoardError("not_found", `Проект ${rawPid} не найден`);
    if (!getTask(db, pid, id)) throw new BoardError("not_found", `${id} не найдена`);
    if (!filesDir) throw new BoardError("conflict", "вложения не настроены: у сервиса нет папки файлов");
    return { pid, dir: filesDir };
  }

  // своя область: парсер «любой тип → Buffer» и большой предел тела только у загрузки файлов
  void app.register(async (sub) => {
    sub.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: ATTACHMENT_MAX_BYTES }, (_req, body, done) =>
      done(null, body),
    );

    const base = "/api/projects/:pid/tasks/:id/files";

    sub.get<PT>(base, async (req) => {
      const t = taskOf(req.params.pid, req.params.id);
      return AttachmentSchema.array().parse(await listAttachments(t.dir, t.pid, req.params.id));
    });

    sub.post<PT & { Querystring: { name?: string } }>(base, async (req, reply) => {
      const t = taskOf(req.params.pid, req.params.id);
      const name = req.query.name?.trim();
      if (!name) throw new BoardError("bad_request", "name: укажите имя файла");
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new BoardError("bad_request", "пустой файл");
      const saved = await saveAttachment(t.dir, t.pid, req.params.id, name, body);
      return reply.code(201).send(AttachmentSchema.parse(saved));
    });

    sub.get<PTN>(`${base}/:name`, async (req, reply) => {
      const t = taskOf(req.params.pid, req.params.id);
      const file = attachmentPath(t.dir, t.pid, req.params.id, req.params.name);
      const st = file ? await fs.promises.stat(file).catch(() => null) : null;
      if (!file || !st?.isFile()) throw new BoardError("not_found", `нет вложения ${req.params.name}`);
      reply.header("content-type", attachmentType(req.params.name));
      reply.header("accept-ranges", "bytes");
      reply.header("cache-control", "private, max-age=60");
      // svg может нести скрипт: открывать как вложение, не как страницу
      reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      if (range && st.size > 0) {
        let start = range[1] ? Number(range[1]) : NaN;
        let end = range[2] ? Number(range[2]) : st.size - 1;
        if (Number.isNaN(start)) {
          // bytes=-N — последние N байт
          start = Math.max(0, st.size - end);
          end = st.size - 1;
        }
        end = Math.min(end, st.size - 1);
        if (start > end || start >= st.size) {
          reply.header("content-range", `bytes */${st.size}`);
          return reply.code(416).send();
        }
        reply.header("content-range", `bytes ${start}-${end}/${st.size}`);
        reply.header("content-length", end - start + 1);
        return reply.code(206).send(fs.createReadStream(file, { start, end }));
      }
      reply.header("content-length", st.size);
      return reply.send(fs.createReadStream(file));
    });

    sub.delete<PTN>(`${base}/:name`, async (req, reply) => {
      const t = taskOf(req.params.pid, req.params.id);
      const file = attachmentPath(t.dir, t.pid, req.params.id, req.params.name);
      if (!file) throw new BoardError("not_found", `нет вложения ${req.params.name}`);
      try {
        await fs.promises.unlink(file);
      } catch {
        throw new BoardError("not_found", `нет вложения ${req.params.name}`);
      }
      return reply.code(204).send();
    });
  });
}
