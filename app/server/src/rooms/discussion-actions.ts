import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  ConclusionPartsSchema,
  CreateRoomProposalSchema,
  DiscussionMergeActionSchema,
  DiscussionRejectActionSchema,
  DiscussionVoteActionSchema,
  discussionRolesActionSchema,
} from "@sheberhana/shared";
import type { MemberRole, Proposal, RoomMessage, Topic } from "@sheberhana/shared";
import { addMessage, addProposal, listProposals, moveTopic, setProposalStatus, updateTopic, vote } from "../db/rooms.ts";
import type { ActionContext, ExtraAgentAction } from "./agent-actions.ts";

// Действия агентов в обсуждении (docs/TEAM-CHAT.md, «Обсуждение: от темы до вывода») — расширения ExtraAgentAction:
// участники — propose и vote; ведущий — invite (кого позвать), floor (кому слово), а при сведении — merge_proposals,
// reject_proposal и conclude. «Принять» у агентов нет: его жмёт человек (api/rooms-discussion.ts).
// invite и floor не пишут сами: выбор ведущего забирает движок раундов (rooms/discussion.ts) через TurnPick.

/** Сколько ролей ведущий зовёт в обсуждение. */
export const INVITE_MAX = 5;
/** Скольким ролям слово в одном раунде. */
export const FLOOR_MAX = 3;
/** Сколько вариантов остаётся к выводу. */
export const CONCLUSION_OPTIONS_MAX = 3;

/** Роли, которые не зовут и которым не дают слово: владелец пишет сам, ведущий ведёт. */
const NOT_SPEAKERS: ReadonlySet<MemberRole> = new Set(["owner", "moderator"]);

const isDiscussion = (t: Topic | null): t is Topic => t?.kind === "discussion";

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new Error(`неверные поля — ${issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "не по схеме"}`);
}

function say(ctx: ActionContext, text: string): RoomMessage {
  return addMessage(ctx.db, ctx.actor, { room_id: ctx.room_id, topic_id: ctx.topic?.id ?? null, author_role: ctx.role, text, kind: "action", run_id: ctx.run_id, time: ctx.time });
}

/** Предложение темы по номеру П-N; нет — ошибка. */
export function proposalByNum(db: DatabaseSync, topicId: number, num: number): Proposal {
  const p = listProposals(db, topicId).find((x) => x.num === num);
  if (!p) throw new Error(`предложения П-${num} в теме нет`);
  return p;
}

// ── участники

// Поля действий — схемы общего пакета (shared/src/room.ts, shared/src/room-discussion.ts).

/** Идея — предложением (карточка П-N), а не только текстом. Участник, не ведущий, пока тема в «идеях». */
export const proposeAction: ExtraAgentAction = {
  type: "propose",
  help: '{"type": "propose", "title": "…", "body": "суть", "pros": "плюсы", "cons": "минусы"} — оформить идею предложением П-N',
  allowed: (role, topic) => isDiscussion(topic) && topic.status === "ideas" && !NOT_SPEAKERS.has(role),
  run(ctx, raw) {
    const d = parse(CreateRoomProposalSchema, raw);
    const p = addProposal(ctx.db, { topic_id: ctx.topic!.id, author: ctx.actor, ...d, time: ctx.time });
    return [say(ctx, `предложение П-${p.num} · ${p.title}`)];
  },
};

/** Поддержка (+1) или возражение (−1, только с причиной). Голос агента пишется с voter_kind = agent. */
export const voteAction: ExtraAgentAction = {
  type: "vote",
  help: '{"type": "vote", "num": <номер П-N>, "value": 1 или -1, "reason": "…"} — поддержать или возразить; -1 только с причиной',
  allowed: (role, topic) => isDiscussion(topic) && (topic.status === "ideas" || topic.status === "converge") && !NOT_SPEAKERS.has(role),
  run(ctx, raw) {
    const d = parse(DiscussionVoteActionSchema, raw);
    const p = proposalByNum(ctx.db, ctx.topic!.id, d.num);
    if (p.status !== "open") throw new Error(`предложение П-${p.num} уже «${p.status}»`);
    vote(ctx.db, ctx.actor, { proposal_id: p.id, value: d.value, reason: d.reason ?? null });
    return [];
  },
};

// ── ведущий: выбор хода (забирает движок раундов)

/** Куда действие ведущего кладёт выбор ролей на этот ход. */
export interface TurnPick {
  roles: MemberRole[] | null;
}

function pickRoles(raw: unknown, max: number, candidates: readonly MemberRole[]): MemberRole[] {
  const { roles } = parse(discussionRolesActionSchema(max), raw);
  const uniq = [...new Set(roles)];
  const bad = uniq.filter((r) => !candidates.includes(r));
  if (bad.length > 0) throw new Error(`нельзя: ${bad.join(", ")} — можно из: ${candidates.join(", ") || "никого"}`);
  return uniq;
}

const moderatorIn = (status: string) => (role: MemberRole, topic: Topic | null) => role === "moderator" && isDiscussion(topic) && topic.status === status;

/** Кого позвать (по брифу): до INVITE_MAX ролей из участников-агентов комнаты. */
export function inviteAction(pick: TurnPick, candidates: readonly MemberRole[]): ExtraAgentAction {
  return {
    type: "invite",
    help: `{"type": "invite", "roles": ["analyst", …]} — кого позвать в обсуждение, до ${INVITE_MAX} ролей из: ${candidates.join(", ")}`,
    allowed: moderatorIn("open"),
    run(_ctx, raw) {
      pick.roles = pickRoles(raw, INVITE_MAX, candidates);
      return [];
    },
  };
}

/** Кому слово в этом раунде: до FLOOR_MAX ролей из позванных. */
export function floorAction(pick: TurnPick, candidates: readonly MemberRole[]): ExtraAgentAction {
  return {
    type: "floor",
    help: `{"type": "floor", "roles": ["analyst", …]} — кому слово в этом раунде, до ${FLOOR_MAX} ролей из: ${candidates.join(", ")}`,
    allowed: moderatorIn("ideas"),
    run(_ctx, raw) {
      pick.roles = pickRoles(raw, FLOOR_MAX, candidates);
      return [];
    },
  };
}

// ── ведущий: сведение и вывод

/** Объединить похожие: П-from становится частью П-into. */
export const mergeProposalsAction: ExtraAgentAction = {
  type: "merge_proposals",
  help: '{"type": "merge_proposals", "from": <П-N>, "into": <П-M>} — объединить похожие предложения (from войдёт в into)',
  allowed: moderatorIn("converge"),
  run(ctx, raw) {
    const d = parse(DiscussionMergeActionSchema, raw);
    const from = proposalByNum(ctx.db, ctx.topic!.id, d.from);
    const into = proposalByNum(ctx.db, ctx.topic!.id, d.into);
    if (from.status !== "open" || into.status !== "open") throw new Error("объединять можно только открытые предложения");
    setProposalStatus(ctx.db, from.id, "merged", { merged_into: into.id });
    return [say(ctx, `П-${from.num} объединено с П-${into.num}`)];
  },
};

/** Отбросить с причиной (чтобы через месяц не обсуждать заново). */
export const rejectProposalAction: ExtraAgentAction = {
  type: "reject_proposal",
  help: '{"type": "reject_proposal", "num": <П-N>, "reason": "…"} — отбросить предложение с причиной',
  allowed: moderatorIn("converge"),
  run(ctx, raw) {
    const d = parse(DiscussionRejectActionSchema, raw);
    const p = proposalByNum(ctx.db, ctx.topic!.id, d.num);
    if (p.status !== "open") throw new Error(`предложение П-${p.num} уже «${p.status}»`);
    setProposalStatus(ctx.db, p.id, "rejected", { reason: d.reason });
    return [say(ctx, `П-${p.num} отброшено: ${d.reason}`)];
  },
};

/** Разделы вывода по шаблону docs/TEAM-CHAT.md. */
export interface ConclusionParts {
  /** Решили: что и почему. */
  decided: string;
  /** Отбросили: что и почему. */
  rejected: string;
  /** Открыто: что не решено и кто узнаёт. */
  open: string;
  /** Дальше: задачи, оркестр или ничего. */
  next: string;
}

const PART_TITLES: readonly [keyof ConclusionParts, string][] = [
  ["decided", "Решили"],
  ["rejected", "Отбросили"],
  ["open", "Открыто"],
  ["next", "Дальше"],
];

/** Текст вывода: «**Решили:** …» и т. д., пустой раздел — «—». */
export function formatConclusion(p: ConclusionParts): string {
  return PART_TITLES.map(([k, title]) => `**${title}:** ${p[k].trim() || "—"}`).join("\n\n");
}

/** Разделы из текста вывода (formatConclusion); нет заголовков — весь текст считается «Решили». */
export function parseConclusion(text: string): ConclusionParts {
  const out: ConclusionParts = { decided: "", rejected: "", open: "", next: "" };
  const heads = PART_TITLES.map(([k, title]) => ({ k, at: text.indexOf(`**${title}:**`), len: `**${title}:**`.length })).filter((h) => h.at >= 0);
  if (heads.length === 0) return { ...out, decided: text.trim() };
  heads.sort((a, b) => a.at - b.at);
  heads.forEach((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1]!.at : text.length;
    const v = text.slice(h.at + h.len, end).trim();
    out[h.k] = v === "—" ? "" : v;
  });
  return out;
}

/**
 * Вывод по шаблону: тема → conclusion, владельцу — уведомление (onConcluded). Открытых предложений к этому
 * моменту — не больше CONCLUSION_OPTIONS_MAX: сначала свести (merge_proposals / reject_proposal).
 */
export function concludeAction(onConcluded: (topic: Topic) => void): ExtraAgentAction {
  return {
    type: "conclude",
    help:
      '{"type": "conclude", "decided": "что решили и почему", "rejected": "что отбросили и почему", "open": "что не решено и кто узнаёт", ' +
      `"next": "задачи / в оркестр / ничего"} — вывод; к нему остаётся не больше ${CONCLUSION_OPTIONS_MAX} открытых предложений`,
    allowed: moderatorIn("converge"),
    run(ctx, raw) {
      const d = parse(ConclusionPartsSchema, raw);
      const topic = ctx.topic!;
      const open = listProposals(ctx.db, topic.id).filter((p) => p.status === "open");
      if (open.length > CONCLUSION_OPTIONS_MAX) {
        throw new Error(`открытых предложений ${open.length} — сведите до ${CONCLUSION_OPTIONS_MAX} (merge_proposals, reject_proposal)`);
      }
      updateTopic(ctx.db, topic.id, { conclusion: formatConclusion(d) }, ctx.time);
      const moved = moveTopic(ctx.db, topic.id, "conclusion", ctx.actor, ctx.time);
      onConcluded(moved);
      return [];
    },
  };
}
