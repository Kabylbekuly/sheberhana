import { useQuery } from "@tanstack/react-query";
import { getMe, isOwnerActor, qk } from "../../api.ts";

/**
 * Владелец ли открыл сайт (`GET /api/me`): от этого зависят вкладки владельца («Люди») в «Настройках» и в палитре.
 * Пока ответа нет или он с ошибкой — не владелец: человеку со своим входом лишнее не мелькает.
 * `enabled = false` — не спрашивать (палитра закрыта); ответ из кеша при этом всё равно используется.
 */
export function useIsOwner(enabled = true): boolean {
  const me = useQuery({ queryKey: qk.me(), queryFn: getMe, enabled, staleTime: 5 * 60_000 });
  return isOwnerActor(me.data);
}
