/**
 * Путь шапки по адресу страницы: `Проект › Раздел › Объект`. Одна функция на весь сайт — страницы
 * пути не собирают, они передают только имя объекта из адреса (задача, страница базы знаний, агент).
 */

export interface PathCrumb {
  label: string;
  /**
   * Адрес звена — страница выше текущей. Без адреса только проект на странице «Проект»: ссылка проекта
   * ведёт на «Проект», и там она указывала бы на саму страницу.
   */
  to?: string;
}

export interface PagePath {
  /** Звенья выше текущей страницы, от дальнего к ближнему. */
  crumbs: PathCrumb[];
  /** Заголовок страницы: последнее звено пути, он же `<h1>` и вкладка браузера. */
  title: string;
  /** Проект из адреса (`/p/:pid/…`, `/projects/:pid/edit`); вне проекта — `null`. */
  pid: number | null;
}

export interface PathNames {
  /** Имя проекта из адреса; пока неизвестно — «Проект N». */
  project?: string;
  /** Имя объекта из адреса; пока неизвестно — запасное имя по адресу («Агент», «Страница 3», ID задачи). */
  object?: string;
}

/** Сегмент адреса как текст: `%D0%90` → `А`; битый код — как есть. */
function text(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const NOT_FOUND: PagePath = { crumbs: [], title: "Нет такой страницы", pid: null };

/** Что страница знает о своём адресе, когда описывает путь шапки в `pages/<имя>/route.tsx`. */
export interface PathContext {
  /** Параметры адреса текстом: `:id` → `SPR-1-А`. */
  params: Record<string, string>;
  names: PathNames;
  /** Проект из адреса (`:pid`); вне проекта — `null`. */
  pid: number | null;
}

/**
 * Путь шапки, описанный самой страницей (`title` в `pages/<имя>/route.tsx`). Новой странице этого хватает —
 * этот файл для неё не правят. У страницы проекта (`p/:pid/…`) звено проекта встаёт первым само.
 */
export interface DeclaredPath {
  /** Адрес страницы без ведущего `/`: `p/:pid/kb/:page`; главная — пустая строка. */
  path: string;
  /** Заголовок страницы; без него путь берётся из таблиц ниже. */
  title?: string | ((c: PathContext) => string);
  /** Звенья выше страницы, от дальнего к ближнему (звено проекта добавлять не нужно). */
  crumbs?: (c: PathContext) => PathCrumb[];
}

let declared: readonly DeclaredPath[] = [];

/** Запомнить страницы, которые описали свой путь сами; вызывает сборка страниц (`layout/pages.ts`). */
export function registerPagePaths(pages: readonly DeclaredPath[]): void {
  declared = pages.filter((p) => p.title !== undefined);
}

/** Путь по описаниям страниц; адрес не подходит ни к одной — `null`. Из двух подходящих берётся более точный. */
export function declaredPath(pathname: string, names: PathNames, pages: readonly DeclaredPath[]): PagePath | null {
  const seg = pathname.split("/").filter(Boolean);
  let best: { page: DeclaredPath; params: Record<string, string>; exact: number } | null = null;
  for (const page of pages) {
    if (page.title === undefined) continue;
    const parts = page.path.split("/").filter(Boolean);
    if (parts.length !== seg.length || parts.includes("*")) continue;
    const params: Record<string, string> = {};
    let exact = 0;
    let ok = true;
    parts.forEach((part, i) => {
      const s = seg[i] as string;
      if (part.startsWith(":")) params[part.slice(1)] = text(s);
      else if (part === s) exact++;
      else ok = false;
    });
    if (ok && (best === null || exact > best.exact)) best = { page, params, exact };
  }
  if (best === null) return null;
  const { page, params } = best;
  if (params.pid !== undefined && !/^\d+$/.test(params.pid)) return null;
  const pid = params.pid === undefined ? null : Number(params.pid);
  const c: PathContext = { params, names, pid };
  const title = typeof page.title === "function" ? page.title(c) : (page.title as string);
  const crumbs = page.crumbs?.(c) ?? [];
  if (pid !== null && page.path.startsWith("p/:pid")) {
    return { crumbs: [{ label: names.project ?? `Проект ${pid}`, to: `/p/${pid}/overview` }, ...crumbs], title, pid };
  }
  return { crumbs, title, pid };
}

const GLOBAL_TITLES: Record<string, string> = {
  board: "Общая доска",
  roles: "Роли",
  models: "Модели",
  routing: "Модель по сложности",
  limits: "Лимиты движков",
  ratings: "Рейтинг",
  engines: "Движки",
  usage: "Расход",
  backup: "Резервная копия",
  ideas: "Идеи",
};

/** Разделы проекта с одной страницей: `/p/:pid/<раздел>`. */
const PROJECT_TITLES: Record<string, string> = {
  // перенаправляет на вкладку «История» страницы «Проект»; путь — на миг до перенаправления
  history: "История",
  agents: "Исполнители",
};

const isId = (s: string | undefined): s is string => s !== undefined && /^\d+$/.test(s);

/** Страницы проекта: `rest` — сегменты после `/p/:pid`. */
function projectPath(pid: number, rest: string[], names: PathNames): PagePath | null {
  const base = `/p/${pid}`;
  const label = names.project ?? `Проект ${pid}`;
  const project: PathCrumb = { label, to: `${base}/overview` };
  const page = (crumbs: PathCrumb[], title: string): PagePath => ({ crumbs: [project, ...crumbs], title, pid });
  const [section, a, b, ...extra] = rest;
  if (extra.length > 0) return null;

  if (section === undefined) return page([], "Доска");
  if (section === "overview") return a === undefined ? { crumbs: [{ label }], title: "Проект", pid } : null;

  if (section in PROJECT_TITLES) return a === undefined ? page([], PROJECT_TITLES[section] as string) : null;

  if (section === "tasks") {
    const board: PathCrumb = { label: "Доска", to: base };
    if (a === undefined) return null;
    if (b === undefined) {
      if (a === "new" || a === "quick") return page([board], "Новая задача");
      return page([board], names.object ?? text(a));
    }
    if (b === "edit") return page([board, { label: text(a), to: `${base}/tasks/${a}` }], "Правка");
    return null;
  }

  // «День» проекта перенаправляет в «Сегодня»; путь — на миг до перенаправления
  if (section === "day") {
    if (a === undefined) return page([], "День");
    if (b === undefined) return page([{ label: "День", to: `${base}/day` }], names.object ?? text(a));
    return null;
  }

  // чаты, оркестры и планы живут в общем разделе «Идеи»: список проекта — «Идеи» с фильтром по проекту
  const ideas: PathCrumb = { label: "Идеи", to: `/ideas?project=${pid}` };

  if (section === "plans") {
    if (a === undefined) return page([], "Идеи");
    if (b === undefined) return page([ideas], names.object ?? `План №${text(a)}`);
    return null;
  }

  if (section === "orchestras") {
    if (a === undefined) return page([], "Идеи");
    const name = names.object ?? `Оркестр №${text(a)}`;
    if (b === undefined) return page([ideas], name);
    if (b === "summary") return page([ideas, { label: name, to: `${base}/orchestras/${a}` }], "Итог");
    return null;
  }

  if (section === "chats") {
    if (a === undefined) return page([], "Идеи");
    if (b === undefined) return page([ideas], names.object ?? `Чат №${text(a)}`);
    return null;
  }

  if (section === "kb") {
    const kb: PathCrumb = { label: "База знаний", to: `${base}/kb` };
    if (a === undefined) return page([], "База знаний");
    if (b === undefined) {
      if (a === "trash") return page([kb], "Корзина");
      if (a === "questions") return page([kb], "Вопросы владельцу");
      if (a === "graph") return page([kb], "Граф проекта");
      if (a === "new") return page([kb], "Новая страница");
      return page([kb], names.object ?? `Страница ${text(a)}`);
    }
    const doc: PathCrumb = { label: names.object ?? `Страница ${text(a)}`, to: `${base}/kb/${a}` };
    if (b === "edit") return page([kb, doc], "Правка");
    if (b === "history") return page([kb, doc], "История");
    return null;
  }

  return null;
}

/**
 * Путь и заголовок страницы по адресу. Звенья не повторяются: заголовок — последнее звено и в `crumbs` не входит.
 * Неизвестный адрес — «Нет такой страницы» без пути.
 */
export function pagePath(pathname: string, names: PathNames = {}): PagePath {
  // страница, описавшая путь в своём `route.tsx`, — по её описанию; остальные — по таблицам этого файла
  const own = declared.length > 0 ? declaredPath(pathname, names, declared) : null;
  if (own !== null) return own;
  const seg = pathname.split("/").filter(Boolean);
  const [first, a, b, ...extra] = seg;
  const top = (title: string, crumbs: PathCrumb[] = []): PagePath => ({ crumbs, title, pid: null });

  if (first === undefined) return top("Панель");

  if (first === "p") {
    if (!isId(a)) return NOT_FOUND;
    return projectPath(Number(a), seg.slice(2), names) ?? NOT_FOUND;
  }

  if (extra.length > 0) return NOT_FOUND;

  // страница идеи: `Идеи › название`; пока идея не загружена — «Идея»
  if (first === "ideas" && a !== undefined) {
    return b === undefined ? top(names.object ?? "Идея", [{ label: "Идеи", to: "/ideas" }]) : NOT_FOUND;
  }

  if (first in GLOBAL_TITLES) return a === undefined ? top(GLOBAL_TITLES[first] as string) : NOT_FOUND;

  if (first === "notifications") {
    if (a === undefined) return top("Уведомления");
    if (a === "all" && b === undefined) return top("Все уведомления", [{ label: "Уведомления", to: "/notifications" }]);
    return NOT_FOUND;
  }

  // `/settings[/<вкладка>]` перенаправляет на вкладку «Настроек»; путь — на миг до перенаправления
  if (first === "settings") return b === undefined ? top("Настройки") : NOT_FOUND;

  if (first === "today") {
    if (a === undefined) return top("Сегодня");
    if (b === undefined) return top(names.object ?? text(a), [{ label: "Сегодня", to: "/today" }]);
    return NOT_FOUND;
  }

  if (first === "projects") {
    const projects: PathCrumb = { label: "Проекты", to: "/projects" };
    if (a === undefined) return top("Проекты");
    if (a === "new" && b === undefined) return top("Подключить проект", [projects]);
    if (isId(a) && b === "edit") {
      const pid = Number(a);
      return {
        crumbs: [projects, { label: names.project ?? `Проект ${pid}`, to: `/p/${pid}/overview` }],
        title: "Настройки",
        pid,
      };
    }
    return NOT_FOUND;
  }

  if (first === "agents") {
    const agents: PathCrumb = { label: "Агенты", to: "/agents" };
    if (a === undefined) return top("Агенты");
    if (b === undefined) return a === "new" ? top("Новый агент", [agents]) : top(names.object ?? "Агент", [agents]);
    if (b === "edit") return top("Правка", [agents, { label: names.object ?? "Агент", to: `/agents/${a}` }]);
    return NOT_FOUND;
  }

  return NOT_FOUND;
}

/** Вкладка браузера: `<страница> — <проект> — SHEBERHANA`; вне проекта и пока имя проекта неизвестно — без него. */
export function tabTitle(title: string, project?: string): string {
  return [title, project, "SHEBERHANA"].filter(Boolean).join(" — ");
}
