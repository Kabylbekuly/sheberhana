import type { DatabaseSync } from "node:sqlite";
import { topicCode } from "@sheberhana/shared";
import type { MemberRole, Plan, Topic } from "@sheberhana/shared";
import { topicView } from "../api/rooms.ts";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { addMessage, getProposal, getTopic, getTopicByNum, listVotes, vote } from "../db/rooms.ts";
import { roomMemberByTelegram } from "../db/rooms-telegram.ts";
import type { RoomChannel } from "../db/rooms-telegram.ts";
import type { TelegramIdentity, TgUser } from "../notify/telegram.ts";
import { parseVerdictProposal } from "./agent-actions.ts";
import { retestCase, takeCase, triageCase } from "./case.ts";
import { emitCaseChanges, lastMessageId } from "./case-watch.ts";
import { acceptDiscussion, reworkDiscussion } from "./discussion-outcome.ts";
import { isFinalStatus } from "./status.ts";
import { ACCEPT_NEXT, ACCEPT_NEXT_TITLES, acceptMenu, conclusionKeyboard, proposalKeyboard, resultMark, withTally } from "./telegram-buttons-cards.ts";
import type { ButtonData, Keyboard } from "./telegram-buttons-cards.ts";

// Нажатия кнопок группы Telegram: кто нажал (участник по telegram_user_id), есть ли у него право, актуальна ли кнопка,
// и вызов тех же функций, что у сайта (rooms/case.ts, rooms/discussion-outcome.ts, db/rooms.ts vote, board.ready).
// Своей логики статусов здесь нет. Права (docs/TEAM-CHAT.md, «Кто может нажать»):
// ✓/✗ — автор сигнала, тестировщик или владелец; «Беру в разбор» — владелец, аналитик, лид, техлид;
// «Согласен/Нет» на предложение агента и «В работу» — владелец; «Принять/Доработать» — автор темы или владелец;
// голос — любой участник-человек. Незнакомец не может ничего.

type Row = Record<string, unknown>;

/** Кто нажал: владелец (по привязке уведомлений) или участник комнаты из Telegram. */
export interface Presser {
  key: string;
  name: string;
  role: MemberRole;
  owner: boolean;
}

export function presserOf(db: DatabaseSync, identity: TelegramIdentity, roomId: number, from: TgUser | undefined): Presser | undefined {
  if (!from || from.is_bot) return undefined;
  if (identity.owner_user_id !== null && identity.owner_user_id === from.id) return { key: "owner", name: "Владелец", role: "owner", owner: true };
  const m = roomMemberByTelegram(db, roomId, from.id);
  return m ? { key: m.name, name: m.name, role: m.role, owner: false } : undefined;
}

export interface ActContext {
  db: DatabaseSync;
  bus: EventBus;
  board: Board;
  room: RoomChannel;
  now: Date;
  /** Текст карточки, на которой нажата кнопка (для сверки черновика). */
  cardText: string;
  startQuickTask?: ((projectId: number, data: { text: string }) => Promise<Plan>) | undefined;
  startOrchestra?: ((orchestraId: number) => void) | undefined;
}

/**
 * Итог нажатия: всплывающая подсказка и что сделать с карточкой — дописать итог и убрать кнопки (mark),
 * заменить текст и кнопки (text + keyboard), только кнопки (keyboard), убрать кнопки (strip);
 * ask — попросить ответ текстом (reply), действие выполнится по ответу.
 */
export interface Outcome {
  toast: string;
  mark?: string;
  text?: string;
  keyboard?: Keyboard;
  strip?: boolean;
  ask?: string;
}

export const NO_RIGHTS = "Нет прав на это действие.";
export const NO_MEMBER = "Нет прав: вас нет в чате проекта — попросите владельца добавить вас.";
export const STALE = "Уже не актуально — ничего не изменилось.";
const stale: Outcome = { toast: STALE, strip: true };
const denied: Outcome = { toast: NO_RIGHTS };

const TAKE_ROLES: ReadonlySet<MemberRole> = new Set(["owner", "analyst", "lead", "techlead"]);
const canRetest = (p: Presser, t: Topic) => p.owner || p.key === t.author || p.role === "tester";
const canTake = (p: Presser) => p.owner || TAKE_ROLES.has(p.role);
const canConclude = (p: Presser, t: Topic) => p.owner || p.key === t.author;

function topicIn(ctx: ActContext, id: number): Topic | undefined {
  const t = getTopic(ctx.db, id);
  return t && t.room_id === ctx.room.room_id ? t : undefined;
}

function projectOf(ctx: ActContext): number {
  return Number((ctx.db.prepare("SELECT project_id FROM rooms WHERE id = ?").get(ctx.room.room_id) as Row).project_id);
}

/** Действие с обращением/обсуждением и живые события после него (тема и новые сообщения — на шину). */
function changed<T extends { topic: Topic }>(ctx: ActContext, fn: () => T): T {
  const since = lastMessageId(ctx.db);
  const out = fn();
  emitCaseChanges(ctx.db, ctx.bus, [out.topic], since);
  return out;
}

const mark = (ctx: ActContext, p: Presser, what: string, tail = "") => resultMark(what, p.name, ctx.now, tail);
const time = (ctx: ActContext) => nowSecond(ctx.now);

/** Сообщение-предложение разбора агента из этой комнаты; нет — undefined. */
function verdictMessage(ctx: ActContext, id: number): { topic: Topic; text: string } | undefined {
  const r = ctx.db.prepare("SELECT topic_id, text, kind, author FROM room_messages WHERE id = ? AND room_id = ?").get(id, ctx.room.room_id) as Row | undefined;
  if (!r || r.topic_id === null || String(r.kind) !== "action") return undefined;
  const t = topicIn(ctx, Number(r.topic_id));
  return t ? { topic: t, text: String(r.text) } : undefined;
}

/** Причина «не баг» из текста предложения («Предлагаю закрыть как «не баг»: …»). */
function verdictReason(text: string): string {
  const line = text.split("\n")[1] ?? "";
  const i = line.indexOf(": ");
  return i >= 0 && line.slice(i + 2).trim() !== "" ? line.slice(i + 2).trim() : "по предложению агента";
}

/** Задачи обращения по порядку создания (номер в кнопке «В работу»). */
function caseTasks(ctx: ActContext, topicId: number): { id: string; status: string }[] {
  return (ctx.db.prepare("SELECT id, status FROM tasks WHERE topic_id = ? ORDER BY created, id").all(topicId) as Row[]).map((r) => ({
    id: String(r.id),
    status: String(r.status),
  }));
}

function tally(ctx: ActContext, proposalId: number): { up: number; down: number } {
  const votes = listVotes(ctx.db, proposalId).filter((v) => v.voter_kind === "human");
  return { up: votes.filter((v) => v.value === 1).length, down: votes.filter((v) => v.value === -1).length };
}

/** Предложение обсуждения, за которое ещё можно голосовать; нет — undefined. */
function openProposal(ctx: ActContext, id: number) {
  const p = getProposal(ctx.db, id);
  const t = p ? topicIn(ctx, p.topic_id) : undefined;
  if (!p || !t || p.status !== "open" || isFinalStatus(t.kind, t.status)) return undefined;
  return { p, t };
}

function castVote(ctx: ActContext, presser: Presser, id: number, value: 1 | -1, reason: string | null): Outcome {
  const found = openProposal(ctx, id);
  if (!found) return stale;
  const prev = listVotes(ctx.db, id).find((v) => v.voter === presser.key);
  if (prev && prev.value === value && (value === 1 || prev.reason === reason)) return { toast: "Ваш голос уже учтён." };
  vote(ctx.db, presser.key, { proposal_id: id, value, reason });
  const room = ctx.db.prepare("SELECT project_id FROM rooms WHERE id = ?").get(found.t.room_id) as Row;
  ctx.bus.emit({ type: "room.topic", project_id: Number(room.project_id), room_id: found.t.room_id, topic: topicView(found.t) });
  const n = tally(ctx, id);
  return { toast: value === 1 ? "👍 учтён." : "👎 учтён.", text: withTally(ctx.cardText, n.up, n.down), keyboard: proposalKeyboard(id) };
}

/** Нажатие кнопки. Права и актуальность проверяются здесь; ошибки функций темы — подсказкой, без итога. */
export async function pressButton(ctx: ActContext, d: ButtonData, presser: Presser): Promise<Outcome> {
  try {
    return await press(ctx, d, presser);
  } catch (err) {
    return { toast: `Не вышло: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function press(ctx: ActContext, d: ButtonData, presser: Presser): Promise<Outcome> {
  switch (d.op) {
    case "rk":
    case "rf": {
      const t = topicIn(ctx, d.id);
      if (!t || t.kind !== "case") return stale;
      if (!canRetest(presser, t)) return denied;
      if (t.status !== "retest") return stale;
      if (d.op === "rf") return { toast: "Ответьте на сообщение бота: что не так?", ask: `${presser.name}, что не так в ${topicCode(t)}? Ответьте на это сообщение.` };
      changed(ctx, () => retestCase({ db: ctx.db, board: ctx.board }, t.id, presser.key, { ok: true }, time(ctx)));
      return { toast: "Проверено: обращение закрыто.", mark: mark(ctx, presser, "✓ Проверено") };
    }
    case "tk": {
      const t = topicIn(ctx, d.id);
      if (!t || t.kind !== "case") return stale;
      if (!canTake(presser)) return denied;
      if (t.status !== "signal") return stale;
      changed(ctx, () => ({ topic: takeCase(ctx.db, t.id, presser.key, time(ctx)) }));
      return { toast: "Взято в разбор.", mark: mark(ctx, presser, "🔎 Взято в разбор") };
    }
    case "va":
    case "vn": {
      const found = verdictMessage(ctx, d.id);
      const verdict = found ? parseVerdictProposal(found.text) : null;
      if (!found || !verdict || found.topic.kind !== "case") return stale;
      if (!presser.owner) return denied;
      const t = found.topic;
      if (t.status !== "triage") return stale;
      if (d.op === "vn") {
        changed(ctx, () => {
          addMessage(ctx.db, presser.key, { room_id: t.room_id, topic_id: t.id, kind: "action", text: "предложение разбора отклонено", time: time(ctx) });
          return { topic: t };
        });
        return { toast: "Предложение отклонено.", mark: mark(ctx, presser, "✗ Отклонено") };
      }
      if (verdict.verdict === "duplicate") {
        const of = getTopicByNum(ctx.db, t.room_id, verdict.of);
        if (!of) return stale;
        changed(ctx, () => triageCase({ db: ctx.db, board: ctx.board }, t.id, presser.key, { result: "duplicate", of: of.id }, time(ctx)));
        return { toast: `Закрыто как дубликат ${topicCode(of)}.`, mark: mark(ctx, presser, "✓ Согласовано", `дубликат ${topicCode(of)}`) };
      }
      changed(ctx, () => triageCase({ db: ctx.db, board: ctx.board }, t.id, presser.key, { result: "not_a_bug", reason: verdictReason(found.text) }, time(ctx)));
      return { toast: "Закрыто как «не баг».", mark: mark(ctx, presser, "✓ Согласовано", "не баг") };
    }
    case "wg": {
      const t = topicIn(ctx, d.id);
      const task = t ? caseTasks(ctx, t.id)[Number(d.arg ?? -1)] : undefined;
      // номер задачи сверяется с текстом карточки: карточка показывает, какую задачу запускает кнопка
      if (!t || !task || !ctx.cardText.includes(task.id)) return stale;
      if (!presser.owner) return denied;
      if (task.status !== "draft") return stale;
      ctx.board.ready(projectOf(ctx), [task.id]);
      return { toast: `${task.id} — в работе.`, mark: mark(ctx, presser, "▶️ В работе") };
    }
    case "p+":
      return castVote(ctx, presser, d.id, 1, null);
    case "p-": {
      const found = openProposal(ctx, d.id);
      if (!found) return stale;
      return { toast: "👎 — нужна причина: ответьте на сообщение бота.", ask: `${presser.name}, почему против П-${found.p.num}? Ответьте на это сообщение — без причины 👎 не засчитывается.` };
    }
    case "ca":
    case "cx":
    case "cn":
    case "cr": {
      const t = topicIn(ctx, d.id);
      if (!t || t.kind !== "discussion") return stale;
      if (!canConclude(presser, t)) return denied;
      if (t.status !== "conclusion") return stale;
      if (d.op === "ca") return { toast: "Что дальше?", keyboard: acceptMenu(t.id) };
      if (d.op === "cx") return { toast: "Вернулись к выводу.", keyboard: conclusionKeyboard(t.id) };
      if (d.op === "cr") return { toast: "Ответьте на сообщение бота: что доработать?", ask: `${presser.name}, что доработать в ${topicCode(t)}? Ответьте на это сообщение.` };
      const next = ACCEPT_NEXT[d.arg ?? ""];
      if (!next) return stale;
      const since = lastMessageId(ctx.db);
      const res = await acceptDiscussion({ db: ctx.db, startQuickTask: ctx.startQuickTask }, t.id, { next, actor: presser.key, time: time(ctx) });
      emitCaseChanges(ctx.db, ctx.bus, [res.topic], since);
      if (res.orchestra) {
        ctx.bus.emit({ type: "orchestra.changed", project_id: res.orchestra.project_id, orchestra: res.orchestra });
        ctx.startOrchestra?.(res.orchestra.id);
      }
      return { toast: `Принято: решение №${res.decision.num}.`, mark: mark(ctx, presser, "✅ Принято", `${ACCEPT_NEXT_TITLES[next]}, решение №${res.decision.num}`) };
    }
  }
}

/** Ответ текстом на просьбу бота (✗, 👎, «Доработать»): права и актуальность — снова, текст уже не пустой. */
export async function replyButton(ctx: ActContext, d: ButtonData, presser: Presser, text: string): Promise<Outcome> {
  try {
    switch (d.op) {
      case "rf": {
        const t = topicIn(ctx, d.id);
        if (!t || t.kind !== "case" || t.status !== "retest") return stale;
        if (!canRetest(presser, t)) return denied;
        changed(ctx, () => retestCase({ db: ctx.db, board: ctx.board }, t.id, presser.key, { ok: false, what: text }, time(ctx)));
        return { toast: "Отмечено: не работает.", mark: mark(ctx, presser, "✗ Не работает", text) };
      }
      case "p-":
        return castVote(ctx, presser, d.id, -1, text);
      case "cr": {
        const t = topicIn(ctx, d.id);
        if (!t || t.kind !== "discussion" || t.status !== "conclusion") return stale;
        if (!canConclude(presser, t)) return denied;
        changed(ctx, () => ({ topic: reworkDiscussion(ctx.db, t.id, { comment: text, actor: presser.key, time: time(ctx) }) }));
        return { toast: "Вывод отправлен на доработку.", mark: mark(ctx, presser, "✏️ На доработку", text) };
      }
      default:
        return stale;
    }
  } catch (err) {
    return { toast: `Не вышло: ${err instanceof Error ? err.message : String(err)}` };
  }
}
