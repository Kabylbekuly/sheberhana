import type { ProjectMemberRole, User } from "@sheberhana/shared";
import { t } from "@/i18n";
import type { UserSession } from "../../api.ts";

// Подписи страницы «Люди» (SPR-46, docs/TEAM-CHAT.md «Участники и роли»).

/** Список людей. */
export const PEOPLE_URL = "/people";
/** Карточка человека. */
export const personUrl = (id: number) => `${PEOPLE_URL}/${id}`;

/** Роль в проекте: управляет, работает, только смотрит. */
export const PROJECT_ROLE_LABEL: Record<ProjectMemberRole, string> = {
  owner: t("владелец проекта"),
  member: t("участник"),
  viewer: t("наблюдатель"),
};

/** Роли в проекте по порядку для выбора. */
export const PROJECT_ROLES: ProjectMemberRole[] = ["member", "viewer", "owner"];

/** Telegram человека: `@username`, привязан без имени — «привязан», иначе «не привязан». */
export function telegramText(u: Pick<User, "telegram_user_id" | "telegram_username">): string {
  if (u.telegram_username) return `@${u.telegram_username}`;
  return u.telegram_user_id !== null ? t("привязан") : t("не привязан");
}

/** Последнее время на сайте по действующим сессиям (самое позднее `last_seen`); сессий нет — `null`. */
export function lastSeen(sessions: readonly UserSession[]): string | null {
  let best: string | null = null;
  for (const s of sessions) if (best === null || s.last_seen > best) best = s.last_seen;
  return best;
}
