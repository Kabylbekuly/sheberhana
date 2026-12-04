import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { SendHorizontalIcon, SquareIcon } from "lucide-react";
import { CHAT_TEXT_MAX, chatModelLabel, roleShortTitle, type Agent } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { InlineError } from "@/components/app";
import { formatAgentOption } from "./labels.ts";

/** Роль чата для подсказки `@`: ключ, название («Маркетинг / Growth») и модель (если известна). */
export interface MentionRole {
  role_key: string;
  title: string;
  model?: string;
}

const MENTION_CHAR = /[\p{L}\p{N}_-]/u;

/**
 * Упоминание, которое набирают у курсора: `@` в начале текста или после не-буквы и после него только буквы,
 * цифры, `_` и `-` до курсора. Возвращает позицию `@` и набранное после него (в нижнем регистре) или null.
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  let i = Math.min(caret, text.length) - 1;
  while (i >= 0 && text[i] !== "@" && MENTION_CHAR.test(text[i]!)) i--;
  if (i < 0 || text[i] !== "@") return null;
  if (i > 0 && MENTION_CHAR.test(text[i - 1]!)) return null;
  return { start: i, query: text.slice(i + 1, caret).toLowerCase() };
}

/** Что вставит выбор роли: короткое название в нижнем регистре — `@архитектор`. */
const mentionName = (r: MentionRole) => roleShortTitle(r.title).toLowerCase();

export interface ChatComposerProps {
  /** Отправка сообщения (без пробелов по краям). Возврат `false` или отклонённый промис оставляют текст в поле. */
  onSend: (text: string) => void | boolean | Promise<void | boolean>;
  /** Идёт ли ход модели (показывает кнопку «Остановить»). */
  running?: boolean;
  /** Прервать текущий ход модели. */
  onStop?: () => void;
  /** Идёт ли отправка сообщения. */
  sending?: boolean;
  /** Идёт ли остановка хода. */
  stopping?: boolean;
  /** Агенты проекта (в список попадают активные без `archived_at`). */
  agents?: readonly Agent[];
  /** Выбранный агент основной модели (`null` — не выбран). */
  agentId?: number | null;
  /** Смена основной модели. */
  onAgentChange?: (agentId: number) => void;
  /** Временно отключить выбор модели (например, во время сохранения). */
  agentSelectDisabled?: boolean;
  /** Отключить ввод (например, чат в архиве). */
  disabled?: boolean;
  /** Подсказка при `disabled` (по умолчанию «Чат в архиве»). */
  disabledHint?: string;
  /** Подсказка в пустом поле ввода. */
  placeholder?: string;
  /** Ошибка отправки или смены модели. */
  error?: unknown;
  /** Начальный текст в поле. */
  defaultValue?: string;
  /** Роли чата для подсказки `@` (SPR-60): ввод `@` показывает список, выбор вставляет `@<роль> `. */
  roles?: readonly MentionRole[];
  className?: string;
}

/**
 * Поле ввода чата: Enter отправляет, Shift+Enter добавляет перенос строки,
 * пустой текст не отправляется; выбор основной модели, «Отправить», «Остановить» во время хода
 * и подсказка «Чат в архиве» при `disabled`. С `roles` ввод `@` показывает роли чата: стрелки выбирают,
 * Enter/Tab или клик вставляют `@<короткое название> `, Esc закрывает подсказку.
 */
export function ChatComposer({
  onSend,
  running = false,
  onStop,
  sending = false,
  stopping = false,
  agents = [],
  agentId = null,
  onAgentChange,
  agentSelectDisabled = false,
  disabled = false,
  disabledHint = t("Чат в архиве"),
  placeholder = t("Напишите сообщение… (Enter — отправить, Shift+Enter — новая строка)"),
  error,
  defaultValue = "",
  roles = [],
  className,
}: ChatComposerProps) {
  const fieldId = useId();
  const selectId = useId();
  const listId = useId();
  const [text, setText] = useState(defaultValue);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(defaultValue.length);
  /** Позиция `@`, подсказку у которой закрыли Esc: у этого упоминания она больше не открывается. */
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  /** Куда поставить курсор после вставки упоминания (после перерисовки поля). */
  const pendingCaret = useRef<number | null>(null);

  const mention = roles.length > 0 && !disabled ? mentionAt(text, caret) : null;
  // ролей в чате не больше CHAT_ROLES_MAX — фильтр дешёвый, без мемо
  const options = mention
    ? roles.filter((r) => mentionName(r).startsWith(mention.query) || r.role_key.toLowerCase().startsWith(mention.query))
    : [];
  const open = mention !== null && options.length > 0 && dismissed !== mention.start;
  const activeIndex = open ? Math.min(active, options.length - 1) : 0;

  useLayoutEffect(() => {
    const at = pendingCaret.current;
    const el = fieldRef.current;
    if (at === null || !el) return;
    pendingCaret.current = null;
    el.focus();
    el.setSelectionRange(at, at);
  }, [text]);

  function trackCaret(el: HTMLTextAreaElement) {
    setCaret(el.selectionStart ?? el.value.length);
  }

  function pick(r: MentionRole) {
    if (!mention) return;
    const insert = `@${mentionName(r)} `;
    const next = text.slice(0, mention.start) + insert + text.slice(caret);
    const at = mention.start + insert.length;
    pendingCaret.current = at;
    setText(next.slice(0, CHAT_TEXT_MAX));
    setCaret(at);
    setActive(0);
  }

  const visibleAgents = useMemo(() => {
    const active = agents.filter((a) => !a.archived_at);
    if (agentId != null && !active.some((a) => a.id === agentId)) {
      const current = agents.find((a) => a.id === agentId);
      if (current) active.push(current);
    }
    return active;
  }, [agents, agentId]);

  const trimmed = text.trim();
  const canSend = !disabled && !sending && trimmed.length > 0;

  function submit() {
    if (!canSend) return;
    try {
      const result = onSend(trimmed);
      if (result instanceof Promise) {
        result.then(
          (ok) => {
            if (ok !== false) setText("");
          },
          () => {
            // при ошибке текст остаётся в поле, чтобы пользователь не потерял написанное
          },
        );
      } else if (result !== false) {
        setText("");
      }
    } catch {
      // текст остаётся в поле
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (open && !e.nativeEvent.isComposing) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + step + options.length) % options.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const r = options[activeIndex];
        if (r) pick(r);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(mention?.start ?? null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div
      data-slot="chat-composer"
      data-disabled={disabled ? "true" : undefined}
      className={cn("flex flex-col gap-2 border-t border-border bg-background/80 p-3", className)}
    >
      {disabled ? (
        <p data-part="disabled-hint" className="m-0 text-xs text-muted-foreground">
          {disabledHint}
        </p>
      ) : null}

      <InlineError error={error} />

      <div className="relative">
        <label htmlFor={fieldId} className="sr-only">
          {t("Сообщение")}
        </label>
        {open ? (
          <ul
            id={listId}
            role="listbox"
            aria-label={t("Роли чата")}
            data-part="mention-list"
            className="absolute bottom-full left-0 z-20 mb-1 min-w-56 overflow-hidden rounded-md border border-border bg-popover p-1 text-xs shadow-md"
          >
            {options.map((r, i) => (
              <li
                key={r.role_key}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                data-role={r.role_key}
                className={cn(
                  "flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5",
                  i === activeIndex && "bg-accent text-accent-foreground",
                )}
                // mousedown, а не click: поле ввода не теряет фокус и курсор
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(r);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="font-medium">@{mentionName(r)}</span>
                <span className="text-muted-foreground">
                  {roleShortTitle(r.title)}
                  {r.model ? ` · ${chatModelLabel(r.model)}` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <Textarea
          ref={fieldRef}
          id={fieldId}
          value={text}
          rows={3}
          maxLength={CHAT_TEXT_MAX}
          disabled={disabled}
          placeholder={disabled ? disabledHint : placeholder}
          className="max-h-56 resize-y"
          aria-autocomplete={roles.length > 0 ? "list" : undefined}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            trackCaret(e.target);
            setActive(0);
          }}
          onSelect={(e) => trackCaret(e.currentTarget)}
          onKeyUp={(e) => {
            if (e.key.startsWith("Arrow") && !open) trackCaret(e.currentTarget);
          }}
          onBlur={() => setDismissed(mention?.start ?? null)}
          onFocus={() => setDismissed(null)}
          onKeyDown={onKeyDown}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {visibleAgents.length > 0 ? (
            <>
              <label htmlFor={selectId} className="sr-only">
                {t("Основная модель")}
              </label>
              <NativeSelect
                id={selectId}
                size="sm"
                aria-label={t("Основная модель")}
                className="max-w-[280px] text-xs"
                value={agentId != null ? String(agentId) : ""}
                disabled={disabled || agentSelectDisabled || !onAgentChange}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  if (Number.isInteger(next) && next > 0) onAgentChange?.(next);
                }}
              >
                {agentId == null ? (
                  <NativeSelectOption value="" disabled>
                    {t("Выберите модель")}
                  </NativeSelectOption>
                ) : null}
                {visibleAgents.map((a) => (
                  <NativeSelectOption key={a.id} value={String(a.id)}>
                    {formatAgentOption(a)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </>
          ) : onAgentChange ? (
            <span data-part="no-agents" className="text-xs text-muted-foreground">
              {t("Нет активных агентов")}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {running ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={stopping || !onStop}
              aria-busy={stopping || undefined}
              onClick={() => onStop?.()}
            >
              <SquareIcon aria-hidden="true" className="size-3.5" />
              {t("Остановить")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={!canSend}
            aria-busy={sending || undefined}
            onClick={submit}
          >
            <SendHorizontalIcon aria-hidden="true" className="size-3.5" />
            {t("Отправить")}
          </Button>
        </div>
      </div>
    </div>
  );
}
