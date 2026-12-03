/**
 * Переключатель в пути шапки: что показать в выпадающем списке у звена проекта и у заголовка.
 * Здесь только разбор адреса — без запросов, чтобы его можно было проверить отдельно.
 */

export type SwitchKind = "tasks" | "chats" | "orchestras" | "plans" | "kb" | "agents";

export interface ObjectSwitch {
  kind: SwitchKind;
  /** Проект из адреса; у агентов — `null`. */
  pid: number | null;
  /** Текущий объект: ID задачи или номер. */
  current: string;
}

const KIND_BY_SECTION: Record<string, SwitchKind> = {
  tasks: "tasks",
  chats: "chats",
  orchestras: "orchestras",
  plans: "plans",
  kb: "kb",
};

/** Служебные адреса раздела — не объекты, переключать там нечего. */
const NOT_OBJECT = new Set(["new", "quick", "trash", "questions", "graph"]);

/** Список соседних объектов для заголовка страницы объекта (задача, чат, оркестр, план, страница базы, агент). */
export function objectSwitch(pathname: string): ObjectSwitch | null {
  const seg = pathname.split("/").filter(Boolean);
  if (seg[0] === "agents") {
    const [, id, extra] = seg;
    if (id === undefined || extra !== undefined || NOT_OBJECT.has(id)) return null;
    return { kind: "agents", pid: null, current: id };
  }
  if (seg[0] !== "p" || !/^\d+$/.test(seg[1] ?? "")) return null;
  const [, pid, section, id, extra] = seg;
  const kind = section === undefined ? undefined : KIND_BY_SECTION[section];
  if (kind === undefined || id === undefined || extra !== undefined || NOT_OBJECT.has(id)) return null;
  return { kind, pid: Number(pid), current: decodeSafe(id) };
}

/**
 * Адрес того же раздела в другом проекте: со страницы объекта — на список раздела (объекта с тем же
 * номером в другом проекте нет), с задачи — на доску.
 */
export function sameSectionIn(pathname: string, pid: number): string {
  const seg = pathname.split("/").filter(Boolean);
  const base = `/p/${pid}`;
  if (seg[0] === "projects" && seg[2] === "edit") return `/projects/${pid}/edit`;
  if (seg[0] !== "p") return `${base}/overview`;
  const section = seg[2];
  if (section === undefined || section === "tasks") return base;
  return `${base}/${section}`;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
