/**
 * Перенаправления со страниц, ушедших из меню (SPR-65, этап 5). Код самих страниц пока лежит рядом —
 * удалим отдельной задачей, когда на них не будет обращений; маршрут ведёт сюда.
 */
import { useQuery } from "@tanstack/react-query";
import { Navigate, useParams, useSearchParams } from "react-router";
import { ChatViewSchema } from "@sheberhana/shared";
import { P, list, request } from "../api/client.ts";

const isId = (s: string | undefined): s is string => s !== undefined && /^\d+$/.test(s);

/** Куда ведёт `to`, когда у адреса нет проекта: «Ждёт меня». */
const WAITING = "/";

/** `/p/:pid/...` → доска проекта (в дереве меню у неё чаты проекта). */
export function ToProject() {
  const { pid } = useParams();
  return <Navigate to={isId(pid) ? `/p/${pid}` : WAITING} replace />;
}

/** `/p/:pid/kb/graph` → «Документы» проекта. */
export function ToDocs() {
  const { pid } = useParams();
  return <Navigate to={isId(pid) ? `/p/${pid}/docs` : WAITING} replace />;
}

/** `/today`, `/today/:date` → «Ждёт меня». */
export function ToWaiting() {
  return <Navigate to={WAITING} replace />;
}

/** `/ideas` (`?project=<id>`) → доска проекта с чатами; без проекта — «Ждёт меня». */
export function IdeasToProject() {
  const [search] = useSearchParams();
  const project = search.get("project");
  return <Navigate to={isId(project ?? undefined) ? `/p/${project}` : WAITING} replace />;
}

/** `/p/:pid/chats/:id` → перенесённый чат (`source=idea:<id>`); не найден или сбой — чаты проекта. */
export function IdeaChatRedirect() {
  const { pid, id } = useParams();
  const valid = isId(pid) && isId(id);
  const found = useQuery({
    queryKey: ["legacy-idea-chat", pid, id],
    enabled: valid,
    retry: false,
    queryFn: () =>
      request(list(ChatViewSchema), "GET", `${P(Number(pid))}/chats?source=${encodeURIComponent(`idea:${id}`)}`),
  });
  if (!valid) return <Navigate to={WAITING} replace />;
  if (found.isPending) return <p role="status">Ищем перенесённый чат…</p>;
  const chat = found.data?.[0];
  return <Navigate to={chat ? `/p/${pid}/c/${chat.id}` : `/p/${pid}`} replace />;
}
