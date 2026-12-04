import { useQuery } from "@tanstack/react-query";
import { OWNER_DEFAULT_NAME, OWNER_USER_ID } from "@sheberhana/shared";
import type { ProjectMember } from "@sheberhana/shared";
import { t } from "@/i18n";
import { canAssign, listAssignees, qk } from "../../../api.ts";

// Люди для задач человека (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-WEB-HUMAN_ASSIGN): кому назначить и как
// подписать назначенного. Список — участники проекта (только владелец видит его целиком); не загрузился —
// подпись «человек №id», назначать нельзя.

export interface Person {
  user_id: number;
  name: string;
}

/** Кому можно назначить: участники проекта (owner/member) и владелец сервиса, без повторов. */
export function assignable(members: readonly ProjectMember[]): Person[] {
  const out: Person[] = members.filter(canAssign).map((m) => ({ user_id: m.user_id, name: m.name }));
  if (!out.some((p) => p.user_id === OWNER_USER_ID)) out.unshift({ user_id: OWNER_USER_ID, name: t(OWNER_DEFAULT_NAME) });
  return out;
}

/** Подпись человека по id: имя из списка или «человек №id». */
export function personName(people: readonly { user_id: number; name: string }[] | undefined, id: number): string {
  return people?.find((p) => p.user_id === id)?.name ?? (id === OWNER_USER_ID ? t(OWNER_DEFAULT_NAME) : t("человек №{id}", { id }));
}

/** Участники проекта для назначения; `enabled` — запрашивать ли (только когда нужен человек). */
export function useAssignees(pid: number, enabled = true) {
  return useQuery({ queryKey: qk.assignees(pid), queryFn: () => listAssignees(pid), enabled, retry: false, staleTime: 60_000 });
}

/** Значение списка «Исполнитель»: пусто — не назначена. */
export const NOBODY = "";

export function personOptions(people: readonly Person[]): { value: string; label: string }[] {
  return [{ value: NOBODY, label: t("не назначена") }, ...people.map((p) => ({ value: String(p.user_id), label: p.name }))];
}
