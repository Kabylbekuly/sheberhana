import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import type { ChatMessage, ChatMessagePage, RunStep } from "@sheberhana/shared";

import { getChat, getChatSettings, getChatTurn, getCritique, listAgents, listChatMessages, listChatRoles, qk } from "../../api.ts";
import { subscribeEvents } from "../../events.ts";

/** Адрес чата проекта. */
export const conversationUrl = (pid: number, id: number) => `/p/${pid}/c/${id}`;

type Feed = InfiniteData<ChatMessagePage, unknown>;

/**
 * Положить сообщение в ленту чата `chatId` (первая страница — самые новые), без дубля по id.
 * Ленты ещё нет в кэше — ничего не делаем: её прочитает запрос.
 */
export function putMessage(client: QueryClient, pid: number, chatId: number, m: ChatMessage): void {
  if (m.chat_id !== chatId) return;
  client.setQueryData<Feed>(qk.chatMessages(pid, chatId), (old) => {
    if (!old || old.pages.length === 0) return old;
    if (old.pages.some((p) => p.items.some((x) => x.id === m.id))) return old;
    const [first, ...rest] = old.pages;
    return { ...old, pages: [{ ...first!, items: [...first!.items, m] }, ...rest] };
  });
}

/** Сообщения всех загруженных страниц от старых к новым, без повторов. */
export function flattenFeed(data: Feed | undefined): ChatMessage[] {
  if (!data) return [];
  const byId = new Map<number, ChatMessage>();
  for (const page of data.pages) for (const m of page.items) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** Живой ход чата: шаги и последний кусок текста. Помнит, к какому чату относится. */
export interface LiveTurn {
  chatId: number;
  runId: number | null;
  steps: RunStep[];
  text: string;
}

const EMPTY_STEPS: RunStep[] = [];

/** Данные страницы чата: карточка, лента, ход, агенты и живые события по сокету. */
export function useConversation(pid: number, id: number, enabled: boolean) {
  const client = useQueryClient();

  const chat = useQuery({ queryKey: qk.chat(pid, id), queryFn: () => getChat(pid, id), enabled });
  const found = enabled && chat.isSuccess;

  const feed = useInfiniteQuery({
    queryKey: qk.chatMessages(pid, id),
    queryFn: ({ pageParam }) => listChatMessages(pid, id, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (p) => p.next_before ?? undefined,
    enabled: found,
  });
  const messages = useMemo(() => flattenFeed(feed.data), [feed.data]);

  const turn = useQuery({ queryKey: qk.chatTurn(pid, id), queryFn: () => getChatTurn(pid, id), enabled: found });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: () => listAgents(), enabled: found });
  const settings = useQuery({ queryKey: qk.chatSettings(pid), queryFn: () => getChatSettings(pid), enabled: found });
  // роли чата и идущая критика (SPR-60): роли сбрасывает chat.changed, критику кладёт chat.critique
  const roles = useQuery({ queryKey: qk.chatRoles(pid, id), queryFn: () => listChatRoles(pid, id), enabled: found });
  const critique = useQuery({ queryKey: qk.chatCritique(pid, id), queryFn: () => getCritique(pid, id), enabled: found });

  const [live, setLive] = useState<LiveTurn | null>(null);

  useEffect(() => {
    if (!enabled) return;
    return subscribeEvents((e) => {
      if (!("chat_id" in e) || e.project_id !== pid) return;
      if (e.type === "chat.message" && e.chat_id === id) {
        putMessage(client, pid, id, e.message);
      } else if (e.type === "chat.step" && e.chat_id === id) {
        setLive((prev) => {
          // шаг null — ход закончился: шаги больше не нужны, ответ придёт сообщением
          if (e.step === null) return null;
          const same = prev && prev.chatId === id && prev.runId === e.run_id ? prev : null;
          return {
            chatId: id,
            runId: e.run_id,
            steps: [...(same?.steps ?? []), e.step],
            text: e.text ?? same?.text ?? "",
          };
        });
      } else if (e.type === "chat.turn" && e.chat_id === id) {
        if (e.state === "idle") setLive(null);
        else setLive((prev) => (prev && prev.chatId === id && prev.runId !== null && e.run_id !== null && prev.runId !== e.run_id ? null : prev));
      }
    });
  }, [client, pid, id, enabled]);

  // шаги чужого чата (переход на другой :id без размонтирования) не показываем
  const mine = live && live.chatId === id ? live : null;

  return {
    chat,
    feed,
    messages,
    turn,
    agents,
    settings,
    roles,
    critique,
    steps: mine?.steps ?? EMPTY_STEPS,
    text: mine?.text ?? "",
  };
}
