import type { ChatView } from "@sheberhana/shared";

import { t } from "@/i18n";

/** Сколько чатов показано до «Ещё N». */
export const CHATS_SHOWN = 15;

const STORAGE_KEY = "sheberhana.projectTree.open";

/** Чат без названия в меню называется так. */
export const UNTITLED_CHAT = t("Новый чат");

/** Последние по активности сверху; при равном времени — новее (больший id). */
export function sortChats(chats: readonly ChatView[]): ChatView[] {
  return [...chats].sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : b.id - a.id));
}

/** Запомненные раскрытия: id проекта → раскрыт ли. Мусор в хранилище игнорируется. */
export function loadOpen(): Map<number, boolean> {
  const out = new Map<number, boolean>();
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const id = Number(k);
        if (Number.isInteger(id) && typeof v === "boolean") out.set(id, v);
      }
    }
  } catch {
    // повреждённое значение — начинаем с пустого
  }
  return out;
}

export function saveOpen(open: ReadonlyMap<number, boolean>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(open)));
  } catch {
    // хранилище недоступно — раскрытие просто не запомнится
  }
}

/** Раскрыт ли проект: явный выбор владельца, иначе — раскрыт только текущий. */
export function isOpen(open: ReadonlyMap<number, boolean>, id: number, pid: number | null): boolean {
  return open.get(id) ?? id === pid;
}

/** Какой пункт проекта подсвечен по адресу. */
export type TreeItem = "overview" | "board" | "docs" | "settings" | { chat: number } | null;

const under = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

export function activeItem(pathname: string, id: number): TreeItem {
  const base = `/p/${id}`;
  // «О проекте»: сводка и её вкладки; страница исполнителей проекта — тоже его часть
  if (under(pathname, `${base}/overview`) || under(pathname, `${base}/agents`)) return "overview";
  if (under(pathname, `/projects/${id}/edit`)) return "settings";
  if (pathname === base || pathname === `${base}/` || pathname.startsWith(`${base}/tasks`)) return "board";
  if (pathname === `${base}/docs` || pathname.startsWith(`${base}/docs/`)) return "docs";
  // база знаний — внутри «Документов»; граф проекта остаётся отдельным экраном
  if ((pathname === `${base}/kb` || pathname.startsWith(`${base}/kb/`)) && !/^\/kb\/graph(?:\/|$)/.test(pathname.slice(base.length))) {
    return "docs";
  }
  const m = new RegExp(`^/p/${id}/c/(\\d+)(?:/|$)`).exec(pathname);
  return m ? { chat: Number(m[1]) } : null;
}
