import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import { isMac, notifyError } from "@/components/app";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { t } from "@/i18n";
import { replaceRange } from "../editor/format.ts";
import type { DocEditorHandle } from "../editor/useDocEditor.ts";
import type { PlacedLink } from "../margin/useDocMargin.ts";
import type { SuggestHandle } from "../suggest/useSuggest.ts";
import { paragraphs } from "../text/anchors.ts";

export interface ContextTask {
  id: string;
  title: string;
}

export interface ContextSnapshot {
  selStart: number;
  selEnd: number;
  selectedText: string;
  para: number | null;
  hasTaskTarget: boolean;
}

const EMPTY_SNAPSHOT: ContextSnapshot = {
  selStart: 0,
  selEnd: 0,
  selectedText: "",
  para: null,
  hasTaskTarget: false,
};

/** Снимок выделения и абзаца под курсором в момент открытия контекстного меню. */
export function readContextSnapshot(text: string, selStart: number, selEnd: number): ContextSnapshot {
  const from = Math.max(0, Math.min(selStart, selEnd, text.length));
  const to = Math.max(from, Math.min(Math.max(selStart, selEnd), text.length));
  const spans = paragraphs(text);
  if (from < to) {
    const hasTaskTarget = spans.some((p) => p.start < to && p.end > from);
    const paraAtStart = spans.findIndex((p) => p.start <= from && from <= p.end);
    return {
      selStart: from,
      selEnd: to,
      selectedText: text.slice(from, to),
      para: paraAtStart >= 0 ? paraAtStart : null,
      hasTaskTarget,
    };
  }
  const paraIdx = spans.findIndex((p) => p.start <= from && from <= p.end);
  return {
    selStart: from,
    selEnd: to,
    selectedText: "",
    para: paraIdx >= 0 ? paraIdx : null,
    hasTaskTarget: paraIdx >= 0,
  };
}

/** Что уйдёт в «Обсудить в чате»: выделение, а без него — текст абзаца под курсором; пусто — пункт неактивен. */
export function discussTextOf(text: string, snap: Pick<ContextSnapshot, "selectedText" | "para">): string {
  if (snap.selectedText.trim() !== "") return snap.selectedText;
  if (snap.para === null) return "";
  const span = paragraphs(text)[snap.para];
  return span ? text.slice(span.start, span.end) : "";
}

/** Уникальные задачи с `task_id`, привязанные к абзацу `para`. */
export function tasksForPara(placed: readonly PlacedLink[], para: number | null): ContextTask[] {
  if (para === null) return [];
  const seen = new Set<string>();
  const out: ContextTask[] = [];
  for (const item of placed) {
    if (item.para !== para) continue;
    const taskId = item.link.task?.id ?? item.link.task_id;
    if (taskId === null || seen.has(taskId)) continue;
    seen.add(taskId);
    out.push({ id: taskId, title: item.link.task?.title ?? item.link.variant.title ?? "" });
  }
  return out;
}

function restoreTextarea(ta: HTMLTextAreaElement | null, start: number, end: number): void {
  if (!ta) return;
  ta.focus({ preventScroll: true });
  const max = ta.value.length;
  ta.setSelectionRange(Math.min(start, max), Math.min(end, max));
}

function setTextareaSelection(ta: HTMLTextAreaElement | null, start: number, end: number): void {
  if (!ta) return;
  const max = ta.value.length;
  ta.setSelectionRange(Math.min(start, max), Math.min(end, max));
}

/**
 * Куда вставлять текст буфера, когда он наконец прочитан: если текст с момента выбора пункта не менялся —
 * на место выделения из снимка; если менялся — на место текущего выделения поля (старые смещения уже врут).
 */
export function pasteRange(
  ta: Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd">,
  snap: Pick<ContextSnapshot, "selStart" | "selEnd">,
  textBefore: string,
): [number, number] {
  const max = ta.value.length;
  const [a, b] = ta.value === textBefore ? [snap.selStart, snap.selEnd] : [ta.selectionStart, ta.selectionEnd];
  const from = Math.max(0, Math.min(a, b, max));
  const to = Math.max(from, Math.min(Math.max(a, b), max));
  return [from, to];
}

export interface DocContextMenuProps {
  /**
   * Какой документ сейчас в поле (проект и номер). Поле без key переживает смену документа, поэтому
   * отложенная вставка сверяет именно это значение, а не элемент textarea.
   */
  docKey: string;
  editor: Pick<DocEditorHandle, "readOnly" | "setText" | "textareaRef">;
  placed: readonly PlacedLink[];
  suggest: Pick<SuggestHandle, "suggestHere" | "quickTask" | "appendTo" | "listRef">;
  /** «Обсудить в чате»; не задан — пункта нет (человеку со своим входом чаты не открываем). */
  onDiscuss?: (target: { para: number | null; text: string }) => void;
  children: ReactNode;
}

type CloseMode = "restore" | "suggest" | "paste";

/**
 * Контекстное меню по правой кнопке мыши (и Shift+F10 / клавише меню) в тексте документа:
 * действия техлида по абзацу или выделению, дописывание в привязанную задачу и копирование/вставка.
 */
export function DocContextMenu({ docKey, editor, placed, suggest, onDiscuss, children }: DocContextMenuProps) {
  const { readOnly, setText, textareaRef } = editor;
  // Документ, открытый в поле прямо сейчас; null — меню размонтировано (страница ушла или грузит другой документ).
  // textareaRef общий с редактором и после возврата укажет на новое поле, поэтому сверяем по этому ref.
  const docKeyRef = useRef<string | null>(docKey);
  useLayoutEffect(() => {
    docKeyRef.current = docKey;
    return () => {
      docKeyRef.current = null;
    };
  }, [docKey]);
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<ContextSnapshot>(EMPTY_SNAPSHOT);
  // Текст для «Обсудить в чате», снятый вместе со снимком: смещения снимка верны только для текста того момента.
  const [discussText, setDiscussText] = useState("");

  const snapshotRef = useRef<ContextSnapshot>(EMPTY_SNAPSHOT);
  const allowOpenRef = useRef(false);
  const closeModeRef = useRef<CloseMode>("restore");
  const wasOpenRef = useRef(false);

  const captureSnapshot = useCallback(() => {
    const ta = textareaRef.current;
    const next = ta ? readContextSnapshot(ta.value, ta.selectionStart, ta.selectionEnd) : EMPTY_SNAPSHOT;
    snapshotRef.current = next;
    setSnapshot(next);
    setDiscussText(ta ? discussTextOf(ta.value, next) : "");
  }, [textareaRef]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      allowOpenRef.current = e.target === textareaRef.current;
    },
    [textareaRef],
  );

  const onContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      const ta = textareaRef.current;
      if (!ta || e.target !== ta) {
        allowOpenRef.current = false;
        return;
      }
      allowOpenRef.current = true;
      captureSnapshot();
    },
    [textareaRef, captureSnapshot],
  );

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const ta = textareaRef.current;
      if (!ta || e.target !== ta || e.nativeEvent.isComposing) return;
      const isMenuKey =
        e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey);
      if (!isMenuKey) return;
      e.preventDefault();
      const rect = ta.getBoundingClientRect();
      ta.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + 24),
          clientY: Math.round(rect.top + 24),
        }),
      );
    },
    [textareaRef],
  );

  const onOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        if (!allowOpenRef.current) return;
        captureSnapshot();
        closeModeRef.current = "restore";
        setOpen(true);
        return;
      }
      setOpen(false);
    },
    [captureSnapshot],
  );

  // Восстановление фокуса сразу после размонтирования FocusScope меню (до setTimeout(0) Radix).
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!wasOpen || open) return;
    const ta = textareaRef.current;
    const snap = snapshotRef.current;
    if (closeModeRef.current === "suggest") {
      const list = suggest.listRef.current;
      if (list) list.focus();
      else restoreTextarea(ta, snap.selStart, snap.selEnd);
      return;
    }
    if (closeModeRef.current === "paste") {
      // Только фокус: выделение выставил handlePaste, а после вставки курсор ставит replaceRange.
      ta?.focus({ preventScroll: true });
      return;
    }
    restoreTextarea(ta, snap.selStart, snap.selEnd);
  }, [open, textareaRef, suggest.listRef]);

  const onCloseAutoFocus = useCallback(
    (e: Event) => {
      // Отменяем штатный focus(..., { select: true }) Radix, чтобы не выделять весь текст и не сбивать вставку/панель.
      e.preventDefault();
      const ta = textareaRef.current;
      const snap = snapshotRef.current;
      if (closeModeRef.current === "suggest") {
        const list = suggest.listRef.current;
        if (list) list.focus();
        else restoreTextarea(ta, snap.selStart, snap.selEnd);
        return;
      }
      if (closeModeRef.current === "paste") return;
      restoreTextarea(ta, snap.selStart, snap.selEnd);
    },
    [textareaRef, suggest.listRef],
  );

  const handleSuggest = useCallback(() => {
    closeModeRef.current = "suggest";
    const snap = snapshotRef.current;
    setTextareaSelection(textareaRef.current, snap.selStart, snap.selEnd);
    suggest.suggestHere();
  }, [textareaRef, suggest]);

  const handleQuickTask = useCallback(() => {
    closeModeRef.current = "restore";
    const snap = snapshotRef.current;
    setTextareaSelection(textareaRef.current, snap.selStart, snap.selEnd);
    suggest.quickTask();
  }, [textareaRef, suggest]);

  const handleAppend = useCallback(
    (task: ContextTask) => {
      closeModeRef.current = "restore";
      const snap = snapshotRef.current;
      setTextareaSelection(textareaRef.current, snap.selStart, snap.selEnd);
      suggest.appendTo(task.id, task.title || task.id);
    },
    [textareaRef, suggest],
  );

  const handleDiscuss = useCallback(() => {
    closeModeRef.current = "restore";
    if (!onDiscuss || discussText.trim() === "") return;
    onDiscuss({ para: snapshotRef.current.para, text: discussText });
  }, [onDiscuss, discussText]);

  const handleCopy = useCallback(() => {
    closeModeRef.current = "restore";
    const text = snapshotRef.current.selectedText;
    if (!text) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) {
      notifyError(t("Буфер обмена недоступен"), t("Не удалось скопировать"));
      return;
    }
    void clipboard.writeText(text).catch((err: unknown) => {
      notifyError(err, t("Не удалось скопировать"));
    });
  }, []);

  const handlePaste = useCallback(() => {
    if (readOnly) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.readText) {
      closeModeRef.current = "restore";
      notifyError(t("Буфер обмена недоступен"), t("Не удалось вставить"));
      return;
    }
    closeModeRef.current = "paste";
    const snap = snapshotRef.current;
    const textBefore = textareaRef.current?.value ?? "";
    const docBefore = docKey;
    // Выделение меню возвращаем сразу: пока браузер спрашивает разрешение, курсор стоит там, куда ляжет вставка.
    setTextareaSelection(textareaRef.current, snap.selStart, snap.selEnd);
    const fail = (err: unknown) => {
      // Курсор не трогаем: пользователь мог уйти дальше, пока браузер отвечал.
      notifyError(err, t("Не удалось вставить"));
    };
    let reading: Promise<string>;
    try {
      // readText может бросить синхронно (нестандартная реализация) — это та же ошибка буфера.
      reading = Promise.resolve(clipboard.readText());
    } catch (err) {
      closeModeRef.current = "restore";
      fail(err);
      return;
    }
    void reading
      .then((pasted) => {
        // Пока ждали буфер, открыли другой документ (или ушли со страницы): поле то же или новое,
        // но setText пишет уже в его сессию — чужой документ не трогаем.
        if (docKeyRef.current !== docBefore) return;
        const ta = textareaRef.current;
        // Пустой буфер: replaceRange с "" стёр бы выделение — текст и выделение не трогаем.
        if (!ta || ta.readOnly || !pasted) return;
        // Смещения из снимка верны, только пока текст тот же. Если за время ожидания буфера
        // (разрешение браузера) текст правили — вставляем туда, где курсор стоит сейчас.
        const [from, to] = pasteRange(ta, snap, textBefore);
        replaceRange(ta, from, to, pasted, setText);
      })
      // .catch после .then: ловит и отказ буфера, и исключение самой вставки.
      .catch(fail);
  }, [readOnly, docKey, textareaRef, setText]);

  const mac = isMac();
  const mod = mac ? "⌘" : "Ctrl+";
  const ariaMod = mac ? "Meta" : "Control";
  const hasSelection = snapshot.selectedText.length > 0;
  const tasks = readOnly ? [] : tasksForPara(placed, snapshot.para);
  const discussItem = onDiscuss ? (
    <ContextMenuItem disabled={discussText.trim() === ""} onSelect={handleDiscuss}>
      {t("Обсудить в чате")}
    </ContextMenuItem>
  ) : null;

  return (
    <ContextMenu open={open} onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild onPointerDown={onPointerDown} onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
        <div className="min-w-0">{children}</div>
      </ContextMenuTrigger>
      <ContextMenuContent data-slot="doc-context-menu" onCloseAutoFocus={onCloseAutoFocus}>
        {readOnly ? (
          <>
          {discussItem}
          {discussItem ? <ContextMenuSeparator /> : null}
          <ContextMenuItem
            disabled={!hasSelection}
            aria-keyshortcuts={`${ariaMod}+C`}
            onSelect={handleCopy}
          >
            {t("Копировать")}
            <ContextMenuShortcut aria-hidden="true">{mod}C</ContextMenuShortcut>
          </ContextMenuItem>
          </>
        ) : (
          <>
            <ContextMenuItem
              disabled={!snapshot.hasTaskTarget}
              aria-keyshortcuts={`${ariaMod}+K`}
              onSelect={handleSuggest}
            >
              {t("Предложить задачу")}
              <ContextMenuShortcut aria-hidden="true">{mod}K</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem disabled={!snapshot.hasTaskTarget} onSelect={handleQuickTask}>
              {t("Сделать задачей сразу")}
            </ContextMenuItem>
            {tasks.length === 1 ? (
              <ContextMenuItem disabled={!snapshot.hasTaskTarget} onSelect={() => handleAppend(tasks[0]!)}>
                {t("Дописать в {id}", { id: tasks[0]!.id })}
              </ContextMenuItem>
            ) : tasks.length > 1 ? (
              <ContextMenuSub>
                <ContextMenuSubTrigger disabled={!snapshot.hasTaskTarget}>{t("Дописать в задачу…")}</ContextMenuSubTrigger>
                <ContextMenuSubContent>
                  {tasks.map((task) => (
                    <ContextMenuItem key={task.id} onSelect={() => handleAppend(task)}>
                      {task.title && task.title !== task.id ? `${task.id} — ${task.title}` : task.id}
                    </ContextMenuItem>
                  ))}
                </ContextMenuSubContent>
              </ContextMenuSub>
            ) : null}
            {discussItem}
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={!hasSelection}
              aria-keyshortcuts={`${ariaMod}+C`}
              onSelect={handleCopy}
            >
              {t("Копировать")}
              <ContextMenuShortcut aria-hidden="true">{mod}C</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem aria-keyshortcuts={`${ariaMod}+V`} onSelect={handlePaste}>
              {t("Вставить")}
              <ContextMenuShortcut aria-hidden="true">{mod}V</ContextMenuShortcut>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
