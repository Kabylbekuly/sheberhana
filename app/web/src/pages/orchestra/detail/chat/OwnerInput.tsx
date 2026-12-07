import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { XIcon } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OrchestraDetail, OrchestraMessage, OrchestraRole, OwnerMessageInput } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { InlineError, isMac } from "@/components/app";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { qk, sendOrchestraMessage } from "../../../../api.ts";
import { Avatar } from "./ChatMessage.tsx";
import { authorTitle, mentionAt, mentionedRoles, snippet, suggestRoles } from "./chat-rules.ts";

export type OwnerInputProps = {
  detail: OrchestraDetail;
  /** Открытые блокирующие вопросы владельцу — плашкой над полем. */
  questions: readonly OrchestraMessage[];
  /** Сообщение ушло (лента прокручивается вниз). */
  onSent?: () => void;
};

/** Плашка открытого блокирующего вопроса с кнопкой «Ответить». */
function QuestionBar({
  question,
  roles,
  active,
  onReply,
}: {
  question: OrchestraMessage;
  roles: readonly OrchestraRole[];
  active: boolean;
  onReply: () => void;
}) {
  return (
    <li
      data-part="open-question"
      data-id={question.id}
      className="flex items-start gap-2 rounded-md border border-warning/60 bg-warning/10 px-2 py-1.5 text-xs"
    >
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="font-semibold">{t("{author} ждёт ответа:", { author: authorTitle(question.author, roles) })}</span> {snippet(question.text, 160)}
      </span>
      <Button size="sm" variant={active ? "secondary" : "outline"} disabled={active} onClick={onReply}>
        {active ? t("Отвечаете") : t("Ответить")}
      </Button>
    </li>
  );
}

/**
 * Поле владельца: текст всем или ролям через `@роль` (подсказка по `@`: стрелки, Enter, Esc),
 * ответ на блокирующий вопрос (`reply_to`), отправка кнопкой или Ctrl/Cmd+Enter.
 */
export function OwnerInput({ detail, questions, onSent }: OwnerInputProps) {
  const qc = useQueryClient();
  const id = detail.orchestra.id;
  const { roles } = detail;
  const fieldId = useId();
  const listId = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [replyId, setReplyId] = useState<number | null>(null);
  const [menu, setMenu] = useState({ index: 0, closedAt: -1 });

  const reply = replyId === null ? undefined : detail.messages.find((m) => m.id === replyId);
  const mention = mentionAt(text, caret);
  const options = mention && mention.start !== menu.closedAt ? suggestRoles(mention.query, roles) : [];
  const open = options.length > 0;
  const active = open ? Math.min(menu.index, options.length - 1) : -1;
  const to = mentionedRoles(text, roles);

  const send = useMutation({
    mutationFn: (body: OwnerMessageInput) => sendOrchestraMessage(id, body),
    onSuccess: (m) => {
      // сразу в ленту последней сборки; событие `orchestra.message` всё равно перечитает деталь
      qc.setQueryData<OrchestraDetail>(qk.orchestra(id), (old) =>
        old && !old.messages.some((x) => x.id === m.id) ? { ...old, messages: [...old.messages, m] } : old,
      );
      void qc.invalidateQueries({ queryKey: ["orchestra", id] });
      setText("");
      setCaret(0);
      setReplyId(null);
      onSent?.();
    },
  });

  const submit = () => {
    const body = text.trim();
    if (!body || send.isPending) return;
    send.mutate({ text: body, to, ...(reply ? { reply_to: reply.id } : {}) });
  };

  const pick = (role: OrchestraRole) => {
    if (!mention) return;
    const insert = `@${role.key} `;
    const next = text.slice(0, mention.start) + insert + text.slice(caret);
    const pos = mention.start + insert.length;
    setText(next);
    setCaret(pos);
    setMenu({ index: 0, closedAt: -1 });
    pendingCaret.current = pos;
  };

  // курсор после вставленного `@ключ ` — сразу после рендера с новым текстом
  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    if (pos === null) return;
    pendingCaret.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(pos, pos);
  }, [text]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
      return;
    }
    if (!open) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setMenu((s) => ({ ...s, index: (active + step + options.length) % options.length }));
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pick(options[active]!);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setMenu({ index: 0, closedAt: mention!.start });
    }
  };

  const sync = (el: HTMLTextAreaElement) => setCaret(el.selectionStart ?? el.value.length);
  const hotkey = isMac() ? "⌘+Enter" : "Ctrl+Enter";

  return (
    <div data-part="owner-input" className="flex flex-col gap-2">
      {questions.length > 0 ? (
        <ul aria-label={t("Вопросы владельцу")} className="m-0 flex list-none flex-col gap-1 p-0">
          {questions.map((q) => (
            <QuestionBar
              key={q.id}
              question={q}
              roles={roles}
              active={q.id === replyId}
              onReply={() => {
                setReplyId(q.id);
                ref.current?.focus();
              }}
            />
          ))}
        </ul>
      ) : null}

      {reply ? (
        <div data-part="replying" className="flex items-center gap-2 border-l-2 border-warning pl-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {t("Ответ {author}: {text}", { author: authorTitle(reply.author, roles), text: snippet(reply.text) })}
          </span>
          <Button size="sm" variant="ghost" aria-label={t("Отменить ответ")} onClick={() => setReplyId(null)}>
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      <div className="relative">
        <label htmlFor={fieldId} className="sr-only">
          {t("Сообщение в чат")}
        </label>
        <Textarea
          id={fieldId}
          ref={ref}
          value={text}
          rows={3}
          placeholder={t("Написать всем или @роли…")}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
          aria-invalid={send.isError || undefined}
          className="max-h-48"
          onChange={(e) => {
            setText(e.target.value);
            sync(e.target);
            // Esc закрывает подсказку для этого `@`; стёрли его — следующий `@` снова с подсказкой
            const v = e.target.value;
            setMenu((s) => ({ index: 0, closedAt: v[s.closedAt] === "@" ? s.closedAt : -1 }));
          }}
          onSelect={(e) => sync(e.currentTarget)}
          onKeyDown={onKeyDown}
          onBlur={() => setMenu((s) => (mention ? { index: 0, closedAt: mention.start } : s))}
          onFocus={() => setMenu({ index: 0, closedAt: -1 })}
        />
        {open ? (
          <ul
            id={listId}
            role="listbox"
            aria-label={t("Роли")}
            className="absolute bottom-full left-0 z-10 mb-1 max-h-56 w-full list-none overflow-auto rounded-md border border-border bg-popover p-1 shadow-md"
          >
            {options.map((r, i) => (
              <li
                key={r.key}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm",
                  i === active && "bg-accent text-accent-foreground",
                )}
                // mousedown, чтобы поле не потеряло фокус раньше выбора
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(r);
                }}
              >
                <Avatar author={r.key} roles={roles} className="size-5 text-[9px]" />
                <span className="min-w-0 truncate">{r.title}</span>
                <span className="ml-auto font-mono text-xs text-muted-foreground">@{r.key}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <InlineError error={send.error} title={t("Сообщение не отправлено")} />

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span data-part="recipients" className="min-w-0 flex-1 truncate">
          {t("Кому: {recipients}", { recipients: to.length === 0 ? t("всем") : to.map((k) => `@${k}`).join(", ") })}
        </span>
        <span className="hidden sm:inline">{hotkey}</span>
        <Button
          size="sm"
          disabled={!text.trim() || send.isPending}
          aria-busy={send.isPending || undefined}
          onClick={submit}
        >
          {reply ? t("Отправить ответ") : t("Отправить")}
        </Button>
      </div>
    </div>
  );
}
