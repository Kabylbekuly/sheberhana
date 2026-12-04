import { OWNER_USER_ID } from "@sheberhana/shared";
import type { MemberRole, ProposalView, RoomMemberView, RoomTopic } from "@sheberhana/shared";
import { t } from "@/i18n";
import { canWriteIn, isPerson, type Viewer } from "../../auth/viewer.ts";
import type { CaseActionKind } from "../../api/rooms.ts";
import { caseActions } from "./labels.ts";

// Права действий в чате (SPR-50-WEB-ROOM_ACTOR) — зеркалят проверки сервиса (server/src/api/rooms*.ts
// и auth/permissions.ts): скрытие кнопок — удобство, окончательно всегда проверяет сервис (403).

/**
 * Владелец (токен, телефон, user_id = 1) или ещё не получен /api/me (владельцу интерфейс не мигает).
 * Если /api/me ответил ошибкой (`owner` с `me: null`) или вход истёк, кто открыл сайт — неизвестно:
 * владельческие кнопки (Telegram, состав участников, вывод чужой темы) не показываем, иначе человек
 * получил бы 403 на каждое нажатие.
 */
export function isRoomOwner(v: Viewer): boolean {
  switch (v.kind) {
    case "pending":
      return true;
    case "signed-out":
      return false;
    case "owner":
      return v.me !== null;
    case "person":
      return v.me.actor.user_id === OWNER_USER_ID;
  }
}

/** Ключи, которыми вошедший может быть подписан в комнате: `user:<id>` и его имя (темы из Telegram); владелец — `"owner"`. */
export function viewerActorKeys(v: Viewer): Set<string> {
  if (isRoomOwner(v)) return new Set(["owner"]);
  const keys = new Set<string>();
  if (isPerson(v)) {
    const uid = v.me.actor.user_id ?? v.me.user?.id;
    if (uid !== undefined) keys.add(`user:${uid}`);
    if (v.me.user?.name) keys.add(v.me.user.name);
    if (v.me.actor.name) keys.add(v.me.actor.name);
  }
  return keys;
}

/** Есть ли у вошедшего указанная роль среди участников-людей комнаты. */
export function hasRoomRole(v: Viewer, members: readonly RoomMemberView[], role: MemberRole): boolean {
  if (isRoomOwner(v)) return true;
  const keys = viewerActorKeys(v);
  return members.some((m) => m.kind === "human" && m.role === role && keys.has(m.name));
}

/** Может ли вошедший принимать, дорабатывать и снимать обсуждение: участник-автор темы или владелец. */
export function canConcludeTopic(v: Viewer, pid: number, topic: Pick<RoomTopic, "author">): boolean {
  if (!canWriteIn(v, pid)) return false;
  if (isRoomOwner(v)) return true;
  return viewerActorKeys(v).has(topic.author);
}

/** Может ли вошедший давать перепроверку ✓/✗: автор обращения, тестировщик комнаты или владелец (и не наблюдатель). */
export function canRetestTopic(
  v: Viewer,
  pid: number,
  topic: Pick<RoomTopic, "author">,
  members: readonly RoomMemberView[],
): boolean {
  if (!canWriteIn(v, pid)) return false;
  if (isRoomOwner(v)) return true;
  if (viewerActorKeys(v).has(topic.author)) return true;
  return hasRoomRole(v, members, "tester");
}

/** Действия обращения, доступные вошедшему: наблюдателю — пусто, перепроверка — только автору, тестировщику и владельцу. */
export function allowedCaseActions(
  v: Viewer,
  pid: number,
  topic: Pick<RoomTopic, "kind" | "status" | "author">,
  members: readonly RoomMemberView[],
): CaseActionKind[] {
  if (!canWriteIn(v, pid)) return [];
  const actions = caseActions(topic);
  if (topic.status !== "retest" || canRetestTopic(v, pid, topic, members)) return actions;
  return actions.filter((a) => a !== "retest_ok" && a !== "retest_fail");
}

/** Голос вошедшего за предложение (`owner` или `user:<id>` / имя человека); не голосовал — `null`. */
export function viewerVote(p: ProposalView, v: Viewer): 1 | -1 | null {
  const keys = viewerActorKeys(v);
  return p.votes.find((vote) => keys.has(vote.voter))?.value ?? null;
}

/** Имя ключа автора/ведущего в карточке темы и возражениях: `owner` → «владелец», свой `user:<id>` → имя вошедшего. */
export function displayActor(key: string, v: Viewer): string {
  if (key === "owner") return t("владелец");
  if (isPerson(v)) {
    const uid = v.me.actor.user_id ?? v.me.user?.id;
    if (uid !== undefined && key === `user:${uid}`) return v.me.user?.name || v.me.actor.name;
  }
  return key;
}
