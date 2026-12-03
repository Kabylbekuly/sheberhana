import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AssignTaskSchema, DoneHumanSchema, OWNER_USER_ID, TaskSchema, isHumanTask } from "@sheberhana/shared";
import type { Project, Task } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { setAuditMeta } from "../core/audit.ts";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import { getUser } from "../db/users.ts";
import { actorOf } from "./users.ts";
import { parseBody } from "./errors.ts";

// Задачи для человека (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-HUMAN_TASKS): взять, «Готово» с
// комментарием, вернуть, назначить. Исполнители-агенты такие задачи не берут (core/rules.ts), у них нет ветки,
// проверки, линз и слияния. Журнал подписан `user:<id>` — сайт показывает имя (who_name).
// Права: действуют только люди (владелец, его телефон, вошедший человек), не агенты и не MCP.
//  - взять — участник проекта (owner/member) или управляющий; назначенную другому — только управляющий;
//  - «Готово» — назначенный или владелец (сервиса или проекта);
//  - вернуть — назначенный или управляющий;
//  - назначить — владелец и лид комнаты проекта (управляющие).

const ReleaseHumanSchema = z.object({ reason: z.string().trim().max(2000).optional() });

type P = { Params: { pid: string; id: string } };

interface Person {
  user_id: number;
  /** Владелец сервиса или проекта. */
  owner: boolean;
  /** Владелец или лид комнаты проекта: назначает и переназначает. */
  manager: boolean;
  /** Участник проекта (owner/member): может брать задачи. */
  member: boolean;
}

function projectOf(db: DatabaseSync, raw: string): Project {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
  if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return p;
}

function memberRole(db: DatabaseSync, projectId: number, userId: number): string | undefined {
  const r = db.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").get(projectId, userId) as { role: string } | undefined;
  return r?.role;
}

function roomLead(db: DatabaseSync, projectId: number, userId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM room_members m JOIN rooms r ON r.id = m.room_id
         WHERE r.project_id = ? AND m.user_id = ? AND m.kind = 'human' AND m.role IN ('lead', 'owner') LIMIT 1`,
      )
      .get(projectId, userId) !== undefined
  );
}

/** Кто действует и что ему можно в проекте; агент, MCP или отключённый человек — 403. */
function personOf(req: FastifyRequest, db: DatabaseSync, projectId: number): Person {
  const a = actorOf(req, db);
  if (a.kind === "owner" || a.kind === "phone") return { user_id: OWNER_USER_ID, owner: true, manager: true, member: true };
  if (a.kind !== "user" || a.user_id === undefined) throw new BoardError("forbidden", "задачи для человека берут и закрывают люди с сайта, не агенты и не MCP");
  const uid = a.user_id;
  const user = getUser(db, uid);
  if (!user || user.disabled) throw new BoardError("forbidden", "вход отключён");
  const role = memberRole(db, projectId, uid);
  if (role === undefined) throw new BoardError("forbidden", "вы не участник этого проекта");
  const owner = role === "owner";
  return { user_id: uid, owner, manager: owner || roomLead(db, projectId, uid), member: role !== "viewer" };
}

function humanTask(db: DatabaseSync, projectId: number, id: string): Task {
  const t = getTask(db, projectId, id);
  if (!t) throw new BoardError("not_found", `${id} не найдена`);
  if (!isHumanTask(t)) throw new BoardError("conflict", `${id} — задача для исполнителя-агента, не для человека`);
  return t;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerHumanTasks(app, { db: ctx.db, board: ctx.board });
}

export function registerHumanTasks(app: FastifyInstance, deps: { db: DatabaseSync; board: Board }): void {
  const { db, board } = deps;
  const base = "/api/projects/:pid/tasks/:id";

  app.post<P>(`${base}/take-human`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const me = personOf(req, db, p.id);
    const t = humanTask(db, p.id, req.params.id);
    if (!me.member && !me.manager) throw new BoardError("forbidden", "наблюдатель проекта задачи не берёт");
    if (t.assignee_user_id !== undefined && t.assignee_user_id !== me.user_id && !me.manager) {
      throw new BoardError("forbidden", `${t.id} назначена другому человеку`);
    }
    const out = board.takeHuman(p.id, t.id, me.user_id);
    setAuditMeta(req, { action: "task.take_human", target: out.id, details: { user_id: me.user_id } });
    return TaskSchema.parse(out);
  });

  app.post<P>(`${base}/done-human`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const me = personOf(req, db, p.id);
    const data = parseBody(DoneHumanSchema, req.body);
    const t = humanTask(db, p.id, req.params.id);
    if (t.assignee_user_id !== me.user_id && !me.owner) throw new BoardError("forbidden", `закрыть ${t.id} может только назначенный или владелец`);
    const out = board.doneHuman(p.id, t.id, me.user_id, data.comment);
    setAuditMeta(req, { action: "task.done_human", target: out.id, details: { user_id: me.user_id } });
    return TaskSchema.parse(out);
  });

  app.post<P>(`${base}/release-human`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const me = personOf(req, db, p.id);
    const data = parseBody(ReleaseHumanSchema, req.body ?? {});
    const t = humanTask(db, p.id, req.params.id);
    if (t.assignee_user_id !== me.user_id && !me.manager) throw new BoardError("forbidden", `вернуть ${t.id} может только назначенный, владелец или лид`);
    const out = board.releaseHuman(p.id, t.id, `user:${me.user_id}`, data.reason);
    setAuditMeta(req, { action: "task.release_human", target: out.id, details: { user_id: me.user_id } });
    return TaskSchema.parse(out);
  });

  app.post<P>(`${base}/assign`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const me = personOf(req, db, p.id);
    if (!me.manager) throw new BoardError("forbidden", "назначать людей может только владелец или лид комнаты");
    const data = parseBody(AssignTaskSchema, req.body);
    let name: string | undefined;
    if (data.user_id !== null) {
      const u = getUser(db, data.user_id);
      if (!u || u.disabled) throw new BoardError("bad_request", `пользователь ${data.user_id} не найден или отключён`);
      const role = memberRole(db, p.id, u.id);
      if (u.id !== OWNER_USER_ID && role !== "owner" && role !== "member") {
        throw new BoardError("bad_request", `${u.name} не участник проекта (или только наблюдатель) — назначить нельзя`);
      }
      name = u.name;
    }
    const out = board.assignHuman(p.id, req.params.id, data.user_id, `user:${me.user_id}`, name);
    setAuditMeta(req, { action: "task.assign", target: out.id, details: { assignee_user_id: data.user_id } });
    return TaskSchema.parse(out);
  });
}
