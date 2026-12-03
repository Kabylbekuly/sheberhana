import type { DatabaseSync } from "node:sqlite";
import { parseMentions, topicCode } from "@sheberhana/shared";
import type { MemberRole, Room, RoomMessage, Topic } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { insertNotification } from "../db/notifications.ts";
import { addSystemMessage, getRoom, getTopic, listMembers, listMessages, listProposals, listVotes, moveTopic, updateTopic } from "../db/rooms.ts";
import type { ExtraAgentAction } from "./agent-actions.ts";
import type { RoomAgentCall, RoomAgentDeps, RoomAgentResult } from "./agent.ts";
import { roomAgentTurn } from "./agent.ts";
import { dutyAgent } from "./dispatch.ts";
import {
  FLOOR_MAX,
  INVITE_MAX,
  concludeAction,
  floorAction,
  inviteAction,
  mergeProposalsAction,
  proposeAction,
  rejectProposalAction,
  voteAction,
} from "./discussion-actions.ts";
import type { TurnPick } from "./discussion-actions.ts";
import { FAIL_MARK } from "./agent-limits.ts";
import { ROOM_ROLE_INFO } from "./prompt.ts";

// Обсуждение в чате команды (docs/TEAM-CHAT.md, «Обсуждение: от темы до вывода»): ведущий и раунды.
// Один шаг (discussionStep) — одно действие движка по статусу темы: открыть (ведущий зовёт роли → ideas),
// раунд (ведущий даёт слово до трёх ролей, они отвечают, каждые 3 раунда — итог), сведение (ведущий сводит и пишет вывод).
// Состояние — в базе: «Заходят: …» и метки раундов — системные сообщения ведущего, фаза — с последнего «→ ideas».
// Ход агента — roomAgentTurn с действиями обсуждения (discussion-actions.ts); паузы между раундами — discussion-flow.ts.

type Row = Record<string, unknown>;

/** Срок обсуждения по умолчанию, дней. */
export const DUE_DEFAULT_DAYS = 2;
/** Сколько раундов в фазе «идеи» до сведения. */
export const MAX_ROUNDS = 12;
/** Раз во сколько раундов ведущий пишет промежуточный итог. */
export const SUMMARY_EVERY = 3;
/** Сколько раундов подряд без новых предложений ведут к сведению. */
export const EMPTY_ROUNDS_STOP = 2;
/** Сколько ходов ведущего на сведение, пока не нужен владелец. */
export const CONVERGE_TURNS_MAX = 3;

/** Начало системного сообщения «кого позвали». */
export const INVITE_MARK = "Заходят:";
/** Начало метки раунда: «раунд N · слово: … · предложений: K». */
export const ROUND_MARK = "раунд";
/** Ведущий не свёл за CONVERGE_TURNS_MAX ходов. */
export const STUCK_MARK = "сведение не закончено:";

const ROUND_RE = /^раунд (\d+) · слово: .* · предложений: (\d+)$/;
const TO_IDEAS_RE = /^статус: \w+ → ideas/;
const TO_CONVERGE_RE = /^статус: \w+ → converge/;

/** Ход агента в обсуждении: вызов, действия этого хода и разделы файла треда. */
export type DiscussionRun = (call: RoomAgentCall, extra: readonly ExtraAgentAction[]) => Promise<RoomAgentResult>;

export interface DiscussionDeps {
  db: DatabaseSync;
  bus: EventBus;
  run: DiscussionRun;
  now?: (() => Date) | undefined;
  /** Уведомление владельцу (вывод ждёт «Принять»); нет — запись в уведомления и событие notification. */
  notifyOwner?: ((n: { project_id: number; title: string; text: string; url: string }) => void) | undefined;
}

/** Ход агента для обсуждения поверх общих зависимостей roomAgentTurn: действия хода и предложения в файле треда. */
export function discussionRun(base: RoomAgentDeps): DiscussionRun {
  return (call, extra) => roomAgentTurn({ ...base, extraActions: extra, threadSections: (t) => proposalSections(base.db, t) }, call);
}

/** Раздел «Предложения» файла треда: номер, статус, счёт людей и агентов, суть, плюсы, минусы. */
export function proposalSections(db: DatabaseSync, topic: Topic): { title: string; text: string }[] {
  if (topic.kind !== "discussion") return [];
  const list = listProposals(db, topic.id);
  if (list.length === 0) return [{ title: "Предложения", text: "Предложений пока нет." }];
  const text = list
    .map((p) => {
      const votes = listVotes(db, p.id);
      const n = (kind: string, v: number) => votes.filter((x) => x.voter_kind === kind && x.value === v).length;
      const against = votes.filter((x) => x.value === -1 && x.reason).map((x) => `${x.voter}: ${x.reason}`);
      return [
        `П-${p.num} · ${p.title} · ${p.status}${p.status === "merged" && p.merged_into ? ` (в №${p.merged_into})` : ""} · автор ${p.author}`,
        `люди: за ${n("human", 1)}, против ${n("human", -1)} · агенты: за ${n("agent", 1)}, против ${n("agent", -1)}`,
        ...(p.body ? [`Суть: ${p.body}`] : []),
        ...(p.pros ? [`Плюсы: ${p.pros}`] : []),
        ...(p.cons ? [`Минусы: ${p.cons}`] : []),
        ...(against.length > 0 ? [`Возражения: ${against.join("; ")}`] : []),
        ...(p.reason ? [`Причина: ${p.reason}`] : []),
      ].join("\n");
    })
    .join("\n\n");
  return [{ title: "Предложения", text }];
}

// ── состояние из базы

interface Msg {
  id: number;
  author: string;
  author_role: string | null;
  kind: string;
  text: string;
  created: string;
}

function topicMessages(db: DatabaseSync, topicId: number): Msg[] {
  return (db.prepare("SELECT id, author, author_role, kind, text, created FROM room_messages WHERE topic_id = ? ORDER BY id").all(topicId) as Row[]).map(
    (r) => ({
      id: Number(r.id),
      author: String(r.author),
      author_role: r.author_role === null ? null : String(r.author_role),
      kind: String(r.kind),
      text: String(r.text),
      created: String(r.created),
    }),
  );
}

const isSystem = (m: Msg) => m.author === "system" && m.kind === "system";
const isAgent = (m: Msg) => m.author.startsWith("agent:");
const isHuman = (m: Msg) => !isSystem(m) && !isAgent(m) && m.author !== "system";

export interface RoundMark {
  id: number;
  num: number;
  /** Сколько предложений было в теме к началу раунда. */
  proposals: number;
  roles: MemberRole[];
  created: string;
}

export interface DiscussionState {
  /** Позванные роли («Заходят: …»), по порядку. */
  invited: MemberRole[];
  /** Все раунды темы. */
  rounds: RoundMark[];
  /** Раунды текущей фазы «идеи» (после последнего перехода в ideas). */
  phase: RoundMark[];
  /** Когда началась фаза «идеи» (время перехода), null — ещё не начиналась. */
  phaseStarted: string | null;
  /** id последнего перехода в converge (0 — не было). */
  convergeFrom: number;
  /** Сколько предложений в теме сейчас. */
  proposals: number;
  messages: Msg[];
}

export function discussionState(db: DatabaseSync, topic: Topic): DiscussionState {
  const messages = topicMessages(db, topic.id);
  let invited: MemberRole[] = [];
  const rounds: RoundMark[] = [];
  let phaseFrom = 0;
  let phaseStarted: string | null = null;
  let convergeFrom = 0;
  for (const m of messages) {
    if (!isSystem(m)) continue;
    if (m.text.startsWith(INVITE_MARK)) invited = parseMentions(m.text);
    const r = ROUND_RE.exec(m.text);
    if (r) rounds.push({ id: m.id, num: Number(r[1]), proposals: Number(r[2]), roles: parseMentions(m.text), created: m.created });
    if (TO_IDEAS_RE.test(m.text)) {
      phaseFrom = m.id;
      phaseStarted = m.created;
    }
    if (TO_CONVERGE_RE.test(m.text)) convergeFrom = m.id;
  }
  return {
    invited,
    rounds,
    phase: rounds.filter((r) => r.id > phaseFrom),
    phaseStarted,
    convergeFrom,
    proposals: listProposals(db, topic.id).length,
    messages,
  };
}

/** Срок как время «YYYY-MM-DD HH:MM:SS»: дата без времени — конец дня; не разобрать — null (срока нет). */
export function dueAt(due: string | null): string | null {
  if (!due) return null;
  const s = due.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 23:59:59`;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?/.exec(s);
  return m ? `${m[1]} ${m[2]}${m[3] ?? ":00"}` : null;
}

/** Почему пора сводить: срок, MAX_ROUNDS раундов или EMPTY_ROUNDS_STOP раунда без новых предложений; иначе null. */
export function stopReason(topic: Topic, st: DiscussionState, now: string): string | null {
  const due = dueAt(topic.due);
  // срок прошёл до начала фазы (например, «Доработать» после срока) — фаза идёт по раундам
  if (due && now >= due && (st.phaseStarted === null || st.phaseStarted < due)) return "срок обсуждения";
  if (st.phase.length >= MAX_ROUNDS) return `${MAX_ROUNDS} раундов`;
  if (st.phase.length >= EMPTY_ROUNDS_STOP && st.phase[st.phase.length - EMPTY_ROUNDS_STOP]!.proposals === st.proposals) {
    return `${EMPTY_ROUNDS_STOP} раунда без новых предложений`;
  }
  return null;
}

/** Роли с дежурным агентом в комнате, кроме владельца и ведущего — кого можно позвать. */
export function speakerRoles(db: DatabaseSync, roomId: number): MemberRole[] {
  const out: MemberRole[] = [];
  for (const m of listMembers(db, roomId)) {
    if (m.kind === "agent" && m.on_duty && m.agent_id !== null && m.role !== "owner" && m.role !== "moderator" && !out.includes(m.role)) out.push(m.role);
  }
  return out;
}

/** Роли, к которым люди обратились через @роль после id (сообщения людей видны со следующего раунда). */
export function addressedRoles(st: DiscussionState, afterId: number, speakers: readonly MemberRole[]): MemberRole[] {
  const out: MemberRole[] = [];
  for (const m of st.messages) {
    if (m.id <= afterId || !isHuman(m)) continue;
    for (const r of parseMentions(m.text)) if (speakers.includes(r) && !out.includes(r)) out.push(r);
  }
  return out;
}

const roleLabel = (r: MemberRole) => `${ROOM_ROLE_INFO[r].title} (@${r})`;

/** Кому слово, если ведущий не выбрал: позванные, дольше всех молчавшие первыми. */
function fallbackFloor(st: DiscussionState, candidates: readonly MemberRole[]): MemberRole[] {
  const lastSpoke = (r: MemberRole) => {
    for (let i = st.messages.length - 1; i >= 0; i -= 1) {
      const m = st.messages[i]!;
      if (isAgent(m) && m.author_role === r) return m.id;
    }
    return -1;
  };
  return [...candidates].sort((a, b) => lastSpoke(a) - lastSpoke(b)).slice(0, FLOOR_MAX);
}

// ── шаг движка

export type DiscussionStepResult =
  /** ведущий позвал участников, тема в «идеях» */
  | "opened"
  /** прошёл раунд */
  | "round"
  /** тема переведена в «сведение» */
  | "converge"
  /** ход сведения без вывода */
  | "converging"
  /** вывод написан, ждёт человека */
  | "concluded"
  /** сведение не закончено за CONVERGE_TURNS_MAX ходов — нужен владелец */
  | "stuck"
  /** ведущий не ответил на сведение (сбой, пауза роли, потолок расхода) — ждём человека */
  | "waiting"
  /** ведущего-агента нет (не дежурит) или ведёт человек */
  | "no_moderator"
  /** делать нечего: тема не обсуждение или в статусе, где ход за человеком */
  | "idle";

export interface DiscussionStepOutcome {
  result: DiscussionStepResult;
  /** Номер раунда (для round). */
  round?: number;
  /** Кому было слово (для round). */
  floor?: MemberRole[];
}

/**
 * Один шаг обсуждения по статусу темы. Ходы агентов не бросают (сбой — сообщение в теме),
 * поэтому шаг идёт дальше и без ответа ведущего: роли и слово тогда выбирает сам движок.
 */
export async function discussionStep(deps: DiscussionDeps, topicId: number): Promise<DiscussionStepOutcome> {
  const { db, bus } = deps;
  const time = () => nowSecond(deps.now?.() ?? new Date());
  let topic = getTopic(db, topicId);
  const room = topic ? getRoom(db, topic.room_id) : undefined;
  if (!topic || !room || topic.kind !== "discussion") return { result: "idle" };
  if (!["open", "ideas", "converge"].includes(topic.status)) return { result: "idle" };

  const mod = dutyAgent(db, room.id, "moderator");
  if (topic.owner !== null && !topic.owner.startsWith("agent:")) return { result: "no_moderator" };
  if (!mod || mod.agent_id === null) return { result: "no_moderator" };
  const modKey = `agent:${mod.agent_id}`;
  const code = topicCode(topic);

  const emit = emitter(db, bus, room);
  const system = (text: string) => emit.message(addSystemMessage(db, { room_id: room.id, topic_id: topicId, author_role: "moderator", text, time: time() }));
  const move = (to: "ideas" | "converge", reason?: string) => {
    const mark = emit.lastId(topicId);
    topic = moveTopic(db, topicId, to, modKey, time(), reason);
    emit.since(topicId, mark, []);
  };
  /** Ход агента; затем на шину — тема и сообщения, которые записали действия, но не ход (переходы статуса). */
  const turn = async (role: MemberRole, agentId: number, reason: string, extra: readonly ExtraAgentAction[]) => {
    const mark = emit.lastId(topicId);
    const res = await deps.run({ room_id: room.id, topic_id: topicId, role, agent_id: agentId, reason }, extra);
    emit.since(topicId, mark, res.messages);
    return res;
  };
  const speakers = speakerRoles(db, room.id);

  if (topic.status === "open") {
    // ведущий — дежурный агент-модератор, если автор не назначил человека; срок по умолчанию — 2 дня
    const patch: { owner?: string; due?: string } = {};
    if (topic.owner === null) patch.owner = modKey;
    if (topic.due === null) patch.due = nowSecond(new Date((deps.now?.() ?? new Date()).getTime() + DUE_DEFAULT_DAYS * 86_400_000));
    if (Object.keys(patch).length > 0) emit.topic((topic = updateTopic(db, topicId, patch, time())!));

    const pick: TurnPick = { roles: null };
    await turn("moderator", mod.agent_id, `открытие обсуждения ${code}: позови участников действием invite (до ${INVITE_MAX} ролей)`, [
      inviteAction(pick, speakers),
    ]);
    const roles = (pick.roles ?? speakers).slice(0, INVITE_MAX);
    if (getTopic(db, topicId)?.status !== "open") return { result: "idle" };
    system(`${INVITE_MARK} ${roles.length > 0 ? roles.map(roleLabel).join(", ") : "никого — агентов-участников в комнате нет"}`);
    move("ideas");
    return { result: "opened" };
  }

  if (topic.status === "ideas") {
    const st = discussionState(db, topic);
    const stop = stopReason(topic, st, time());
    if (stop) {
      move("converge", stop);
      return { result: "converge" };
    }
    const num = (st.rounds.at(-1)?.num ?? 0) + 1;
    const lastMark = st.phase.at(-1)?.id ?? 0;
    const addressed = addressedRoles(st, lastMark, speakers);
    const candidates = [...new Set([...addressed, ...st.invited.filter((r) => speakers.includes(r))])];
    if (candidates.length === 0) {
      // звать некого — сразу сведение того, что есть
      move("converge", "в обсуждении нет участников-агентов");
      return { result: "converge" };
    }

    const pick: TurnPick = { roles: null };
    const first = addressed.length > 0 ? `; к ${addressed.map((r) => `@${r}`).join(", ")} обратились люди — они ответят первыми` : "";
    await turn("moderator", mod.agent_id, `раунд ${num} обсуждения ${code}: дай слово действием floor (до ${FLOOR_MAX} ролей)${first}`, [
      floorAction(pick, candidates),
    ]);
    if (getTopic(db, topicId)?.status !== "ideas") return { result: "idle" };
    const chosen = pick.roles ?? fallbackFloor(st, candidates.filter((r) => !addressed.includes(r)));
    const floor = [...new Set([...addressed, ...chosen])].slice(0, FLOOR_MAX);
    system(`${ROUND_MARK} ${num} · слово: ${floor.map(roleLabel).join(", ")} · предложений: ${listProposals(db, topicId).length}`);

    const speak = (r: MemberRole) => {
      const a = dutyAgent(db, room.id, r);
      if (!a || a.agent_id === null) return Promise.resolve();
      const why = `раунд ${num} обсуждения ${code}: твоё слово — идеи оформляй действием propose, поддержку и возражения — действием vote`;
      return turn(r, a.agent_id, why, [proposeAction, voteAction]).then(() => undefined);
    };
    // к кому обратились люди — отвечают первыми, остальные — следом одновременно
    const lead = floor.filter((r) => addressed.includes(r));
    await Promise.all(lead.map(speak));
    await Promise.all(floor.filter((r) => !lead.includes(r)).map(speak));

    const done = discussionState(db, getTopic(db, topicId)!).phase.length;
    if (done % SUMMARY_EVERY === 0 && getTopic(db, topicId)?.status === "ideas") {
      await turn(
        "moderator",
        mod.agent_id,
        `промежуточный итог после раунда ${num} обсуждения ${code}: что на столе, где согласие, где спор, чьего мнения не хватает — ответ с kind "summary"`,
        [],
      );
    }
    return { result: "round", round: num, floor };
  }

  // converge: ведущий сводит и пишет вывод
  const stuck = () => {
    const st = discussionState(db, getTopic(db, topicId)!);
    const after = st.messages.filter((m) => m.id > st.convergeFrom);
    // ходы ведущего при сведении: его ответы (без сообщений действий) и сбои
    const turns = after.filter((m) => (m.author === modKey && m.kind !== "action") || (isSystem(m) && m.author_role === "moderator" && m.text.includes(FAIL_MARK))).length;
    if (turns < CONVERGE_TURNS_MAX) return false;
    if (!after.some((m) => isSystem(m) && m.text.startsWith(STUCK_MARK))) {
      system(`${STUCK_MARK} ведущий не написал вывод за ${CONVERGE_TURNS_MAX} хода — нужен владелец`);
    }
    return true;
  };
  if (stuck()) return { result: "stuck" };
  const res = await turn(
    "moderator",
    mod.agent_id,
    `сведение обсуждения ${code}: объедини похожие (merge_proposals), отбрось лишние с причиной (reject_proposal), оставь 1–3 варианта и напиши вывод (conclude)`,
    [mergeProposalsAction, rejectProposalAction, concludeAction((t) => notifyConclusion(deps, room, t, time()))],
  );
  if (getTopic(db, topicId)?.status === "conclusion") return { result: "concluded" };
  if (stuck()) return { result: "stuck" };
  // ведущий на паузе, упёрся в потолок или не ответил — ждём человека, а не крутим ходы
  return { result: res.status === "answered" ? "converging" : "waiting" };
}

function notifyConclusion(deps: DiscussionDeps, room: Room, topic: Topic, time: string): void {
  const n = {
    project_id: room.project_id,
    title: `Чат: вывод ${topicCode(topic)} ждёт решения`,
    text: `Ведущий написал вывод обсуждения «${topic.title}» — принять или доработать`,
    url: `/p/${room.project_id}/room/${topic.num}`,
  };
  try {
    if (deps.notifyOwner) deps.notifyOwner(n);
    else {
      const notification = insertNotification(deps.db, { kind: "ready_to_accept", ...n, time, channels: ["app"] });
      deps.bus.emit({ type: "notification", project_id: room.project_id, notification });
    }
  } catch {
    /* уведомление — не повод ронять вывод */
  }
}

// ── события

export function topicEvent(room: Room, t: Topic) {
  return { type: "room.topic" as const, project_id: room.project_id, room_id: room.id, topic: { ...t, code: topicCode(t) } };
}

/** События темы и сообщений обсуждения (как у маршрутов чата). */
export function emitter(db: DatabaseSync, bus: EventBus, room: Room) {
  const message = (m: RoomMessage) => {
    const num = m.topic_id === null ? null : (getTopic(db, m.topic_id)?.num ?? null);
    bus.emit({ type: "room.message", project_id: room.project_id, room_id: room.id, topic_num: num, message: { ...m, mentions: parseMentions(m.text) } });
  };
  return {
    message,
    topic: (t: Topic) => bus.emit(topicEvent(room, t)),
    lastId: (topicId: number) => Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM room_messages WHERE topic_id = ?").get(topicId) as Row).id),
    /**
     * Тема и сообщения темы после id, кроме уже отправленных (known). onlySystem — только системные
     * (переходы статуса из действий хода): сообщения людей во время хода уже отправили маршруты.
     */
    since(topicId: number, afterId: number, known: readonly RoomMessage[], onlySystem = true) {
      const sent = new Set(known.map((m) => m.id));
      const rows = db.prepare("SELECT id FROM room_messages WHERE topic_id = ? AND id > ? ORDER BY id").all(topicId, afterId) as Row[];
      if (rows.length === 0) return;
      const t = getTopic(db, topicId);
      if (t) bus.emit(topicEvent(room, t));
      // listMessages отдаёт последние n по порядку от старых к новым
      for (const m of listMessages(db, room.id, { topic_id: topicId, limit: rows.length })) {
        if (!sent.has(m.id) && m.id > afterId && (!onlySystem || m.author === "system")) message(m);
      }
    },
  };
}

