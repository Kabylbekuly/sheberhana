import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { CaseActionResultSchema, CaseActionSchema, topicCode } from "@sheberhana/shared";
import type { CaseAction, CaseActionResult, MemberRole, Topic } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import type { BoardErrorCode } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom, getTopicByNum } from "../db/rooms.ts";
import { DbError } from "../db/tx.ts";
import { emitCaseChanges, lastMessageId, watchCases } from "../rooms/case-watch.ts";
import { caseTask, reopenCaseTopic, retestCase, takeCase, triageCase } from "../rooms/case.ts";
import type { TriageResult } from "../rooms/case.ts";
import { isTopicAuthor, roomActor, roomActorRoles, topicView } from "./rooms.ts";
import { parseBody } from "./errors.ts";

// Ход обращения кнопками (docs/TEAM-CHAT.md, «Обращения»): POST …/room/topics/:num/case с действием.
// Действует вошедший (roomActor из api/rooms.ts): человек — `user:<id>`, токен и кука сайта — владелец.
// Кто может какое действие — таблица CASE_ACTION_RIGHTS ниже (отказ по умолчанию): перепроверку ✓/✗ даёт
// автор обращения, тестировщик комнаты или владелец (как кнопки в Telegram), задачу заводит аналитик, лид или
// техлид комнаты, «открыть заново» — только владелец. Здесь же запускается наблюдатель rooms/case-watch.ts: слияние задач → перепроверка,
// ответ автора → разбор, долгий hold → сообщение.

// Схемы тела и ответа — в общем пакете (shared/src/room-case.ts); здесь реэкспорт для прежних импортов.
export { CaseActionSchema, CaseActionResultSchema };
export type { CaseAction, CaseActionResult };

/**
 * Кто может действие обращения (SPR-50-SERVER-SERVIS_DEYSTVIYA_OBRASCHENIYA_TA). Владелец sheberhana (токен, кука сайта)
 * может всё, что есть в таблице; остальные — по строке: `anyone` — любой участник проекта с правом записи
 * (его уже пропустил auth/permissions.ts), `author` — автор обращения, `roles` — роли в комнате.
 * Роль комнаты owner прав владельца не даёт. Действия без строки — отказ всем.
 */
export interface CaseActionRight {
  anyone?: true;
  author?: true;
  roles?: readonly MemberRole[];
  /** Причина отказа: «<код темы>: <deny>». */
  deny: string;
}

export const CASE_ACTION_RIGHTS: Readonly<Record<CaseAction["action"], CaseActionRight>> = {
  // разбор (TEAM-CHAT.md, «Участники и роли»): взять и ответить автору может любой участник
  take: { anyone: true, deny: "взять обращение может участник проекта" },
  duplicate: { anyone: true, deny: "разбор делает участник проекта" },
  not_a_bug: { anyone: true, deny: "разбор делает участник проекта" },
  need_info: { anyone: true, deny: "разбор делает участник проекта" },
  // задача уходит на доску исполнителям: аналитик заводит, техлид делит, лид раскладывает
  task: { roles: ["analyst", "lead", "techlead"], deny: "задачу заводит аналитик, лид или техлид комнаты либо владелец" },
  retest_ok: { author: true, roles: ["tester"], deny: "перепроверку даёт автор обращения, тестировщик комнаты или владелец" },
  retest_fail: { author: true, roles: ["tester"], deny: "перепроверку даёт автор обращения, тестировщик комнаты или владелец" },
  // смена статуса закрытой темы — только владельцу. auth/permissions.ts пускает к маршруту любого member,
  // так что эта строка — единственная проверка reopen (её держит тест «права: каждое действие — 403…»)
  reopen: { deny: "открыть обращение заново может только владелец" },
};

/** Причина отказа действующему или null, если можно. Нет строки в таблице — отказ. */
export function caseActionDenial(
  db: DatabaseSync,
  roomId: number,
  actor: string,
  topic: Topic,
  action: string,
  rights: Readonly<Record<string, CaseActionRight>> = CASE_ACTION_RIGHTS,
): string | null {
  const right = Object.hasOwn(rights, action) ? rights[action] : undefined;
  if (!right) return `${topicCode(topic)}: действие ${action} не разрешено никому`;
  if (actor === "owner" || right.anyone) return null;
  if (right.author && isTopicAuthor(db, roomId, actor, topic.author)) return null;
  if (right.roles?.length) {
    const have = roomActorRoles(db, roomId, actor);
    if (right.roles.some((r) => have.has(r))) return null;
  }
  return `${topicCode(topic)}: ${right.deny}`;
}

const DB_CODES: Record<string, BoardErrorCode> = {
  invalid: "bad_request",
  not_found: "not_found",
  forbidden: "forbidden",
  bad_move: "conflict",
  conflict: "conflict",
};

function fromDb<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DbError) throw new BoardError(DB_CODES[err.code] ?? "bad_request", err.message);
    throw err;
  }
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoomCase(app, { db: ctx.db, bus: ctx.bus, board: ctx.board });
  const watch = watchCases({ db: ctx.db, bus: ctx.bus });
  app.addHook("onClose", async () => watch.dispose());
}

export function registerRoomCase(app: FastifyInstance, deps: { db: DatabaseSync; bus: EventBus; board: Board }): void {
  const { db, bus, board } = deps;

  app.post<{ Params: { pid: string; num: string } }>("/api/projects/:pid/room/topics/:num/case", async (req, reply): Promise<CaseActionResult> => {
    const pid = /^\d+$/.test(req.params.pid) ? Number(req.params.pid) : NaN;
    const project = Number.isSafeInteger(pid) ? getProject(db, pid) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${req.params.pid} не найден`);
    const room = fromDb(() => ensureProjectRoom(db, project.id, project.name, nowSecond()));
    const byNum = (raw: string | number): Topic => {
      const num = typeof raw === "number" ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
      const t = Number.isSafeInteger(num) && num > 0 ? getTopicByNum(db, room.id, num) : undefined;
      if (!t) throw new BoardError("not_found", `Темы №${raw} нет в чате проекта`);
      return t;
    };
    const t = byNum(req.params.num);
    const a = parseBody(CaseActionSchema, req.body);
    const actor = roomActor(req, db);
    const denial = caseActionDenial(db, room.id, actor, t, a.action);
    if (denial) throw new BoardError("forbidden", denial);
    const time = nowSecond();
    const since = lastMessageId(db);
    const out = fromDb((): { topic: Topic; task?: { id: string; title: string; status: string }; reopened?: Topic } => {
      switch (a.action) {
        case "take":
          return { topic: takeCase(db, t.id, actor,time) };
        case "duplicate":
        case "not_a_bug":
        case "need_info": {
          const r: TriageResult =
            a.action === "duplicate"
              ? { result: "duplicate", of: byNum(a.of).id }
              : a.action === "not_a_bug"
                ? { result: "not_a_bug", reason: a.reason }
                : { result: "need_info", question: a.question };
          return triageCase({ db, board }, t.id, actor,r, time);
        }
        case "task": {
          const input = { title: a.title, body: a.body, ...(a.scope ? { scope: a.scope } : {}), ...(a.area ? { area: a.area } : {}) };
          return caseTask({ db, board }, t.id, actor,input, time);
        }
        case "retest_ok":
          return retestCase({ db, board }, t.id, actor,{ ok: true }, time);
        case "retest_fail":
          return retestCase({ db, board }, t.id, actor,{ ok: false, what: a.what }, time);
        case "reopen": {
          const fresh = reopenCaseTopic(db, t.id, actor,time);
          return { topic: byNum(t.num), reopened: fresh };
        }
      }
    });
    emitCaseChanges(db, bus, out.reopened ? [out.topic, out.reopened] : [out.topic], since);
    if (out.task || out.reopened) reply.code(201);
    return {
      topic: topicView(out.topic),
      task: out.task ? { id: out.task.id, title: out.task.title, status: out.task.status } : null,
      reopened: out.reopened ? topicView(out.reopened) : null,
    };
  });
}
