import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { MessageSquareIcon, XIcon } from "lucide-react";
import { WORK_DOC_DRAFT_OVER, type DocVariant } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { AreaBadge, InlineError, PriorityBadge } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { plural, t, tNodes } from "@/i18n";
import { quoteOf, type SuggestEntry, type SuggestHandle } from "./useSuggest.ts";

function tasksWord(n: number): string {
  return `${n} ${plural(n, "задача", "задачи", "задач")}`;
}

function kindLabel(v: DocVariant): string {
  if (v.kind === "clarify") return t("Уточнить");
  if (v.kind === "append") return v.task_id ? t("Дописать к {id}", { id: v.task_id }) : t("Дописать к задаче");
  return t("Задача");
}

function waitingLabel(entry: SuggestEntry): string {
  if (entry.choosing) return t("создаю задачу");
  if (entry.status === "ready") return t("варианты готовы");
  if (entry.status === "error") return t("варианты не получены");
  return t("техлид думает");
}

/** Цитата куска в кавычках языка интерфейса. */
function quoted(text: string): string {
  return t("«{quote}»", { quote: quoteOf(text) });
}

function ReadyAction({ entry, reopen }: { entry: SuggestEntry; reopen: SuggestHandle["reopen"] }) {
  const [highlight, setHighlight] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setHighlight(false), 2000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className={cn(
      "flex min-w-0 flex-wrap items-center gap-2 rounded-md p-1 animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none transition-shadow motion-reduce:transition-none",
      highlight && "ring-2 ring-primary",
    )}>
      <Button type="button" size="sm" variant="outline"
        aria-label={t("Показать варианты для «{quote}»", { quote: quoteOf(entry.text) })}
        onClick={() => reopen(entry.key)}>
        {t("Показать варианты")}
      </Button>
      <span className="min-w-0 break-words">{quoted(entry.text)}</span>
    </div>
  );
}

function Variant({
  variant,
  index,
  selected,
  busy,
  onPick,
  onHover,
}: {
  variant: DocVariant;
  index: number;
  selected: boolean;
  busy: boolean;
  onPick: () => void;
  onHover: () => void;
}) {
  const draft = variant.kind !== "clarify" && (variant.tasks ?? 1) > WORK_DOC_DRAFT_OVER;
  const text = variant.kind === "clarify" ? (variant.question ?? variant.summary) : variant.summary;
  return (
    <div
      id={`doc-suggest-option-${index}`}
      role="option"
      aria-selected={selected}
      aria-disabled={busy || undefined}
      data-kind={variant.kind}
      onClick={busy ? undefined : onPick}
      onMouseMove={onHover}
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-md px-2 py-1.5",
        selected && "bg-accent text-accent-foreground",
        busy && "cursor-progress opacity-70",
      )}
    >
      <Kbd className="mt-0.5 shrink-0">{index + 1}</Kbd>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-xs text-muted-foreground">{kindLabel(variant)}</span>
          <span className="min-w-0 text-sm font-medium break-words">{variant.title}</span>
          {variant.area ? <AreaBadge area={variant.area} /> : null}
          {variant.priority ? <PriorityBadge priority={variant.priority} /> : null}
          {variant.estimate_min !== undefined ? (
            <span className="text-xs text-muted-foreground">{t("{n} мин", { n: variant.estimate_min })}</span>
          ) : null}
          {variant.tasks !== undefined && variant.tasks > 1 ? (
            <span className="text-xs text-muted-foreground">{tasksWord(variant.tasks)}</span>
          ) : null}
        </div>
        {text ? <p className="m-0 text-xs break-words text-muted-foreground">{text}</p> : null}
        {draft ? <p className="m-0 text-xs text-warning">{t("уйдёт черновиком на утверждение")}</p> : null}
      </div>
    </div>
  );
}

/**
 * Панель ⌘K снизу документа: цитата абзаца, варианты техлида (1–3 — выбрать сразу, ↑↓ — двигать,
 * Enter — выбрать, Esc — закрыть) и кнопки «Показать варианты» для закрытых готовых запросов.
 */
export function SuggestPanel({
  suggest,
  onDiscuss,
  discussBusy = false,
}: {
  suggest: SuggestHandle;
  /** «Обсудить в чате» для абзаца открытого запроса; не задан — кнопки нет (человеку со своим входом). */
  onDiscuss?: (entry: SuggestEntry) => void;
  discussBusy?: boolean;
}) {
  const { open, waiting, active, hint } = suggest;
  if (!open && waiting.length === 0 && hint === null) return null;

  const onListKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!open || open.status !== "ready" || e.metaKey || e.ctrlKey || e.altKey) return;
    const count = open.variants.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (open.choosing) return;
      suggest.setActive((active + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
    } else if (e.key === "Enter") {
      e.preventDefault();
      suggest.choose(active);
    } else if (/^[1-9]$/.test(e.key)) {
      const index = Number(e.key) - 1;
      if (index >= count) return;
      e.preventDefault();
      suggest.choose(index);
    }
  };

  const onPanelKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    suggest.close();
  };

  return (
    <div className="sticky bottom-2 z-10 flex flex-col gap-2">
      {hint !== null ? (
        <p
          role="status"
          data-slot="doc-suggest-hint"
          className="m-0 self-start rounded-md border bg-popover px-3 py-1.5 text-xs text-muted-foreground shadow-sm"
        >
          {hint}
        </p>
      ) : null}

      {waiting.length > 0 ? (
        <ul data-slot="doc-suggest-waiting" aria-label={t("Запросы техлиду")} className="m-0 flex list-none flex-col gap-1 p-0">
          {waiting.map((entry) => (
            <li
              key={entry.key}
              data-status={entry.status}
              className="flex items-center gap-1 self-start rounded-md border bg-popover text-xs shadow-sm"
            >
              {entry.status === "ready" && !entry.choosing ? <ReadyAction entry={entry} reopen={suggest.reopen} /> : <button
                type="button"
                onClick={() => suggest.reopen(entry.key)}
                className={cn(
                  "flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                  entry.status === "ready" ? "text-foreground" : "text-muted-foreground",
                  entry.status === "error" && "text-destructive",
                )}
              >
                {entry.status === "pending" || entry.choosing ? <Spinner className="size-3" aria-hidden="true" /> : null}
                <span className="min-w-0 break-words">
                  {waitingLabel(entry)}: {quoted(entry.text)}
                </span>
              </button>}
              {entry.choosing ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6"
                  aria-label={t("Убрать варианты")}
                  onClick={() => suggest.dismiss(entry.key)}
                >
                  <XIcon aria-hidden="true" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {open ? (
        <section
          data-slot="doc-suggest"
          aria-label={t("Варианты техлида")}
          onKeyDown={onPanelKey}
          className="flex flex-col gap-2 rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg"
        >
          <div className="flex items-start justify-between gap-2">
            <p className="m-0 min-w-0 text-xs break-words text-muted-foreground">
              {tNodes("Техлид о куске: {quote}", {
                quote: <span key="quote" className="text-foreground">{quoted(open.text)}</span>,
              })}
            </p>
            <div className="flex shrink-0 items-center gap-1">
              {onDiscuss ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  title={t("Новый чат проекта с этим абзацем в поле ввода")}
                  disabled={discussBusy || open.paraText.trim() === ""}
                  aria-busy={discussBusy || undefined}
                  onClick={() => onDiscuss(open)}
                >
                  {discussBusy ? <Spinner className="size-3" aria-hidden="true" /> : <MessageSquareIcon aria-hidden="true" />}
                  {t("Обсудить в чате")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-6 shrink-0"
                aria-label={t("Закрыть варианты")}
                onClick={suggest.close}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </div>
          </div>

          {open.status === "pending" ? (
            <p role="status" className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" />
              <span>{t("техлид думает… можно писать дальше — варианты не пропадут")}</span>
            </p>
          ) : open.status === "error" ? (
            <div className="flex flex-col items-start gap-2">
              <InlineError error={open.error} title={t("Варианты не получены")} />
              <Button type="button" variant="outline" size="sm" onClick={suggest.retry}>
                {t("Повторить")}
              </Button>
            </div>
          ) : (
            <>
              <div
                ref={suggest.listRef}
                role="listbox"
                tabIndex={0}
                aria-label={t("Варианты")}
                aria-activedescendant={`doc-suggest-option-${active}`}
                aria-busy={open.choosing || undefined}
                onKeyDown={onListKey}
                className="flex flex-col gap-0.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {open.variants.map((variant, i) => (
                  <Variant
                    key={i}
                    variant={variant}
                    index={i}
                    selected={i === active}
                    busy={open.choosing}
                    onPick={() => suggest.choose(i)}
                    onHover={() => {
                      if (!open.choosing && i !== active) suggest.setActive(i);
                    }}
                  />
                ))}
              </div>
              {open.choosing ? (
                <p role="status" className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner className="size-3" aria-hidden="true" />
                  <span>{t("создаю задачу…")}</span>
                </p>
              ) : null}
              {open.chooseError !== null ? <InlineError error={open.chooseError} title={t("Задача не создана")} /> : null}
              <p className="m-0 text-xs text-muted-foreground">
                {t("Перейти к вариантам: ⌘/Ctrl+K или ⌘/Ctrl+Enter в том же абзаце, либо Tab.")}
              </p>
              <p className="m-0 text-xs text-muted-foreground">
                {tNodes("{first}–{last} сразу · {arrows} выбрать · {enter} создать · {esc} закрыть", {
                  first: <Kbd key="first">1</Kbd>,
                  last: <Kbd key="last">{open.variants.length}</Kbd>,
                  arrows: <Kbd key="arrows">↑↓</Kbd>,
                  enter: <Kbd key="enter">Enter</Kbd>,
                  esc: <Kbd key="esc">Esc</Kbd>,
                })}
              </p>
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
