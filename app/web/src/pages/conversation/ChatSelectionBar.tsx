import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ListTreeIcon, SquareCheckBigIcon, XIcon } from "lucide-react";
import { CHAT_EXCERPT_MAX, CHAT_SELECTION_MAX, type ChatSelection } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { notifyError } from "@/components/app";
import { t } from "@/i18n";
import { chatsKeys, postChatSelection } from "../../api/chats.ts";

/** Отрывок текста, выделенный внутри одного сообщения ленты. */
export interface ChatExcerpt {
  id: number;
  text: string;
}

/** Сообщения, из которых берут отрывок: обычные и ответы ролей на критику (SPR-60). */
const MESSAGE = 'li[data-part="message"][data-kind="message"], li[data-part="message"][data-kind="critique"]';

/**
 * Выделенный текст внутри одного обычного сообщения ленты или ответа роли (не системного и не карточки) или null.
 * Выделение через несколько сообщений или вне `root` не считается.
 */
export function readExcerpt(root: HTMLElement | null): ChatExcerpt | null {
  if (!root) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const owner = (n: Node | null) => (n instanceof Element ? n : (n?.parentElement ?? null))?.closest<HTMLElement>(MESSAGE) ?? null;
  const a = owner(sel.anchorNode);
  if (!a || a !== owner(sel.focusNode) || !root.contains(a)) return null;
  const id = Number(a.dataset.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  return { id, text: text.slice(0, CHAT_EXCERPT_MAX) };
}

/** Состояние выделения в ленте: режим флажков, выделенные сообщения и отрывок текста. */
export function useChatSelection() {
  const [active, setActive] = useState(false);
  const [ids, setIds] = useState<ReadonlySet<number>>(() => new Set());
  const [excerpt, setExcerpt] = useState<ChatExcerpt | null>(null);

  const toggle = (id: number) => {
    setIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    // сообщение с отрывком сняли — отрывок уходит вместе с ним
    setExcerpt((prev) => (prev?.id === id ? null : prev));
  };

  /** Выделили текст в сообщении: включаем режим и отмечаем сообщение само. */
  const takeText = (x: ChatExcerpt) => {
    setActive(true);
    setIds((prev) => (prev.has(x.id) ? prev : new Set(prev).add(x.id)));
    setExcerpt(x);
  };

  const clear = () => {
    setActive(false);
    setIds(new Set());
    setExcerpt(null);
  };

  return { active, start: () => setActive(true), ids, excerpt, toggle, takeText, clear };
}

export type ChatSelectionState = ReturnType<typeof useChatSelection>;

/** Панель действий под лентой: «Создать задачу», «Создать план», «Снять выделение». */
export function ChatSelectionBar({ pid, chatId, selection }: { pid: number; chatId: number; selection: ChatSelectionState }) {
  const client = useQueryClient();
  const create = useMutation({
    mutationFn: (body: ChatSelection) => postChatSelection(pid, chatId, body),
    onSuccess: () => {
      selection.clear();
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // выделение в браузере — не главное, связь уже создана
      }
      void client.invalidateQueries({ queryKey: chatsKeys.chatLinks(pid, chatId) });
    },
    onError: (e, body) => notifyError(e, body.mode === "plan" ? t("План не создан") : t("Задача не создана")),
  });

  if (!selection.active) return null;
  const count = selection.ids.size;
  const tooMany = count > CHAT_SELECTION_MAX;
  const busy = create.isPending;

  const submit = (mode: ChatSelection["mode"]) => {
    if (busy || count === 0 || tooMany) return;
    const body: ChatSelection = { message_ids: [...selection.ids].sort((a, b) => a - b), mode };
    if (selection.excerpt && selection.ids.has(selection.excerpt.id)) body.excerpt = selection.excerpt.text;
    create.mutate(body);
  };

  return (
    <div
      role="toolbar"
      aria-label={t("Выделение")}
      data-slot="chat-selection"
      className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-card px-3 py-2 text-xs"
    >
      {count === 0 ? (
        <span className="text-muted-foreground">{t("Отметьте сообщения флажками или выделите текст в ответе.")}</span>
      ) : (
        <>
          <span data-part="selection-count" className="font-medium">
            {t("Выделено: {count}", { count })}
          </span>
          {selection.excerpt ? (
            <span data-part="selection-excerpt" className="min-w-0 max-w-full flex-1 basis-40 truncate text-muted-foreground" title={selection.excerpt.text}>
              {t("«{text}»", { text: selection.excerpt.text })}
            </span>
          ) : null}
          {tooMany ? <span className="text-destructive">{t("не больше {n}", { n: CHAT_SELECTION_MAX })}</span> : null}
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy || tooMany} aria-busy={busy || undefined} onClick={() => submit("task")}>
              {busy && create.variables?.mode === "task" ? (
                <Spinner aria-hidden="true" role="presentation" className="size-3.5" />
              ) : (
                <SquareCheckBigIcon aria-hidden="true" />
              )}
              {t("Создать задачу")}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy || tooMany} onClick={() => submit("plan")}>
              {busy && create.variables?.mode === "plan" ? (
                <Spinner aria-hidden="true" role="presentation" className="size-3.5" />
              ) : (
                <ListTreeIcon aria-hidden="true" />
              )}
              {t("Создать план")}
            </Button>
          </span>
        </>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={selection.clear}
        className={count === 0 ? "ml-auto" : undefined}
      >
        <XIcon aria-hidden="true" />
        {count === 0 ? t("Готово") : t("Снять выделение")}
      </Button>
    </div>
  );
}
