import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { LiveInputResultSchema, LiveInputSchema, LiveSessionSchema } from "@sheberhana/shared";
import type { LiveDelivered } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { getLive, liveView } from "../core/live-registry.ts";
import { getProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Окно «Терминал» задачи: состояние живой сессии агента, сообщение агенту, «Остановить» и «Продолжить»
// (runner/live-session.ts). Права — как у ответа на вопрос задачи: маршрутов нет в списке людей (auth/permissions.ts),
// поэтому пишет только владелец; с телефона — те же пути, что ответ (PHONE_WRITE_ALLOW в token.ts). Песочница и права
// агента не меняются: текст уходит агенту сообщением, как ответ на вопрос.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerLive(app, { db: ctx.db, board: ctx.board });
}

export const NO_LIVE = "у задачи нет живой сессии агента: исполнитель не запущен или запуск уже кончился";

export function registerLive(app: FastifyInstance, opts: { db: DatabaseSync; board: Board }): void {
  const { db, board } = opts;
  const base = "/api/projects/:pid/tasks/:id/live";
  type PT = { Params: { pid: string; id: string } };

  const target = (rawPid: string, id: string) => {
    const pid = /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
    if (!Number.isSafeInteger(pid) || !getProject(db, pid)) throw new BoardError("not_found", `Проект ${rawPid} не найден`);
    const task = getTask(db, pid, id);
    if (!task) throw new BoardError("not_found", `${id} не найдена`);
    return { pid, task };
  };

  app.get<PT>(base, async (req) => {
    const { pid, task } = target(req.params.pid, req.params.id);
    return LiveSessionSchema.parse(liveView(db, pid, task.id));
  });

  // Сообщение агенту. Сессия ждёт ответа на вопрос (или процесса нет, а задача на паузе) — это ответ на вопрос:
  // заметка «владелец: …», задача снята с паузы, текст — в ту же сессию. Иначе — сразу в stdin живого процесса или
  // после текущего хода продолжением сессии.
  app.post<PT>(`${base}/input`, async (req) => {
    const { pid, task } = target(req.params.pid, req.params.id);
    const { text } = parseBody(LiveInputSchema, req.body);
    const live = getLive(db, pid, task.id);
    let delivered: LiveDelivered;
    if (live?.waitingAnswer() || (!live?.view().live && task.status === "hold")) {
      board.answer(pid, task.id, { text });
      delivered = "answer";
    } else if (live?.view().live) {
      board.note(pid, task.id, "owner", `сообщение агенту в терминале: ${text.trim()}`);
      delivered = live.send(text);
    } else {
      throw new BoardError("conflict", NO_LIVE);
    }
    setAuditMeta(req, { target: task.id, details: { live: delivered } });
    return LiveInputResultSchema.parse({ delivered, session: liveView(db, pid, task.id) });
  });

  // «Остановить»: агент прерывает текущий шаг и ждёт «Продолжить» или сообщения (не дольше live_wait_min).
  app.post<PT>(`${base}/stop`, async (req) => {
    const { pid, task } = target(req.params.pid, req.params.id);
    const live = getLive(db, pid, task.id);
    if (!live?.view().live) throw new BoardError("conflict", NO_LIVE);
    live.stop();
    setAuditMeta(req, { target: task.id, details: { live: "stop" } });
    return LiveSessionSchema.parse(liveView(db, pid, task.id));
  });

  // «Продолжить»: после «Остановить»; сессия ждёт ответа на вопрос — пауза снимается без ответа, агент решает сам.
  app.post<PT>(`${base}/continue`, async (req) => {
    const { pid, task } = target(req.params.pid, req.params.id);
    const live = getLive(db, pid, task.id);
    if (!live?.view().live) throw new BoardError("conflict", NO_LIVE);
    if (!live.cont()) {
      if (!live.waitingAnswer()) throw new BoardError("conflict", "агент не остановлен и не ждёт ответа — продолжать нечего");
      board.resume(pid, task.id);
    }
    setAuditMeta(req, { target: task.id, details: { live: "continue" } });
    return LiveSessionSchema.parse(liveView(db, pid, task.id));
  });
}
