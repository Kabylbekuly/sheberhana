import { useCallback, useMemo, useSyncExternalStore } from "react";
import { ReturnCommentSchema } from "@sheberhana/shared";
import type { ReturnComment } from "@sheberhana/shared";

/**
 * Неотправленные замечания владельца к задаче — черновик возврата. Живёт в браузере (`localStorage`), а не в базе:
 * до отправки нужен только владельцу на этом сайте, уходит одним запросом «Вернуть с замечанием».
 */
export interface ReturnDraft {
  text: string;
  comments: ReturnComment[];
}

/** Место замечания: файл, сторона и номер строки. В одном месте — одно замечание. */
export type CommentSpot = Pick<ReturnComment, "path" | "line" | "side">;

const PREFIX = "sheberhana.return-drafts.";
/** Своё событие окна: `storage` приходит только в другие вкладки, а компоненты этой узнают об изменении отсюда. */
const EVENT = "sheberhana:return-drafts";
const EMPTY: ReturnDraft = { text: "", comments: [] };

export const draftsKey = (pid: number, id: string): string => `${PREFIX}${pid}.${id}`;

export const sameSpot = (a: CommentSpot, b: CommentSpot): boolean =>
  a.path === b.path && a.side === b.side && a.line === b.line;

export const isEmptyDraft = (d: ReturnDraft): boolean => d.text.trim() === "" && d.comments.length === 0;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Разобрать сохранённое: битый JSON или не тот вид — пустой черновик, негодные замечания отбрасываются. */
function parse(raw: string | null): ReturnDraft {
  if (!raw) return EMPTY;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return EMPTY;
    const o = v as { text?: unknown; comments?: unknown };
    const comments: ReturnComment[] = [];
    for (const c of Array.isArray(o.comments) ? o.comments : []) {
      const r = ReturnCommentSchema.safeParse(c);
      if (r.success && !comments.some((x) => sameSpot(x, r.data))) comments.push(r.data);
    }
    return { text: typeof o.text === "string" ? o.text : "", comments };
  } catch {
    return EMPTY;
  }
}

function announce(key: string): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: key }));
}

export function loadDrafts(pid: number, id: string): ReturnDraft {
  return parse(read(draftsKey(pid, id)));
}

/** Сохранить черновик; пустой — запись удаляется. */
export function saveDrafts(pid: number, id: string, draft: ReturnDraft): void {
  const key = draftsKey(pid, id);
  try {
    if (isEmptyDraft(draft)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ text: draft.text, comments: draft.comments }));
  } catch {
    // хранилище недоступно или переполнено — черновик не сохранён, страница работает дальше
  }
  announce(key);
}

export function clearDrafts(pid: number, id: string): void {
  saveDrafts(pid, id, EMPTY);
}

function subscribe(key: string, onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === key) onChange();
  };
  const onLocal = (e: Event) => {
    if ((e as CustomEvent<string>).detail === key) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EVENT, onLocal);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(EVENT, onLocal);
  };
}

export interface ReturnDrafts {
  draft: ReturnDraft;
  /** Общее замечание. */
  setText: (text: string) => void;
  /** Добавить замечание к строке или заменить уже стоящее там; пустой текст — удалить. */
  setComment: (comment: ReturnComment) => void;
  removeComment: (spot: CommentSpot) => void;
  clear: () => void;
}

/** Черновик возврата задачи: один на все компоненты и вкладки браузера, переживает перезагрузку. */
export function useReturnDrafts(pid: number, id: string): ReturnDrafts {
  const key = draftsKey(pid, id);
  const raw = useSyncExternalStore(
    useCallback((onChange: () => void) => subscribe(key, onChange), [key]),
    () => read(key),
    () => null,
  );
  const draft = useMemo(() => parse(raw), [raw]);

  return useMemo<ReturnDrafts>(() => {
    // правка — от свежего состояния хранилища, а не от отрисованного: вкладки не затирают замечания друг друга
    const update = (fn: (d: ReturnDraft) => ReturnDraft) => saveDrafts(pid, id, fn(loadDrafts(pid, id)));
    const without = (d: ReturnDraft, spot: CommentSpot) => d.comments.filter((c) => !sameSpot(c, spot));
    return {
      draft,
      setText: (text) => update((d) => ({ ...d, text })),
      setComment: (comment) =>
        update((d) => ({
          ...d,
          comments: comment.text.trim() === "" ? without(d, comment) : [...without(d, comment), comment],
        })),
      removeComment: (spot) => update((d) => ({ ...d, comments: without(d, spot) })),
      clear: () => clearDrafts(pid, id),
    };
  }, [draft, pid, id]);
}
