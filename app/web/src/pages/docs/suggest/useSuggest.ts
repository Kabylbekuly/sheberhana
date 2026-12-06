import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { WORK_DOC_BEFORE_MAX, WORK_DOC_EXCERPT_MAX, type DocVariant } from "@sheberhana/shared";

import { errorText, isMac } from "@/components/app";
import { t } from "@/i18n";
import { chooseDocVariant, qk, suggestDoc } from "../../../api.ts";
import type { DocEditorHandle } from "../editor/useDocEditor.ts";
import { paragraphAt, paragraphTexts, paragraphs, selectionParas } from "../text/anchors.ts";

/** Сколько держится подсказка под текстом («наблюдатель только читает»), мс. */
export const SUGGEST_HINT_MS = 4000;

/** Сколько знаков абзаца показываем в цитате панели. */
const QUOTE_MAX = 60;

export type SuggestStatus = "pending" | "ready" | "error";

/** Запрос вариантов техлида по одному абзацу (или выделению). */
export interface SuggestEntry {
  /** «номер абзаца + текст» — один запрос на один и тот же кусок. */
  key: string;
  /** Абзац, к которому встанет якорь: последний из задетых. */
  para: number;
  /** Текст, ушедший техлиду. */
  text: string;
  /** Текст абзаца `para` на момент запроса — по нему абзац находится, если номера сдвинулись. */
  paraText: string;
  before: string;
  status: SuggestStatus;
  variants: DocVariant[];
  error: string | null;
  choosing: boolean;
  chooseError: string | null;
}

export interface SuggestHandle {
  /** Запрос, открытый в панели; `null` — панель закрыта. */
  open: SuggestEntry | null;
  /** Остальные запросы: думают, готовы или упали — строками под панелью. */
  waiting: SuggestEntry[];
  active: number;
  setActive: (index: number) => void;
  hint: string | null;
  listRef: RefObject<HTMLDivElement | null>;
  /** Обработчик клавиш вокруг textarea: mod+K, mod+Enter, Esc. */
  onKeyDown: (e: ReactKeyboardEvent) => void;
  choose: (index: number) => void;
  suggestHere: () => void;
  quickTask: () => void;
  appendTo: (taskId: string, title: string) => void;
  close: () => void;
  reopen: (key: string) => void;
  retry: () => void;
  dismiss: (key: string) => void;
}

/** Начало абзаца одной строкой — для цитаты в панели. */
export function quoteOf(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX).trimEnd()}…` : line;
}

/** Кусок под ⌘K: выделение (целыми абзацами) или абзац под курсором, и текст выше него. */
export function excerptAt(
  text: string,
  selStart: number,
  selEnd: number,
): { para: number; text: string; paraText: string; before: string } | null {
  const { paras, excerpt } = selectionParas(text, selStart, selEnd);
  if (paras.length === 0 || excerpt.trim() === "") return null;
  const spans = paragraphs(text);
  const first = spans[paras[0]!]!;
  const para = paras[paras.length - 1]!;
  const last = spans[para]!;
  const before = text.slice(Math.max(0, first.start - WORK_DOC_BEFORE_MAX), first.start).trimEnd();
  return { para, text: excerpt, paraText: text.slice(last.start, last.end), before };
}

/**
 * Где сейчас абзац запроса: пока ждали ответ, выше могли дописать абзацы. Ищем абзац с тем же текстом,
 * ближайший к прежнему номеру; не нашли (абзац переписан) — прежний номер в пределах текста.
 */
export function locatePara(text: string, entry: Pick<SuggestEntry, "para" | "paraText">): number {
  const texts = paragraphTexts(text);
  if (texts[entry.para] === entry.paraText) return entry.para;
  let best = -1;
  for (let i = 0; i < texts.length; i++) {
    if (texts[i] !== entry.paraText) continue;
    if (best < 0 || Math.abs(i - entry.para) < Math.abs(best - entry.para)) best = i;
  }
  if (best >= 0) return best;
  return Math.max(0, Math.min(entry.para, texts.length - 1));
}

/**
 * ⌘K в рабочем документе: запросы вариантов техлида идут в фоне по ключу «абзац + текст» и переживают
 * закрытие панели; выбор варианта ставит якорь у абзаца (или вставляет вопрос техлида под ним).
 */
export function useSuggest(pid: number, docId: number, editor: DocEditorHandle): SuggestHandle {
  const qc = useQueryClient();
  const { textareaRef, readOnly, addAnchor, insertAfterPara } = editor;

  const entriesRef = useRef(new Map<string, SuggestEntry>());
  const [, setRev] = useState(0);
  const bump = useCallback(() => setRev((n) => n + 1), []);

  const [openKey, setOpenKeyState] = useState<string | null>(null);
  const openKeyRef = useRef<string | null>(null);
  const setOpenKey = useCallback((key: string | null) => {
    openKeyRef.current = key;
    setOpenKeyState(key);
  }, []);

  const [active, setActive] = useState(0);
  const [hint, setHint] = useState<string | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  /** Ключ запроса, для которого перевод фокуса уже выполнен или подавлен при автораскрытии. */
  const focusedKey = useRef<string | null>(null);
  /** Курсор textarea на момент ухода фокуса в панель. */
  const savedSel = useRef<[number, number] | null>(null);
  /** Курсор, который надо вернуть после ближайшей отрисовки (текст к ней уже обновлён). */
  const restoreSel = useRef<[number, number] | null>(null);

  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  // Другой документ — прежние запросы не нужны: их ответы отбросятся проверкой «запись всё ещё в Map».
  useEffect(() => {
    const entries = entriesRef.current;
    return () => {
      entries.clear();
      openKeyRef.current = null;
      setOpenKeyState(null);
      focusedKey.current = null;
      restoreSel.current = null;
      if (hintTimer.current !== null) clearTimeout(hintTimer.current);
      hintTimer.current = null;
      setHint(null);
    };
  }, [pid, docId]);

  const showHint = useCallback((text: string) => {
    if (hintTimer.current !== null) clearTimeout(hintTimer.current);
    setHint(text);
    hintTimer.current = setTimeout(() => {
      hintTimer.current = null;
      setHint(null);
    }, SUGGEST_HINT_MS);
  }, []);

  const clearHint = useCallback(() => {
    if (hintTimer.current !== null) clearTimeout(hintTimer.current);
    hintTimer.current = null;
    setHint(null);
  }, []);

  const start = useCallback(
    (entry: SuggestEntry) => {
      const entries = entriesRef.current;
      entry.status = "pending";
      entry.error = null;
      entry.chooseError = null;
      entry.variants = [];
      bump();
      suggestDoc(pid, docId, entry.before ? { text: entry.text, before: entry.before } : { text: entry.text }).then(
        (res) => {
          if (entries.get(entry.key) !== entry) return;
          entry.status = "ready";
          entry.variants = res.variants;
          const ta = textareaRef.current;
          if (openKeyRef.current === null && ta && document.activeElement === ta &&
              paragraphAt(ta.value, ta.selectionStart) === locatePara(ta.value, entry)) {
            focusedKey.current = entry.key;
            savedSel.current = [ta.selectionStart, ta.selectionEnd];
            setActive(0);
            setOpenKey(entry.key);
          }
          bump();
        },
        (err: unknown) => {
          if (entries.get(entry.key) !== entry) return;
          entry.status = "error";
          entry.error = errorText(err) ?? t("неизвестная ошибка");
          bump();
        },
      );
    },
    [pid, docId, bump, textareaRef, setOpenKey],
  );

  const currentText = useCallback(() => textareaRef.current?.value ?? "", [textareaRef]);

  /** Закрыть панель; фокус был в панели — вернуть курсор в textarea на прежнее место. */
  const close = useCallback(() => {
    const ta = textareaRef.current;
    if (ta && focusedKey.current !== null && document.activeElement !== ta) {
      restoreSel.current = savedSel.current ?? [ta.selectionStart, ta.selectionEnd];
    }
    focusedKey.current = null;
    setOpenKey(null);
    bump();
  }, [textareaRef, setOpenKey, bump]);

  const openEntry = useCallback(
    (key: string) => {
      focusedKey.current = null;
      if (openKeyRef.current !== key) {
        setActive(0);
      }
      setOpenKey(key);
    },
    [setOpenKey],
  );

  const readExcerpt = useCallback(
    (ta: HTMLTextAreaElement | null, paragraphOnly = false) => {
      if (readOnlyRef.current) {
        showHint(t("наблюдатель только читает"));
        return;
      }
      if (!ta) return;
      const at = excerptAt(ta.value, ta.selectionStart, paragraphOnly ? ta.selectionStart : ta.selectionEnd);
      if (!at) {
        showHint(t("поставьте курсор в абзац — техлид предложит по нему варианты"));
        return;
      }
      if (at.text.trim().length > WORK_DOC_EXCERPT_MAX) {
        showHint(t("кусок длиннее {max} знаков — выделите меньше", { max: WORK_DOC_EXCERPT_MAX }));
        return;
      }
      clearHint();
      return at;
    },
    [showHint, clearHint],
  );

  const trigger = useCallback(
    (ta: HTMLTextAreaElement) => {
      const at = readExcerpt(ta);
      if (!at) return;
      const entries = entriesRef.current;
      const key = `${at.para}\n${at.text}`;
      let entry = entries.get(key);
      if (!entry) {
        // абзац переписали — прежние варианты по нему устарели
        for (const [k, old] of entries) {
          if (old.para === at.para && !old.choosing) entries.delete(k);
        }
        entry = {
          key,
          ...at,
          status: "pending",
          variants: [],
          error: null,
          choosing: false,
          chooseError: null,
        };
        entries.set(key, entry);
        start(entry);
      } else if (entry.status === "error") {
        start(entry);
      }
      openEntry(key);
      bump();
    },
    [readExcerpt, start, openEntry, bump],
  );

  const suggestHere = useCallback(() => {
    const ta = textareaRef.current;
    if (ta) trigger(ta);
  }, [textareaRef, trigger]);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      const ta = textareaRef.current;
      if (!ta || e.target !== ta || e.nativeEvent.isComposing) return;
      if (e.key === "Escape") {
        if (openKeyRef.current === null || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        e.preventDefault();
        close();
        return;
      }
      const mac = isMac();
      const mod = mac ? e.metaKey : e.ctrlKey;
      const other = mac ? e.ctrlKey : e.metaKey;
      if (!mod || other || e.altKey || e.shiftKey) return;
      // code — чтобы ⌘K работал и в русской раскладке, где key = «л»
      const isK = e.key.toLowerCase() === "k" || e.code === "KeyK";
      if (!isK && e.key !== "Enter") return;
      // palette слушает document и пропускает defaultPrevented — палитра команд не откроется
      e.preventDefault();
      trigger(ta);
    },
    [textareaRef, close, trigger],
  );

  const finish = useCallback(
    (entry: SuggestEntry) => {
      entriesRef.current.delete(entry.key);
      if (openKeyRef.current === entry.key) close();
      else bump();
    },
    [close, bump],
  );

  const submitVariant = useCallback(
    (entry: SuggestEntry, variant: DocVariant, direct = false) => {
      const entries = entriesRef.current;

      if (variant.kind === "clarify") {
        const question = (variant.question ?? variant.title).replace(/\s+/g, " ").trim();
        insertAfterPara(locatePara(currentText(), entry), `> Вопрос техлида: ${question}`);
        finish(entry);
        return;
      }

      entry.choosing = true;
      entry.chooseError = null;
      bump();
      chooseDocVariant(pid, docId, { text: entry.text, variant }).then(
        (res) => {
          entry.choosing = false;
          if (entries.get(entry.key) !== entry) return;
          addAnchor(res.anchor, locatePara(currentText(), entry));
          void qc.invalidateQueries({ queryKey: qk.docMargin(pid, docId) });
          finish(entry);
        },
        (err: unknown) => {
          entry.choosing = false;
          if (entries.get(entry.key) !== entry) return;
          entry.chooseError = errorText(err) ?? t("неизвестная ошибка");
          if (direct) {
            showHint(entry.chooseError);
            finish(entry);
          }
          bump();
        },
      );
    },
    [pid, docId, qc, addAnchor, insertAfterPara, currentText, finish, bump, showHint],
  );

  const choose = useCallback((index: number) => {
    const key = openKeyRef.current;
    const entry = key === null ? undefined : entriesRef.current.get(key);
    if (!entry || entry.status !== "ready" || entry.choosing || readOnlyRef.current) return;
    const variant = entry.variants[index];
    if (!variant) return;
    setActive(index);
    submitVariant(entry, variant);
  }, [submitVariant]);

  const directAction = useCallback((taskId?: string, title?: string) => {
    const at = readExcerpt(textareaRef.current, taskId !== undefined);
    if (!at) return;
    const variant: DocVariant = taskId === undefined
      ? { kind: "task", title: (at.text.split("\n").map((line) =>
          line.trim().replace(/^(?:(?:#{1,6}|[-+*]|\d+[.)])\s+)+(?:\[[ xX]\]\s*)?/, "").trim(),
        ).find(Boolean) || "Задача").slice(0, 200), summary: "" }
      : { kind: "append", task_id: taskId, title: title ?? "Задача", summary: "" };
    const key = `direct:${JSON.stringify([at.para, at.text, variant])}`;
    if (entriesRef.current.has(key)) return;
    const entry: SuggestEntry = {
      key, ...at, status: "pending", variants: [], error: null, choosing: false, chooseError: null,
    };
    entriesRef.current.set(key, entry);
    submitVariant(entry, variant, true);
  }, [readExcerpt, textareaRef, submitVariant]);

  const quickTask = useCallback(() => directAction(), [directAction]);
  const appendTo = useCallback((taskId: string, title: string) => directAction(taskId, title), [directAction]);

  const reopen = useCallback(
    (key: string) => {
      const entry = entriesRef.current.get(key);
      if (!entry || (entry.choosing && entry.variants.length === 0)) return;
      openEntry(key);
      bump();
    },
    [openEntry, bump],
  );

  const retry = useCallback(() => {
    const key = openKeyRef.current;
    const entry = key === null ? undefined : entriesRef.current.get(key);
    if (entry && entry.status === "error") start(entry);
  }, [start]);

  const dismiss = useCallback(
    (key: string) => {
      const entry = entriesRef.current.get(key);
      if (!entry || entry.choosing) return;
      finish(entry);
    },
    [finish],
  );

  const open = openKey === null ? null : (entriesRef.current.get(openKey) ?? null);

  // Фокус: вернуть курсор после закрытия; варианты пришли при открытой панели — фокус в список.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (restoreSel.current) {
      const [from, to] = restoreSel.current;
      restoreSel.current = null;
      if (ta) {
        ta.focus();
        const max = ta.value.length;
        ta.setSelectionRange(Math.min(from, max), Math.min(to, max));
      }
      return;
    }
    if (!open || open.status !== "ready" || focusedKey.current === open.key) return;
    const list = listRef.current;
    if (!list) return;
    savedSel.current = ta ? [ta.selectionStart, ta.selectionEnd] : null;
    focusedKey.current = open.key;
    list.focus();
  });

  const waiting: SuggestEntry[] = [];
  for (const entry of entriesRef.current.values()) {
    if (entry.key !== openKey) waiting.push(entry);
  }

  return {
    open,
    waiting,
    active: open ? Math.min(active, Math.max(0, open.variants.length - 1)) : 0,
    setActive,
    hint,
    listRef,
    onKeyDown,
    choose,
    suggestHere,
    quickTask,
    appendTo,
    close,
    reopen,
    retry,
    dismiss,
  };
}
