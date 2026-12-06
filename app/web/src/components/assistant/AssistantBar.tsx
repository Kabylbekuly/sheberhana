import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, ExternalLinkIcon, MessageSquarePlusIcon, SendIcon, SparklesIcon } from "lucide-react";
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
 * Помощник внизу страниц проекта: подсказки по открытой странице и поле «Спросить помощника».
 * Вопрос уходит в чат проекта «Помощник» вместе со строкой о том, где владелец; ответ — тут же, в развёрнутой панели.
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
    setOpen(false);
    input.current?.focus();
  };

  return (
    <section
      aria-label={t("Помощник")}
      data-slot="assistant"
      data-page={page}
      className="shrink-0 border-t border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80"
    >
      {open && chatId !== null ? (
        <div data-part="assistant-panel" className="mx-auto flex h-[min(28rem,55svh)] w-full max-w-3xl flex-col border-b border-border">
          <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground">
            <SparklesIcon className="size-3.5 text-primary" aria-hidden="true" />
            <span className="font-medium text-foreground">{t("Помощник")}</span>
            <span className="ml-auto flex items-center gap-1">
              <Button asChild variant="ghost" size="sm" className="h-7 text-xs">
                <Link to={`/p/${pid}/c/${chatId}`} className="text-muted-foreground! no-underline">
                  <ExternalLinkIcon aria-hidden="true" />
                  {t("Открыть чат")}
                </Link>
              </Button>
              <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={fresh}>
                <MessageSquarePlusIcon aria-hidden="true" />
                {t("Новый разговор")}
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t("Свернуть помощника")} onClick={() => setOpen(false)}>
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            </span>
          </div>
          <Thread pid={pid} chatId={chatId} />
        </div>
      ) : null}

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 py-2">
        {suggestions.length > 0 || (!open && chatId !== null) ? (
          <div className="flex flex-wrap items-center gap-1.5" data-part="assistant-suggestions">
            <SparklesIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            {suggestions.map((s) => (
              <button
                key={s.label}
                type="button"
                disabled={ask.isPending}
                onClick={() => pick(s)}
                className="rounded-full border border-border px-2.5 py-0.5 text-xs text-foreground transition-colors hover:border-primary hover:bg-primary/10 disabled:opacity-50"
              >
                {s.label}
              </button>
            ))}
            {!open && chatId !== null ? (
              <button
                type="button"
                onClick={() => setOpen(true)}
                className="ml-auto text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                {t("Показать разговор")}
              </button>
            ) : null}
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
            rows={text.includes("\n") ? 4 : 1}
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
  );
}
