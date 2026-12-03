import type { DatabaseSync } from "node:sqlite";
import { KB_MAX_DEPTH, kbBodyIsBlank } from "@sheberhana/shared";
import type {
  CreateKbPage,
  KbAuthorKind,
  KbPage,
  KbSearchResult,
  KbTree,
  KbTreeItem,
  UpdateKbPage,
} from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import {
  countOpenQuestions,
  getPage,
  getVersion,
  insertPage,
  insertVersion,
  listPages,
  updatePageRow,
} from "../db/kb.ts";
import type { KbPagePatch } from "../db/kb.ts";
import { withTx } from "../db/tx.ts";
import { pagesChanged } from "./links.ts";

// Правила страниц базы знаний: версии, дерево до KB_MAX_DEPTH уровней, корзина, поиск.
// Модуль без HTTP и шины: событие kb.changed шлёт API-слой.

export type KbAuthor = { name: string; kind: KbAuthorKind };

const SEARCH_LIMIT = 50;
const SNIPPET_LEN = 160;
const SNIPPET_BEFORE = 60;

// --- поиск страниц

/** Страница проекта, в том числе из корзины; чужая или несуществующая — not_found. */
function getProjectPage(db: DatabaseSync, projectId: number, id: number): KbPage {
  const page = getPage(db, id);
  if (!page || page.project_id !== projectId) throw new BoardError("not_found", `Страница ${id} не найдена`);
  return page;
}

/** Живая страница проекта; чужая, несуществующая или в корзине — not_found. */
export function getLivePage(db: DatabaseSync, projectId: number, id: number): KbPage {
  const page = getProjectPage(db, projectId, id);
  if (page.deleted !== null) throw new BoardError("not_found", `Страница ${id} не найдена`);
  return page;
}

function requireNotTrashed(page: KbPage): void {
  if (page.deleted !== null) throw new BoardError("conflict", `Страница ${page.id} в корзине: сначала восстановите её`);
}

/** Родитель для создания или переноса: живая страница того же проекта. */
function requireParent(db: DatabaseSync, projectId: number, parentId: number): KbPage {
  const parent = getPage(db, parentId);
  if (!parent || parent.project_id !== projectId || parent.deleted !== null) {
    throw new BoardError("bad_request", `Родительская страница ${parentId} не найдена`);
  }
  return parent;
}

// --- дерево

function byId(pages: KbPage[]): Map<number, KbPage> {
  return new Map(pages.map((p) => [p.id, p]));
}

/** Уровень страницы: корень — 1. */
function depthOf(all: Map<number, KbPage>, id: number): number {
  let depth = 0;
  let cur: number | null = id;
  const seen = new Set<number>();
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    depth++;
    cur = all.get(cur)?.parent_id ?? null;
  }
  return depth;
}

/** Высота поддерева по живым страницам: лист — 1. */
function heightOf(live: KbPage[], id: number): number {
  const children = new Map<number, number[]>();
  for (const p of live) {
    if (p.parent_id === null) continue;
    const list = children.get(p.parent_id) ?? [];
    list.push(p.id);
    children.set(p.parent_id, list);
  }
  const walk = (node: number, seen: Set<number>): number => {
    if (seen.has(node)) return 0;
    seen.add(node);
    let h = 0;
    for (const c of children.get(node) ?? []) h = Math.max(h, walk(c, seen));
    return h + 1;
  };
  return walk(id, new Set());
}

/** true, если `id` — сама `ancestor` или её потомок. */
function isInside(all: Map<number, KbPage>, id: number, ancestor: number): boolean {
  let cur: number | null = id;
  const seen = new Set<number>();
  while (cur !== null && !seen.has(cur)) {
    if (cur === ancestor) return true;
    seen.add(cur);
    cur = all.get(cur)?.parent_id ?? null;
  }
  return false;
}

/**
 * Ставит страницу `pageId` на место `index` среди живых соседей с родителем `parentId`
 * (`undefined` — в конец) и перенумеровывает соседей 0..n. Версий не создаёт.
 */
function placeAmongSiblings(
  db: DatabaseSync,
  projectId: number,
  parentId: number | null,
  pageId: number | null,
  index?: number,
): void {
  const siblings = listPages(db, projectId, { deleted: false })
    .filter((p) => p.parent_id === parentId && p.id !== pageId)
    .sort((a, b) => a.position - b.position || a.id - b.id)
    .map((p) => p.id);
  if (pageId !== null) {
    const at = index === undefined ? siblings.length : Math.max(0, Math.min(index, siblings.length));
    siblings.splice(at, 0, pageId);
  }
  siblings.forEach((id, pos) => {
    const p = getPage(db, id)!;
    if (p.position !== pos) updatePageRow(db, id, { position: pos });
  });
}

// --- создание и правка

export function createPage(db: DatabaseSync, projectId: number, data: CreateKbPage, author: KbAuthor): KbPage {
  return withTx(db, () => {
    const parentId = data.parent_id ?? null;
    if (parentId !== null) {
      requireParent(db, projectId, parentId);
      const all = byId(listPages(db, projectId, { deleted: false }));
      if (depthOf(all, parentId) + 1 > KB_MAX_DEPTH) {
        throw new BoardError("bad_request", `Глубже ${KB_MAX_DEPTH} уровней страницы не вкладываются`);
      }
    }
    const page = insertPage(db, {
      project_id: projectId,
      parent_id: parentId,
      kind: data.kind ?? "free",
      title: data.title,
      body: data.body ?? "",
      position: 0,
      author: author.name,
      author_kind: author.kind,
      created: nowSecond(),
      role: data.role ?? null,
      sources: data.sources ?? [],
    });
    placeAmongSiblings(db, projectId, parentId, page.id, data.position);
    pagesChanged(db, projectId, [page.id]);
    return getPage(db, page.id)!;
  });
}

export function updatePage(
  db: DatabaseSync,
  projectId: number,
  id: number,
  patch: UpdateKbPage,
  author: KbAuthor,
): KbPage {
  return withTx(db, () => {
    const page = getProjectPage(db, projectId, id);
    requireNotTrashed(page);
    if (patch.base_version !== undefined && patch.base_version !== page.version) {
      throw new BoardError("conflict", `Страницу уже изменили: версия ${page.version}`);
    }

    const title = patch.title ?? page.title;
    const body = patch.body ?? page.body;
    const kind = patch.kind ?? page.kind;
    const contentChanged = title !== page.title || body !== page.body || kind !== page.kind;

    const newParent = patch.parent_id === undefined ? page.parent_id : patch.parent_id;
    const parentChanged = newParent !== page.parent_id;
    const moving = parentChanged || patch.position !== undefined;

    if (moving && newParent !== null) {
      requireParent(db, projectId, newParent);
      const live = listPages(db, projectId, { deleted: false });
      const all = byId(live);
      if (isInside(all, newParent, id)) {
        throw new BoardError("bad_request", "Нельзя перенести страницу внутрь неё самой");
      }
      if (depthOf(all, newParent) + heightOf(live, id) > KB_MAX_DEPTH) {
        throw new BoardError("bad_request", `После переноса дерево будет глубже ${KB_MAX_DEPTH} уровней`);
      }
    }

    const roleChanged = patch.role !== undefined && patch.role !== (page.role ?? null);
    const sourcesChanged =
      patch.sources !== undefined && JSON.stringify(patch.sources) !== JSON.stringify(page.sources ?? []);
    if (!contentChanged && !moving && !roleChanged && !sourcesChanged) return page;
    const now = nowSecond();

    // Роль и пути-источники — свойства страницы, не текста: новой версии не создают.
    if (roleChanged || sourcesChanged) {
      const meta: KbPagePatch = { updated: now };
      if (roleChanged) meta.role = patch.role ?? null;
      if (sourcesChanged) meta.sources = patch.sources!;
      updatePageRow(db, id, meta);
    }

    if (contentChanged) {
      const version = page.version + 1;
      insertVersion(db, {
        page_id: id,
        version,
        title,
        kind,
        body,
        author: author.name,
        author_kind: author.kind,
        note: patch.note ?? "",
        created: now,
      });
      const rowPatch: KbPagePatch = {
        title,
        body,
        kind,
        version,
        updated_by: author.name,
        updated_by_kind: author.kind,
        updated: now,
      };
      updatePageRow(db, id, rowPatch);
      pagesChanged(db, projectId, [id]);
    }

    if (moving) {
      if (parentChanged) updatePageRow(db, id, { parent_id: newParent, updated: now });
      // Без position при смене родителя — в конец; без смены родителя — на прежнее место.
      const index = patch.position ?? (parentChanged ? undefined : page.position);
      placeAmongSiblings(db, projectId, newParent, id, index);
      if (parentChanged) placeAmongSiblings(db, projectId, page.parent_id, null);
    }
    return getPage(db, id)!;
  });
}

export function revertPage(db: DatabaseSync, projectId: number, id: number, version: number, author: KbAuthor): KbPage {
  return withTx(db, () => {
    const page = getProjectPage(db, projectId, id);
    requireNotTrashed(page);
    const old = getVersion(db, id, version);
    if (!old) throw new BoardError("not_found", `Версия ${version} страницы ${id} не найдена`);
    const next = page.version + 1;
    const now = nowSecond();
    insertVersion(db, {
      page_id: id,
      version: next,
      title: old.title,
      kind: old.kind,
      body: old.body,
      author: author.name,
      author_kind: author.kind,
      note: `возврат к версии ${version}`,
      created: now,
    });
    updatePageRow(db, id, {
      title: old.title,
      kind: old.kind,
      body: old.body,
      version: next,
      updated_by: author.name,
      updated_by_kind: author.kind,
      updated: now,
    });
    pagesChanged(db, projectId, [id]);
    return getPage(db, id)!;
  });
}

// --- корзина

/** Кладёт страницу и всех её живых потомков в корзину с одним временем. Возвращает удалённые. */
export function trashPage(db: DatabaseSync, projectId: number, id: number, author: KbAuthor): KbPage[] {
  void author;
  return withTx(db, () => {
    const page = getProjectPage(db, projectId, id);
    if (page.deleted !== null) throw new BoardError("conflict", `Страница ${id} уже в корзине`);
    const live = listPages(db, projectId, { deleted: false });
    const all = byId(live);
    const ids = live.filter((p) => isInside(all, p.id, id)).map((p) => p.id);
    const now = nowSecond();
    const out = ids.map((pid) => updatePageRow(db, pid, { deleted: now }));
    placeAmongSiblings(db, projectId, page.parent_id, null);
    pagesChanged(db, projectId);
    return out;
  });
}

/**
 * Возвращает из корзины страницу и потомков, удалённых вместе с ней (то же время удаления).
 * Родитель в корзине или дерево вышло бы глубже предела — страница возвращается в корень.
 */
export function restorePage(db: DatabaseSync, projectId: number, id: number, author: KbAuthor): KbPage {
  void author;
  return withTx(db, () => {
    const page = getProjectPage(db, projectId, id);
    if (page.deleted === null) throw new BoardError("conflict", `Страница ${id} не в корзине`);
    const stamp = page.deleted;
    const everything = listPages(db, projectId, { deleted: true });

    // Поддерево: идём только через страницы с тем же временем удаления.
    const ids: number[] = [id];
    for (let i = 0; i < ids.length; i++) {
      for (const p of everything) {
        if (p.parent_id === ids[i] && p.deleted === stamp) ids.push(p.id);
      }
    }
    for (const pid of ids) updatePageRow(db, pid, { deleted: null });

    let parentId = page.parent_id;
    if (parentId !== null) {
      const parent = getPage(db, parentId);
      if (!parent || parent.deleted !== null) parentId = null;
      else {
        const live = listPages(db, projectId, { deleted: false });
        if (depthOf(byId(live), parentId) + heightOf(live, id) > KB_MAX_DEPTH) parentId = null;
      }
    }
    if (parentId !== page.parent_id) {
      updatePageRow(db, id, { parent_id: parentId });
      placeAmongSiblings(db, projectId, parentId, id);
    } else {
      placeAmongSiblings(db, projectId, parentId, id, page.position);
    }
    pagesChanged(db, projectId);
    return getPage(db, id)!;
  });
}

/** Страницы проекта в корзине, недавно удалённые сначала. */
export function listTrash(db: DatabaseSync, projectId: number): KbPage[] {
  return listPages(db, projectId, { deleted: true })
    .filter((p) => p.deleted !== null)
    .sort((a, b) => (a.deleted! < b.deleted! ? 1 : a.deleted! > b.deleted! ? -1 : a.id - b.id));
}

// --- поиск

function plain(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function snippetAt(text: string, at: number): string {
  if (text.length <= SNIPPET_LEN) return text;
  const start = Math.max(0, Math.min(at - SNIPPET_BEFORE, text.length - SNIPPET_LEN));
  const end = Math.min(text.length, start + SNIPPET_LEN);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** Поиск по живым страницам без учёта регистра; совпадения в заголовке — выше. */
export function searchPages(db: DatabaseSync, projectId: number, q: string): KbSearchResult[] {
  const needle = q.trim().toLowerCase();
  if (needle === "") return [];
  const inTitle: KbSearchResult[] = [];
  const inBody: KbSearchResult[] = [];
  for (const p of listPages(db, projectId, { deleted: false })) {
    const text = plain(p.body);
    const lower = text.toLowerCase();
    // toLowerCase почти всегда сохраняет длину; если нет — режем по нижнему регистру.
    const source = lower.length === text.length ? text : lower;
    const bodyAt = lower.indexOf(needle);
    const titleHit = p.title.toLowerCase().includes(needle);
    if (!titleHit && bodyAt < 0) continue;
    const snippet = snippetAt(source, Math.max(0, bodyAt));
    const item: KbSearchResult = { page_id: p.id, title: p.title, kind: p.kind, snippet };
    (titleHit ? inTitle : inBody).push(item);
  }
  return [...inTitle, ...inBody].slice(0, SEARCH_LIMIT);
}

// --- дерево целиком

export function kbTree(db: DatabaseSync, projectId: number): KbTree {
  const live = listPages(db, projectId, { deleted: false });
  const pages: KbTreeItem[] = live.map(({ body: _body, ...rest }) => rest);
  return {
    pages,
    blank: live.every((p) => kbBodyIsBlank(p.body)),
    open_questions: countOpenQuestions(db, projectId),
  };
}
