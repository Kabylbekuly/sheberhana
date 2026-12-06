import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, MessageSquarePlusIcon, SendIcon, SparklesIcon, XIcon } from "lucide-react";
import type { ReadinessKey } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { notifyError } from "@/components/app";
import { ChatFeed, TurnProgress } from "@/components/chat";
import { createChat, listProjectOverview, postChatMessage, qk } from "../../api.ts";
import { useCanWrite } from "../../auth/viewer.ts";
import { putMessage, useConversation } from "../../pages/conversation/use-conversation.ts";
import { assistantMessage, pageOf, pageTitle, suggestionsFor, type AssistantPage, type Suggestion } from "./context.ts";

/** Чат помощника проекта помнится до закрытия вкладки: разговор идёт дальше со страницы на страницу. */
const KEY = (pid: number) => `sheberhana.assistant.${pid}`;

function loadChat(pid: number): number | null {
  try {
    const v = Number(sessionStorage.getItem(KEY(pid)));
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function saveChat(pid: number, id: number | null): void {
  try {
    if (id === null) sessionStorage.removeItem(KEY(pid));
    else sessionStorage.setItem(KEY(pid), String(id));
  } catch {
    // без хранилища разговор живёт до перезагрузки
  }
}

/** Лента разговора с помощником: те же сообщения и ход модели, что в чате проекта. */
function Thread({ pid, chatId }: { pid: number; chatId: number }) {
  const c = useConversation(pid, chatId, true);
  const running = c.turn.data?.state === "running";
  return (
    <ChatFeed
      className="min-h-0 flex-1"
      projectId={pid}
      messages={c.messages}
      agents={c.agents.data ?? []}
      loading={c.chat.isPending || c.feed.isPending}
      error={c.chat.isError ? c.chat.error : c.feed.isError ? c.feed.error : undefined}
      onRetry={() => void (c.chat.isError ? c.chat.refetch() : c.feed.refetch())}
      hasMore={c.feed.hasNextPage}
      loadingEarlier={c.feed.isFetchingNextPage}
      onLoadEarlier={() => void c.feed.fetchNextPage()}
      emptyDescription={t("Спросите помощника — ответит основная модель проекта.")}
      footer={
        c.turn.data && (running || c.turn.data.queued > 0) ? <TurnProgress turn={c.turn.data} steps={c.steps} text={c.text} /> : undefined
      }
    />
  );
}

/**
 * Помощник на страницах проекта: круглая кнопка в правом нижнем углу; по нажатию — панель с подсказками по открытой
 * странице, полем вопроса и разговором. Вопрос уходит в чат проекта «Помощник» вместе со строкой о том, где владелец.
 */
export function AssistantBar({ pid, pathname }: { pid: number; pathname: string }) {
  const page = pageOf(pathname, pid);
  const canWrite = useCanWrite(pid);
  if (page === null || !canWrite) return null;
  return <Bar key={pid} pid={pid} pathname={pathname} page={page} />;
}

function Bar({ pid, pathname, page }: { pid: number; pathname: string; page: AssistantPage }) {
  const client = useQueryClient();
  const [chatId, setChatId] = useState<number | null>(() => loadChat(pid));
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  const overview = useQuery({ queryKey: qk.projectOverview(false), queryFn: () => listProjectOverview(false) });
  const readiness = overview.data?.find((p) => p.id === pid)?.readiness;
  const openKeys: ReadinessKey[] = readiness ? readiness.items.filter((i) => !i.done).map((i) => i.key) : [];
  const suggestions = suggestionsFor(page, openKeys);

  // ушли на другую страницу — подсказки другие, развёрнутый разговор остаётся
  useEffect(() => setText(""), [page]);

  const ask = useMutation({
    mutationFn: async (words: string) => {
      let id = chatId;
      if (id === null) {
        const chat = await createChat(pid, { title: t("Помощник: {page}", { page: pageTitle(page) }) });
        id = chat.id;
        void client.invalidateQueries({ queryKey: ["chats", pid, "list"] });
      }
      const message = await postChatMessage(pid, id, assistantMessage({ page, pathname, open: openKeys, text: words }));
      return { id, message };
    },
    onSuccess: ({ id, message }) => {
      if (id !== chatId) {
        setChatId(id);
        saveChat(pid, id);
      }
      putMessage(client, pid, id, message);
      setText("");
      setOpen(true);
    },
    onError: (e) => notifyError(e, t("Помощник не получил вопрос")),
  });

  const send = (words: string) => {
    if (words.trim() === "" || ask.isPending) return;
    ask.mutate(words);
  };

  const pick = (s: Suggestion) => {
    if (s.fill) {
      setText(s.prompt);
      requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
      return;
    }
    send(s.prompt);
  };

  const fresh = () => {
    setChatId(null);
    saveChat(pid, null);
    input.current?.focus();
  };

  // открыли панель — курсор в поле; Esc закрывает её и возвращает фокус на кнопку
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => toggle.current?.focus());
  };

  return (
    <div data-slot="assistant" data-page={page} className="pointer-events-none fixed right-4 bottom-4 z-40 flex flex-col items-end gap-3">
      {open ? (
        <section
          id={`assistant-panel-${pid}`}
          aria-label={t("Помощник")}
          data-part="assistant-panel"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close();
            }
          }}
          className={cn(
            "pointer-events-auto flex w-[min(26rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl",
            chatId !== null && "h-[min(36rem,calc(100svh-6rem))]",
          )}
        >
          <header className="flex items-center gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
            <SparklesIcon className="size-4 text-primary" aria-hidden="true" />
            <span className="text-sm font-medium text-foreground">{t("Помощник")}</span>
            <span className="truncate">· {pageTitle(page)}</span>
            <span className="ml-auto flex items-center gap-0.5">
              {chatId !== null ? (
                <>
                  <Button asChild variant="ghost" size="icon-sm" title={t("Открыть чат")}>
                    <Link to={`/p/${pid}/c/${chatId}`} aria-label={t("Открыть чат")} className="text-muted-foreground! no-underline">
                      <ExternalLinkIcon aria-hidden="true" />
                    </Link>
                  </Button>
                  <Button type="button" variant="ghost" size="icon-sm" title={t("Новый разговор")} aria-label={t("Новый разговор")} onClick={fresh}>
                    <MessageSquarePlusIcon aria-hidden="true" />
                  </Button>
                </>
              ) : null}
              <Button type="button" variant="ghost" size="icon-sm" title={t("Свернуть помощника")} aria-label={t("Свернуть помощника")} onClick={close}>
                <XIcon aria-hidden="true" />
              </Button>
            </span>
          </header>

          {chatId !== null ? <Thread pid={pid} chatId={chatId} /> : null}

          <div className="flex flex-col gap-2 border-t border-border p-3 first:border-t-0">
            {suggestions.length > 0 ? (
              <div className="flex flex-wrap gap-1.5" data-part="assistant-suggestions">
                {suggestions.map((s) => (
                  <button
                    key={s.label}
                    type="button"
                    disabled={ask.isPending}
                    onClick={() => pick(s)}
                    className="rounded-full border border-primary/40 bg-primary/10 px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:border-primary hover:bg-primary/20 disabled:opacity-50"
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            ) : null}
            <form
              className="flex items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                send(text);
              }}
            >
              <label htmlFor={`assistant-input-${pid}`} className="sr-only">
                {t("Вопрос помощнику")}
              </label>
              <textarea
                id={`assistant-input-${pid}`}
                ref={input}
                rows={text.includes("\n") ? 4 : 2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send(text);
                  }
                }}
                placeholder={t("Спросить помощника про «{page}»…", { page: pageTitle(page) })}
                className={cn(
                  "min-h-9 flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none",
                  "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
                )}
              />
              <Button type="submit" size="icon" aria-label={t("Отправить помощнику")} disabled={text.trim() === "" || ask.isPending}>
                <SendIcon aria-hidden="true" />
              </Button>
            </form>
          </div>
        </section>
      ) : null}

      <Button
        ref={toggle}
        type="button"
        size="icon"
        aria-label={open ? t("Свернуть помощника") : t("Помощник")}
        title={t("Помощник")}
        aria-expanded={open}
        aria-controls={open ? `assistant-panel-${pid}` : undefined}
        onClick={() => (open ? close() : setOpen(true))}
        className="pointer-events-auto size-12 rounded-full shadow-lg [&_svg]:size-5!"
      >
        {open ? <XIcon aria-hidden="true" /> : <SparklesIcon aria-hidden="true" />}
      </Button>
    </div>
  );
}
