// Общее для карточек ленты чата (SPR-59): вид карточек одним запросом на чат, рамка карточки, ссылка на задачу панелью.
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ChatLinkTask, ChatLinksView } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { chatsKeys, getChatLinks } from "../../../api/chats.ts";
import { useTaskPanelState } from "../../../pages/task/panel-navigation.tsx";

/** Где живёт карточка: проект и чат. */
export interface CardScope {
  pid: number;
  chatId: number;
}

/** Живое состояние всех карточек чата — один запрос на чат, общий для карточек ленты. */
export function useChatLinks({ pid, chatId }: CardScope) {
  return useQuery({ queryKey: chatsKeys.chatLinks(pid, chatId), queryFn: () => getChatLinks(pid, chatId) });
}

/** Перечитать вид карточек чата (после нажатия; событие chat.cards придёт тоже). */
export function useRefreshLinks({ pid, chatId }: CardScope): () => void {
  const client = useQueryClient();
  return () => void client.invalidateQueries({ queryKey: chatsKeys.chatLinks(pid, chatId) });
}

/** Поправить вид карточек в кэше сразу, не дожидаясь перечитывания. */
export function patchLinks(client: QueryClient, { pid, chatId }: CardScope, fn: (v: ChatLinksView) => ChatLinksView): void {
  client.setQueryData<ChatLinksView>(chatsKeys.chatLinks(pid, chatId), (old) => (old ? fn(old) : old));
}

/** Задача по id среди задач связей и задач планов чата. */
export function findTask(view: ChatLinksView | undefined, id: string): ChatLinkTask | null {
  if (!view) return null;
  for (const l of view.links) {
    if (l.task?.id === id) return l.task;
    const t = l.plan?.tasks.find((x) => x.id === id);
    if (t) return t;
  }
  return null;
}

/** Рамка карточки: заголовок-подпись, содержимое, кнопки. */
export function CardFrame({
  kind,
  label,
  icon,
  children,
  className,
}: {
  kind: string;
  label: ReactNode;
  icon?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="chat-card"
      data-card={kind}
      className={cn("flex flex-col gap-2 rounded-lg border border-primary/30 bg-card px-3 py-2.5 text-ui", className)}
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {icon}
        {label}
      </div>
      {children}
    </div>
  );
}

/** Ссылка на задачу: открывается панелью поверх текущей страницы (чат, документ). */
export function TaskLink({
  pid,
  id,
  children,
  className,
  title,
}: {
  pid: number;
  id: string;
  children?: ReactNode;
  className?: string;
  title?: string;
}) {
  const state = useTaskPanelState();
  const url = `/p/${pid}/tasks/${encodeURIComponent(id)}`;
  return (
    <Link
      to={url}
      state={state(url)}
      title={title}
      data-panel-task
      className={cn("min-w-0 underline-offset-4 hover:underline", className)}
    >
      {children ?? id}
    </Link>
  );
}
