import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkDoc } from "@sheberhana/shared";

import { errorText } from "@/components/app";
import { t } from "@/i18n";
import { ApiError, getWorkDoc, qk, saveWorkDoc } from "../../../api.ts";
import { useCanWrite } from "../../../auth/viewer.ts";
import { subscribeEvents } from "../../../events.ts";
import {
  type ParaAnchor,
  addAnchor as addParaAnchor,
  carryAnchors,
  joinDoc,
  paragraphs,
  splitDoc,
} from "../text/anchors.ts";
import { mergeDocs } from "../text/merge.ts";

/** Пауза после последней правки перед автосохранением, мс. */
export const AUTOSAVE_DELAY_MS = 500;

/** Сколько раз подряд пробуем слить 409-конфликт за один цикл сохранения. */
const MAX_CONFLICT_RETRIES = 3;

export type DocSaveStatus =
  | { kind: "saved"; version: number }
  | { kind: "saving" }
  | { kind: "error"; message: string };

export interface DocEditorHandle {
  doc: WorkDoc | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => void;
  text: string;
  anchors: ParaAnchor[];
  version: number;
  status: DocSaveStatus;
  readOnly: boolean;
  conflict: boolean;
  dismissConflict: () => void;
  retrySave: () => void;
  setText: (nextText: string) => void;
  insertAfterPara: (para: number, line: string) => void;
  addAnchor: (key: string, para: number) => void;
  replaceAnchors: (fn: (anchors: readonly ParaAnchor[]) => readonly ParaAnchor[]) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}

interface DocSession {
  key: string;
  pid: number;
  docId: number;
  active: boolean;
  loaded: boolean;
  text: string;
  anchors: ParaAnchor[];
  baseBody: string;
  version: number;
  editRev: number;
  savedRev: number;
  inFlight: boolean;
  pendingFlush: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ViewState {
  key: string;
  loaded: boolean;
  text: string;
  anchors: ParaAnchor[];
  version: number;
  status: DocSaveStatus;
  conflict: boolean;
}

const EMPTY_VIEW: ViewState = {
  key: "",
  loaded: false,
  text: "",
  anchors: [],
  version: 1,
  status: { kind: "saved", version: 1 },
  conflict: false,
};

function createSession(key: string, pid: number, docId: number): DocSession {
  return {
    key,
    pid,
    docId,
    active: true,
    loaded: false,
    text: "",
    anchors: [],
    baseBody: "",
    version: 1,
    editRev: 0,
    savedRev: 0,
    inFlight: false,
    pendingFlush: false,
    timer: null,
  };
}

function anchorsEqual(a: readonly ParaAnchor[], b: readonly ParaAnchor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.key !== b[i]!.key || a[i]!.para !== b[i]!.para) return false;
  }
  return true;
}

/**
 * Вставить строку (или блок текста) новым абзацем после абзаца `para`, сдвинув якоря ниже него.
 * Используется ⌘K для вставки уточняющего вопроса в документ.
 */
export function insertParagraphAfter(
  text: string,
  anchors: readonly ParaAnchor[],
  para: number,
  line: string,
): { text: string; anchors: ParaAnchor[] } {
  if (!line) return { text, anchors: [...anchors] };
  const ps = paragraphs(text);
  const added = paragraphs(line).length;
  if (ps.length === 0) {
    return { text: line, anchors: [...anchors] };
  }
  if (para < 0) {
    return {
      text: `${line}\n\n${text}`,
      anchors: anchors.map((a) => ({ key: a.key, para: a.para + added })),
    };
  }
  const idx = Math.min(Math.trunc(para), ps.length - 1);
  const pos = ps[idx]!.end;
  const nextText = `${text.slice(0, pos)}\n\n${line}${text.slice(pos)}`;
  const nextAnchors = anchors.map((a) => (a.para > idx ? { key: a.key, para: a.para + added } : a));
  return { text: nextText, anchors: nextAnchors };
}

/**
 * Состояние редактора рабочего документа: загрузка, скрытые якоря, автосохранение через 500 мс
 * (строго одна запись в полёте), трёхстороннее слияние при конфликте 409, живое обновление по `kb.changed`,
 * сохранение при уходе со страницы и режим «только чтение» для наблюдателя.
 */
export function useDocEditor(pid: number, docId: number): DocEditorHandle {
  const valid = Number.isInteger(pid) && pid > 0 && Number.isInteger(docId) && docId > 0;
  const key = valid ? `${pid}:${docId}` : "";
  const qc = useQueryClient();
  const canWrite = useCanWrite(Number.isInteger(pid) && pid > 0 ? pid : null);
  const readOnly = !canWrite;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionRef = useRef<DocSession | null>(null);
  const [view, setView] = useState<ViewState>(EMPTY_VIEW);

  const query = useQuery({
    queryKey: qk.workDoc(pid, docId),
    queryFn: () => getWorkDoc(pid, docId),
    enabled: valid,
  });

  const flush = useCallback(
    async (session: DocSession): Promise<void> => {
      if (readOnlyRef.current || !session.loaded) return;
      if (session.inFlight) {
        session.pendingFlush = true;
        return;
      }
      if (session.editRev === session.savedRev) return;

      session.inFlight = true;
      session.pendingFlush = false;
      if (session.active) {
        setView((prev) => (prev.status.kind === "saving" ? prev : { ...prev, status: { kind: "saving" } }));
      }

      try {
        let attempts = 0;
        while (true) {
          const sentRev = session.editRev;
          const sentBody = joinDoc(session.text, session.anchors);
          if (sentBody === session.baseBody) {
            session.savedRev = sentRev;
            if (session.editRev === session.savedRev && session.timer !== null) {
              clearTimeout(session.timer);
              session.timer = null;
            }
            if (session.active && session.editRev === session.savedRev) {
              setView((prev) => ({
                ...prev,
                version: session.version,
                status: { kind: "saved", version: session.version },
              }));
            }
            break;
          }

          try {
            const saved = await saveWorkDoc(session.pid, session.docId, {
              body: sentBody,
              base_version: session.version,
            });
            session.version = saved.version;
            session.baseBody = saved.body;
            session.savedRev = sentRev;
            if (session.editRev === session.savedRev && session.timer !== null) {
              clearTimeout(session.timer);
              session.timer = null;
            }
            qc.setQueryData(qk.workDoc(session.pid, session.docId), saved);
            void qc.invalidateQueries({ queryKey: qk.workDocs(session.pid) });
            if (session.active) {
              setView((prev) => ({
                ...prev,
                version: saved.version,
                status:
                  session.editRev === session.savedRev
                    ? { kind: "saved", version: saved.version }
                    : { kind: "saving" },
              }));
            }
            break;
          } catch (err) {
            if (err instanceof ApiError && err.status === 409 && attempts < MAX_CONFLICT_RETRIES) {
              attempts += 1;
              const latest = await getWorkDoc(session.pid, session.docId);
              const mineNow = joinDoc(session.text, session.anchors);
              const mergeRev = session.editRev;
              const merged = mergeDocs(session.baseBody, mineNow, latest.body);
              const split = splitDoc(merged.body);

              session.baseBody = latest.body;
              session.version = latest.version;
              session.text = split.text;
              session.anchors = split.anchors;
              qc.setQueryData(qk.workDoc(session.pid, session.docId), latest);

              if (session.active) {
                setView((prev) => ({
                  ...prev,
                  text: split.text,
                  anchors: split.anchors,
                  version: latest.version,
                  conflict: prev.conflict || !merged.clean,
                }));
              }

              if (merged.body === latest.body) {
                session.savedRev = mergeRev;
                if (session.editRev === session.savedRev && session.timer !== null) {
                  clearTimeout(session.timer);
                  session.timer = null;
                }
                if (session.active && session.editRev === session.savedRev) {
                  setView((prev) => ({
                    ...prev,
                    version: latest.version,
                    status: { kind: "saved", version: latest.version },
                  }));
                }
                break;
              }
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (session.active) {
          const message = errorText(err) ?? t("неизвестная ошибка");
          setView((prev) => ({ ...prev, status: { kind: "error", message } }));
        }
      } finally {
        session.inFlight = false;
        if (session.pendingFlush && session.editRev !== session.savedRev && !readOnlyRef.current) {
          session.pendingFlush = false;
          void flush(session);
        }
      }
    },
    [qc],
  );

  const flushRef = useRef(flush);
  flushRef.current = flush;

  const refreshIfClean = useCallback(
    async (session: DocSession): Promise<void> => {
      if (!session.active || !session.loaded) return;
      if (session.inFlight || session.editRev !== session.savedRev) return;
      let fresh: WorkDoc;
      try {
        fresh = await getWorkDoc(session.pid, session.docId);
      } catch {
        return;
      }
      if (!session.active || session.inFlight || session.editRev !== session.savedRev) return;
      if (fresh.version > session.version || (fresh.version === session.version && fresh.body !== session.baseBody)) {
        const split = splitDoc(fresh.body);
        session.baseBody = fresh.body;
        session.version = fresh.version;
        session.text = split.text;
        session.anchors = split.anchors;
        qc.setQueryData(qk.workDoc(session.pid, session.docId), fresh);
        setView((prev) => ({
          ...prev,
          key: session.key,
          loaded: true,
          text: split.text,
          anchors: split.anchors,
          version: fresh.version,
          status: { kind: "saved", version: fresh.version },
        }));
      }
    },
    [qc],
  );

  // Жизненный цикл сессии документа: подписка на kb.changed и немедленное сохранение при уходе со страницы.
  useLayoutEffect(() => {
    if (!valid) {
      sessionRef.current = null;
      return;
    }
    const session = createSession(key, pid, docId);
    sessionRef.current = session;

    const unsub = subscribeEvents((e) => {
      if (e.type !== "kb.changed" || e.project_id !== pid || e.page_id !== docId) return;
      void refreshIfClean(session);
    });

    const flushNow = () => {
      if (session.timer !== null) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      if (readOnlyRef.current || !session.loaded || session.editRev === session.savedRev) return;
      if (session.inFlight) {
        session.pendingFlush = true;
      } else {
        void flushRef.current(session);
      }
    };

    window.addEventListener("pagehide", flushNow);

    return () => {
      session.active = false;
      unsub();
      window.removeEventListener("pagehide", flushNow);
      flushNow();
    };
  }, [valid, key, pid, docId, refreshIfClean]);

  // Загрузка начального документа и аккуратная синхронизация при фоновом обновлении кэша, если нет своих правок.
  const doc = query.data;
  useLayoutEffect(() => {
    const session = sessionRef.current;
    if (!doc || !session || session.key !== key) return;
    if (doc.id !== session.docId || doc.project_id !== session.pid) return;

    if (!session.loaded) {
      const split = splitDoc(doc.body);
      session.loaded = true;
      session.baseBody = doc.body;
      session.version = doc.version;
      session.text = split.text;
      session.anchors = split.anchors;
      session.editRev = 0;
      session.savedRev = 0;
      setView({
        key,
        loaded: true,
        text: split.text,
        anchors: split.anchors,
        version: doc.version,
        status: { kind: "saved", version: doc.version },
        conflict: false,
      });
      return;
    }

    if (!session.inFlight && session.editRev === session.savedRev) {
      if (doc.version > session.version || (doc.version === session.version && doc.body !== session.baseBody)) {
        const split = splitDoc(doc.body);
        session.baseBody = doc.body;
        session.version = doc.version;
        session.text = split.text;
        session.anchors = split.anchors;
        setView((prev) => ({
          ...prev,
          key,
          loaded: true,
          text: split.text,
          anchors: split.anchors,
          version: doc.version,
          status: { kind: "saved", version: doc.version },
        }));
      }
    }
  }, [doc, key]);

  const commitEdit = useCallback((s: DocSession) => {
    s.editRev += 1;
    setView((prev) => ({
      ...prev,
      key: s.key,
      loaded: true,
      text: s.text,
      anchors: s.anchors,
      version: s.version,
      status: { kind: "saving" },
    }));
    if (s.timer !== null) clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      s.timer = null;
      void flushRef.current(s);
    }, AUTOSAVE_DELAY_MS);
  }, []);

  const setText = useCallback(
    (nextText: string) => {
      const s = sessionRef.current;
      if (!s || !s.loaded || readOnlyRef.current) return;
      if (nextText === s.text) return;
      s.anchors = carryAnchors(s.text, nextText, s.anchors);
      s.text = nextText;
      commitEdit(s);
    },
    [commitEdit],
  );

  const insertAfterPara = useCallback(
    (para: number, line: string) => {
      const s = sessionRef.current;
      if (!s || !s.loaded || readOnlyRef.current || !line) return;
      const next = insertParagraphAfter(s.text, s.anchors, para, line);
      if (next.text === s.text && anchorsEqual(next.anchors, s.anchors)) return;
      s.text = next.text;
      s.anchors = next.anchors;
      commitEdit(s);
    },
    [commitEdit],
  );

  const addAnchor = useCallback(
    (anchorKey: string, para: number) => {
      const s = sessionRef.current;
      if (!s || !s.loaded || readOnlyRef.current) return;
      const next = addParaAnchor(s.anchors, anchorKey, para);
      if (anchorsEqual(next, s.anchors)) return;
      s.anchors = next;
      commitEdit(s);
    },
    [commitEdit],
  );

  const replaceAnchors = useCallback(
    (fn: (anchors: readonly ParaAnchor[]) => readonly ParaAnchor[]) => {
      const s = sessionRef.current;
      if (!s || !s.loaded || readOnlyRef.current) return;
      const next = fn(s.anchors);
      if (next === s.anchors || anchorsEqual(next, s.anchors)) return;
      s.anchors = [...next];
      commitEdit(s);
    },
    [commitEdit],
  );

  const dismissConflict = useCallback(() => {
    setView((prev) => (prev.conflict ? { ...prev, conflict: false } : prev));
  }, []);

  const retrySave = useCallback(() => {
    const s = sessionRef.current;
    if (!s || !s.loaded || readOnlyRef.current) return;
    if (s.editRev === s.savedRev) return;
    if (s.timer !== null) {
      clearTimeout(s.timer);
      s.timer = null;
    }
    void flushRef.current(s);
  }, []);

  const refetch = useCallback(() => {
    void query.refetch();
  }, [query]);

  // На самом первом кадре с загруженным `doc` до запуска `useLayoutEffect` показываем его текст без пустого мигания.
  const derived = useMemo(() => {
    if (view.loaded && view.key === key) return view;
    if (doc && doc.id === docId && doc.project_id === pid) {
      const split = splitDoc(doc.body);
      return {
        key,
        loaded: true,
        text: split.text,
        anchors: split.anchors,
        version: doc.version,
        status: { kind: "saved", version: doc.version } as DocSaveStatus,
        conflict: false,
      };
    }
    return EMPTY_VIEW;
  }, [view, key, doc, docId, pid]);

  return {
    doc,
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    refetch,
    text: derived.text,
    anchors: derived.anchors,
    version: derived.version,
    status: derived.status,
    readOnly,
    conflict: derived.conflict,
    dismissConflict,
    retrySave,
    setText,
    insertAfterPara,
    addAnchor,
    replaceAnchors,
    textareaRef,
  };
}
