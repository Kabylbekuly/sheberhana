import { useEffect, useId, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";

import { cn } from "@/lib/utils";
import { TextAreaField } from "@/components/app";
import { t } from "@/i18n";
import { getKbTree, listAgents, listTasks, qk, searchKb } from "../../../api.ts";

/** Сколько вариантов показывать. */
const MAX_ITEMS = 8;
/** Пауза перед запросом поиска, мс. */
const DELAY = 150;

export interface Suggestion {
  key: string;
  /** Что вставить между `[[` и `]]`. */
  insert: string;
  /** Подпись в списке. */
  title: string;
  /** Пояснение: вид цели. */
  hint: string;
}

/** Открытая `[[` перед кареткой: откуда начинается и что уже набрано; null — подсказка не нужна. */
export function openLink(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /\[\[([^[\]\n|]*)$/.exec(before);
  return m ? { start: m.index, query: m[1]! } : null;
}

/** Текст после вставки: `[[запрос…` → `[[цель]]`, уже стоящие после каретки `]]` не дублируются. Возвращает текст и позицию каретки. */
export function insertLink(text: string, caret: number, start: number, insert: string): { text: string; caret: number } {
  const after = text.slice(caret);
  const rest = after.startsWith("]]") ? after.slice(2) : after;
  const head = `${text.slice(0, start)}[[${insert}]]`;
  return { text: head + rest, caret: head.length };
}

function useSuggestions(pid: number, query: string, active: boolean): Suggestion[] {
  const [q, setQ] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setQ(query), DELAY);
    return () => clearTimeout(timer);
  }, [query]);
  const agentMode = query.startsWith("@");
  const taskMode = /^spr/i.test(query);
  const search = useQuery({
    queryKey: qk.kbSearch(pid, q.trim()),
    queryFn: () => searchKb(pid, q.trim()),
    enabled: active && !agentMode && !taskMode && q.trim() !== "",
  });
  const tree = useQuery({ queryKey: qk.kbTree(pid), queryFn: () => getKbTree(pid), enabled: active && !agentMode && !taskMode });
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid), enabled: active && taskMode });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: () => listAgents(), enabled: active && agentMode });

  if (!active) return [];
  if (agentMode) {
    const needle = query.slice(1).trim().toLowerCase();
    return (agents.data ?? [])
      .filter((a) => a.name.toLowerCase().includes(needle))
      .slice(0, MAX_ITEMS)
      .map((a) => ({ key: `a${a.id}`, insert: `@${a.name}`, title: `@${a.name}`, hint: t("агент · {role}", { role: a.role }) }));
  }
  if (taskMode) {
    const needle = query.trim().toLowerCase();
    return (tasks.data ?? [])
      .filter((task) => task.id.toLowerCase().includes(needle))
      .slice(0, MAX_ITEMS)
      .map((task) => ({ key: `t${task.id}`, insert: task.id, title: task.id, hint: t("задача · {title}", { title: task.title }) }));
  }
  if (query.trim() === "") {
    return (tree.data?.pages ?? [])
      .slice(0, MAX_ITEMS)
      .map((p) => ({ key: `p${p.id}`, insert: p.title, title: p.title, hint: t("страница") }));
  }
  return (search.data ?? [])
    .slice(0, MAX_ITEMS)
    .map((r) => ({ key: `p${r.page_id}`, insert: r.title, title: r.title, hint: t("страница") }));
}

export interface LinkTextAreaProps {
  pid: number;
  label: string;
  value: string;
  onValueChange: (v: string) => void;
  rows?: number;
  className?: string;
}

/** Поле текста страницы: при вводе `[[` — выпадающая подсказка (страницы, `SPR-…`, `@агенты`). */
export function LinkTextArea({ pid, label, value, onValueChange, rows, className }: LinkTextAreaProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const pendingCaret = useRef<number | null>(null);

  const open = openLink(value, caret);
  const active = open !== null && dismissed !== open.start;
  const items = useSuggestions(pid, open?.query ?? "", active);
  const shown = active && items.length > 0;
  const current = Math.min(index, Math.max(items.length - 1, 0));

  useEffect(() => {
    if (pendingCaret.current !== null && ref.current) {
      ref.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  });

  function sync(el: HTMLTextAreaElement) {
    setCaret(el.selectionStart);
  }

  function pick(s: Suggestion) {
    if (!open) return;
    const r = insertLink(value, caret, open.start, s.insert);
    pendingCaret.current = r.caret;
    setCaret(r.caret);
    setIndex(0);
    onValueChange(r.text);
    ref.current?.focus();
  }

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    setIndex(0);
    setDismissed(null);
    sync(e.target);
    onValueChange(e.target.value);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!shown) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setIndex((current + d + items.length) % items.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      pick(items[current]!);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (open) setDismissed(open.start);
    }
  }

  return (
    <div className="relative">
      <TextAreaField
        ref={ref}
        label={label}
        mono
        className={className}
        rows={rows}
        value={value}
        role="combobox"
        aria-expanded={shown}
        aria-controls={shown ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={shown ? `${listId}-${current}` : undefined}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => {
          if (e.key.startsWith("Arrow") && !shown) sync(e.currentTarget);
        }}
        onClick={(e) => sync(e.currentTarget)}
        onBlur={() => setDismissed(open?.start ?? null)}
      />
      {shown ? (
        <ul
          id={listId}
          role="listbox"
          aria-label={t("Подсказка ссылок")}
          className="absolute top-16 left-3 z-20 m-0 flex max-h-64 w-[min(24rem,calc(100%-1.5rem))] list-none flex-col overflow-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
        >
          {items.map((s, i) => (
            <li
              key={s.key}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
              className={cn("flex cursor-pointer flex-col rounded-sm px-2 py-1 text-sm", i === current && "bg-accent")}
            >
              <span className="truncate">{s.title}</span>
              <span className="truncate text-xs text-muted-foreground">{s.hint}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
