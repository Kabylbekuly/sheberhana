import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { MAX_TOPIC_TITLE, ROOM_REASON_MAX, ROOM_TEXT_MAX, topicCode } from "@sheberhana/shared";
import type { MemberRole, RoomMessage, Topic } from "@sheberhana/shared";
import { addMessage, addSystemMessage, getTopic, getTopicByNum } from "../db/rooms.ts";

// Действия агента в чате команды: таблица прав по ролям, проверка каждого действия и вызов хода обращения
// (SPR-43-SERVER-CASE_FLOW, через CaseActions). Недопустимое действие не выполняется: в тему — системное сообщение
// «действие отклонено: …». «Дубликат» и «не баг» агент только предлагает — сообщение с кнопкой для владельца.

export const AGENT_ACTION_TYPES = ["take_triage", "triage_verdict", "ask", "escalate"] as const;
export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number];

/** Какие действия можно агенту в роли (docs/TEAM-CHAT.md, «Что агенту можно самому» — на старте). */
export const ROOM_AGENT_RIGHTS: Readonly<Record<MemberRole, readonly AgentActionType[]>> = {
  analyst: ["take_triage", "triage_verdict", "ask", "escalate"],
  techlead: ["triage_verdict", "ask", "escalate"],
  lead: ["ask", "escalate"],
  tester: ["ask"],
  dev: ["ask"],
  moderator: ["ask"],
  owner: [],
};

/** Действия только для обращений (kind = case). */
const CASE_ONLY: ReadonlySet<AgentActionType> = new Set(["take_triage", "triage_verdict", "escalate"]);

/** Действия, доступные роли в этой теме (null — общий чат: только ask). */
export function allowedActions(role: MemberRole, topic: Topic | null): AgentActionType[] {
  return ROOM_AGENT_RIGHTS[role].filter((a) => (CASE_ONLY.has(a) ? topic?.kind === "case" : true));
}

/**
 * Ход обращения, который вызывают действия агента; реализует SPR-43-SERVER-CASE_FLOW (rooms/case.ts).
 * Каждый метод сам проверяет статус темы и бросает ошибку, если шаг сейчас недопустим; actor — agent:<id>.
 */
export interface CaseActions {
  /** signal → triage, ведёт actor. */
  takeTriage(topic: Topic, actor: string): void;
  /** Итог разбора «нужны уточнения»: вопрос автору, → waiting. */
  needInfo(topic: Topic, actor: string, question: string): void;
  /** Итог разбора «задача»: задача всегда черновиком (draft) с цитатой из чата, → fixing. */
  createTask(topic: Topic, actor: string, task: { title: string; body: string }): void;
  /** Эскалация лиду и техлиду. */
  escalate(topic: Topic, actor: string, reason: string): void;
}

const Reason = z.string().trim().min(1).max(ROOM_REASON_MAX);

const ActionSchemas = {
  take_triage: z.object({ type: z.literal("take_triage") }),
  triage_verdict: z.discriminatedUnion("verdict", [
    z.object({ type: z.literal("triage_verdict"), verdict: z.literal("need_info"), question: z.string().trim().min(1).max(ROOM_TEXT_MAX) }),
    z.object({
      type: z.literal("triage_verdict"),
      verdict: z.literal("task"),
      title: z.string().trim().min(1).max(MAX_TOPIC_TITLE),
      body: z.string().trim().max(ROOM_TEXT_MAX).default(""),
    }),
    z.object({ type: z.literal("triage_verdict"), verdict: z.literal("duplicate"), of: z.number().int().positive(), reason: z.string().trim().max(ROOM_REASON_MAX).default("") }),
    z.object({ type: z.literal("triage_verdict"), verdict: z.literal("not_a_bug"), reason: Reason }),
  ]),
  ask: z.object({ type: z.literal("ask"), question: z.string().trim().min(1).max(ROOM_TEXT_MAX) }),
  escalate: z.object({ type: z.literal("escalate"), reason: Reason }),
} as const;

/** Предложение агента закрыть обращение — сообщение-действие; владелец подтверждает кнопкой (итог разбора). */
export const VERDICT_PROPOSAL_MARK = "предложение разбора:";

export type VerdictProposal = { verdict: "duplicate"; of: number; reason: string } | { verdict: "not_a_bug"; reason: string };

/** Текст сообщения-предложения: первая строка разбирается parseVerdictProposal (для кнопки на сайте). */
export function formatVerdictProposal(p: VerdictProposal, of?: Topic): string {
  const head =
    p.verdict === "duplicate" ? `${VERDICT_PROPOSAL_MARK} duplicate ${of ? topicCode(of) : `T-${p.of}`}` : `${VERDICT_PROPOSAL_MARK} not_a_bug`;
  const what = p.verdict === "duplicate" ? `закрыть как дубликат ${of ? `${topicCode(of)} «${of.title}»` : `темы №${p.of}`}` : "закрыть как «не баг»";
  return [head, `Предлагаю ${what}${p.reason ? `: ${p.reason}` : "."}`, "Само не применится — нужно подтверждение владельца."].join("\n");
}

/** Разбор предложения из текста сообщения-действия агента; не предложение — null. */
export function parseVerdictProposal(text: string): { verdict: "duplicate"; of: number } | { verdict: "not_a_bug" } | null {
  const first = text.split("\n", 1)[0]!.trim();
  if (!first.startsWith(VERDICT_PROPOSAL_MARK)) return null;
  const rest = first.slice(VERDICT_PROPOSAL_MARK.length).trim();
  const dup = /^duplicate (?:BUG|T)-(\d+)$/.exec(rest);
  if (dup) return { verdict: "duplicate", of: Number(dup[1]) };
  return rest === "not_a_bug" ? { verdict: "not_a_bug" } : null;
}

export interface ActionContext {
  db: DatabaseSync;
  cases: CaseActions;
  room_id: number;
  topic: Topic | null;
  role: MemberRole;
  /** agent:<id> */
  actor: string;
  run_id: number | null;
  time: string;
  /** Запись в лог запуска (отклонённые действия). */
  log(text: string): void;
  /** Действия других потоков, которые вызывающий дал этому ходу (см. ExtraAgentAction в конце файла). */
  extra?: readonly ExtraAgentAction[] | undefined;
}

export interface ActionOutcome {
  /** Записанные сообщения (вопросы, предложения, отказы) по порядку. */
  messages: RoomMessage[];
  /** Выполненные действия (type или type:verdict). */
  done: string[];
  /** Отклонённые: что и почему. */
  rejected: string[];
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function label(raw: Record<string, unknown>): string {
  const type = typeof raw.type === "string" ? raw.type.slice(0, 50) : "?";
  return typeof raw.verdict === "string" ? `${type}:${raw.verdict.slice(0, 50)}` : type;
}

/**
 * Выполняет действия ответа агента по порядку. Каждое: известно ли, разрешено ли роли в этой теме, верны ли поля,
 * затем вызов CaseActions (или запись сообщения). Отказ или ошибка шага — системное сообщение «действие отклонено: …»
 * и строка в логе; остальные действия выполняются.
 */
export function runAgentActions(ctx: ActionContext, actions: readonly Record<string, unknown>[]): ActionOutcome {
  const out: ActionOutcome = { messages: [], done: [], rejected: [] };
  const { db, topic } = ctx;
  const allowed = allowedActions(ctx.role, topic);

  const reject = (raw: Record<string, unknown>, why: string) => {
    const what = label(raw);
    out.rejected.push(`${what}: ${why}`);
    ctx.log(`действие отклонено: ${what} — ${why}`);
    out.messages.push(
      addSystemMessage(db, {
        room_id: ctx.room_id,
        topic_id: topic?.id ?? null,
        author_role: ctx.role,
        text: `действие отклонено: ${what} — ${why}`,
        run_id: ctx.run_id,
        time: ctx.time,
      }),
    );
  };
  const say = (text: string, kind: "question" | "action") =>
    out.messages.push(
      addMessage(db, ctx.actor, { room_id: ctx.room_id, topic_id: topic?.id ?? null, author_role: ctx.role, text, kind, run_id: ctx.run_id, time: ctx.time }),
    );

  for (const raw of actions) {
    const type = raw.type;
    const extra = ctx.extra?.find((x) => x.type === type);
    if (extra) {
      runExtraAction(ctx, extra, raw, out, reject);
      continue;
    }
    if (!(AGENT_ACTION_TYPES as readonly unknown[]).includes(type)) {
      reject(raw, "такого действия у агентов нет");
      continue;
    }
    const t = type as AgentActionType;
    if (!allowed.includes(t)) {
      reject(raw, CASE_ONLY.has(t) && topic?.kind !== "case" ? "только в обращении" : `роли ${ctx.role} не разрешено`);
      continue;
    }
    const parsed = ActionSchemas[t].safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      reject(raw, `неверные поля — ${issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "не по схеме"}`);
      continue;
    }
    const a = parsed.data;
    // Тема могла смениться предыдущим действием — берём свежую.
    const current = topic ? (getTopic(db, topic.id) ?? topic) : null;
    try {
      if (a.type === "ask") {
        say(a.question, "question");
      } else if (a.type === "take_triage") {
        ctx.cases.takeTriage(current!, ctx.actor);
      } else if (a.type === "escalate") {
        ctx.cases.escalate(current!, ctx.actor, a.reason);
      } else if (a.verdict === "need_info") {
        ctx.cases.needInfo(current!, ctx.actor, a.question);
      } else if (a.verdict === "task") {
        ctx.cases.createTask(current!, ctx.actor, { title: a.title, body: a.body });
      } else if (a.verdict === "duplicate") {
        const of = getTopicByNum(db, ctx.room_id, a.of);
        if (!of || of.id === current!.id) {
          reject(raw, `темы №${a.of} нет в чате или это сама тема`);
          continue;
        }
        say(formatVerdictProposal({ verdict: "duplicate", of: a.of, reason: a.reason }, of), "action");
      } else {
        say(formatVerdictProposal({ verdict: "not_a_bug", reason: a.reason }), "action");
      }
      out.done.push(label(raw));
    } catch (e) {
      reject(raw, errorText(e));
    }
  }
  return out;
}

// ── Точки расширения: действия других потоков (обсуждение — rooms/discussion-actions.ts)

/**
 * Действие агента вне таблицы ROOM_AGENT_RIGHTS: вызывающий хода даёт его в ActionContext.extra (и подсказку в промпт).
 * Права — allowed(роль, тема); поля проверяет run. Ошибка run — отказ «действие отклонено: …», как у своих действий.
 */
export interface ExtraAgentAction {
  type: string;
  /** Строка для промпта: формат JSON и что делает. */
  help: string;
  allowed(role: MemberRole, topic: Topic | null): boolean;
  /** Выполнить; вернуть записанные сообщения (их агент увидит в теме). */
  run(ctx: ActionContext, raw: Record<string, unknown>): RoomMessage[];
}

/** Подсказки действий-расширений, разрешённых роли в теме (для промпта). */
export function extraActionHelp(extra: readonly ExtraAgentAction[] | undefined, role: MemberRole, topic: Topic | null): string[] {
  return (extra ?? []).filter((x) => x.allowed(role, topic)).map((x) => x.help);
}

function runExtraAction(
  ctx: ActionContext,
  extra: ExtraAgentAction,
  raw: Record<string, unknown>,
  out: ActionOutcome,
  reject: (raw: Record<string, unknown>, why: string) => void,
): void {
  const topic = ctx.topic ? (getTopic(ctx.db, ctx.topic.id) ?? ctx.topic) : null;
  if (!extra.allowed(ctx.role, topic)) {
    reject(raw, `роли ${ctx.role} здесь не разрешено`);
    return;
  }
  try {
    out.messages.push(...extra.run({ ...ctx, topic }, raw));
    out.done.push(label(raw));
  } catch (e) {
    reject(raw, errorText(e));
  }
}
