import type { DatabaseSync } from "node:sqlite";
import { kbAgentName, kbLinkContext, kbTitleKey, parseKbLinks } from "@sheberhana/shared";
import type { Agent, KbBacklink, KbLinkKind, KbLinkOut, KbLinks, KbLinkSourceKind } from "@sheberhana/shared";
import { getAgent, listAgents } from "../db/agents.ts";
import {
  deleteLinksFrom,
  deleteProjectLinks,
  getLinkTask,
  getPage,
  linksIndexed,
  listLinkTasks,
  listLinksFrom,
  listLinksTo,
  listPages,
  listProjectLinks,
  markLinksIndexed,
  replaceLinksFrom,
  setLinkTarget,
} from "../db/kb.ts";
import type { KbLinkRow, NewKbLink } from "../db/kb.ts";
import { getRole } from "../db/roles.ts";
import { withTx } from "../db/tx.ts";

// Ссылки [[...]] между страницами, задачами и агентами (SPR-22-SERVER-ADD_KB_LINKS).
// Ссылки хранятся в kb_links: разбираются при каждой правке тела источника, а «найденный id» цели
// пересчитывается, когда меняется то, на что ссылаются (заголовок, корзина, появление и удаление задачи).
// Существующие данные проекта разбираются при первом обращении (ensureLinks).

/** Поиск целей ссылок в проекте; карты строятся по требованию. */
class Resolver {
  private pages: Map<string, number> | null = null;
  private tasks: Set<string> | null = null;
  private agents: Map<string, number> | null = null;

  private readonly db: DatabaseSync;
  private readonly projectId: number;

  constructor(db: DatabaseSync, projectId: number) {
    this.db = db;
    this.projectId = projectId;
  }

  resolve(kind: KbLinkKind, target: string): string | null {
    if (kind === "page") {
      if (!this.pages) {
        this.pages = new Map();
        // одинаковые заголовки — ссылка ведёт на страницу с меньшим id
        const live = listPages(this.db, this.projectId, { deleted: false }).sort((a, b) => a.id - b.id);
        for (const p of live) {
          const key = kbTitleKey(p.title);
          if (!this.pages.has(key)) this.pages.set(key, p.id);
        }
      }
      const id = this.pages.get(kbTitleKey(target));
      return id === undefined ? null : String(id);
    }
    if (kind === "task") {
      if (!this.tasks) this.tasks = new Set(listLinkTasks(this.db, this.projectId).map((t) => t.id));
      return this.tasks.has(target) ? target : null;
    }
    if (!this.agents) this.agents = new Map(listAgents(this.db).map((a) => [a.name, a.id]));
    const id = this.agents.get(kbAgentName(target));
    return id === undefined ? null : String(id);
  }
}

function linkRows(text: string, r: Resolver): NewKbLink[] {
  return parseKbLinks(text).map((l) => ({
    to_kind: l.kind,
    target: l.target,
    target_key: l.kind === "page" ? kbTitleKey(l.target) : l.target,
    label: l.label,
    pos: l.start,
    pos_end: l.end,
    to_id: r.resolve(l.kind, l.target),
  }));
}

/** Разбирает заново все страницы (в том числе из корзины) и задачи проекта. */
export function rebuildLinks(db: DatabaseSync, projectId: number): void {
  withTx(db, () => {
    deleteProjectLinks(db, projectId);
    const r = new Resolver(db, projectId);
    for (const p of listPages(db, projectId, { deleted: true })) {
      replaceLinksFrom(db, projectId, "page", String(p.id), linkRows(p.body, r));
    }
    for (const t of listLinkTasks(db, projectId)) {
      replaceLinksFrom(db, projectId, "task", t.id, linkRows(t.body, r));
    }
    markLinksIndexed(db, projectId);
  });
}

/** Ссылки проекта разобраны; если нет (данные до миграции 21) — разбирает всё. Возвращает true, если разбирал. */
export function ensureLinks(db: DatabaseSync, projectId: number): boolean {
  if (linksIndexed(db, projectId)) return false;
  rebuildLinks(db, projectId);
  return true;
}

/** Пересчитывает «найденный id» у ссылок проекта (всех или одного вида цели). */
export function refreshTargets(db: DatabaseSync, projectId: number, kind?: KbLinkKind): void {
  withTx(db, () => {
    const r = new Resolver(db, projectId);
    for (const l of listProjectLinks(db, projectId, kind)) {
      const to = r.resolve(l.to_kind, l.target);
      if (to !== l.to_id) setLinkTarget(db, l.id, to);
    }
  });
}

/**
 * Страницы изменились: `reparse` — у них поменялось тело (ссылки разбираются заново); в любом случае
 * пересчитываются цели ссылок на страницы (переименование, корзина, восстановление, новая страница).
 */
export function pagesChanged(db: DatabaseSync, projectId: number, reparse: number[] = []): void {
  withTx(db, () => {
    if (ensureLinks(db, projectId)) return;
    const r = new Resolver(db, projectId);
    for (const id of reparse) {
      const p = getPage(db, id);
      if (p && p.project_id === projectId) replaceLinksFrom(db, projectId, "page", String(id), linkRows(p.body, r));
    }
    refreshTargets(db, projectId, "page");
  });
}

/** Задача создана или изменено её тело: ссылки из тела разбираются заново; новая задача «оживляет» ссылки на неё. */
export function taskChanged(db: DatabaseSync, projectId: number, taskId: string, opts: { created?: boolean } = {}): void {
  withTx(db, () => {
    if (ensureLinks(db, projectId)) return;
    const t = getLinkTask(db, projectId, taskId);
    if (t) replaceLinksFrom(db, projectId, "task", t.id, linkRows(t.body, new Resolver(db, projectId)));
    if (opts.created) refreshTargets(db, projectId, "task");
  });
}

/** Задачи удалены: их ссылки уходят, ссылки на них становятся пустыми. */
export function tasksRemoved(db: DatabaseSync, projectId: number, taskIds: string[]): void {
  if (taskIds.length === 0) return;
  withTx(db, () => {
    if (ensureLinks(db, projectId)) return;
    for (const id of taskIds) deleteLinksFrom(db, projectId, "task", id);
    refreshTargets(db, projectId, "task");
  });
}

/** Готовит ссылки проекта к чтению: разбор при первом обращении и цели-агенты (агенты меняются вне базы знаний). */
export function prepareLinks(db: DatabaseSync, projectId: number): void {
  withTx(db, () => {
    ensureLinks(db, projectId);
    refreshTargets(db, projectId, "agent");
  });
}

// --- чтение

/** Подпись агента «роль · модель»: роль команды или вид прав, модель или движок. */
export function agentSubtitle(db: DatabaseSync, a: Agent): string {
  const role = a.role_id !== undefined ? getRole(db, a.role_id)?.title : undefined;
  return `${role ?? a.role} · ${a.model ?? a.engine}`;
}

function linkOut(db: DatabaseSync, projectId: number, l: KbLinkRow): KbLinkOut {
  const out: KbLinkOut = {
    kind: l.to_kind,
    target: l.target,
    label: l.label,
    to_id: null,
    title: null,
    status: null,
    subtitle: null,
  };
  if (l.to_id === null) return out;
  if (l.to_kind === "page") {
    const p = getPage(db, Number(l.to_id));
    if (p && p.project_id === projectId && p.deleted === null) return { ...out, to_id: l.to_id, title: p.title };
  } else if (l.to_kind === "task") {
    const t = getLinkTask(db, projectId, l.to_id);
    if (t) return { ...out, to_id: t.id, title: t.title, status: t.status };
  } else {
    const a = getAgent(db, Number(l.to_id));
    if (a) return { ...out, to_id: l.to_id, title: a.name, subtitle: agentSubtitle(db, a) };
  }
  return out;
}

/** Источник ссылки, если он жив: страница не в корзине или существующая задача. */
type Source = { kind: KbLinkSourceKind; id: string; title: string; body: string; status: KbBacklink["status"] };

export function linkSource(db: DatabaseSync, projectId: number, kind: KbLinkSourceKind, id: string): Source | null {
  if (kind === "page") {
    const p = getPage(db, Number(id));
    if (!p || p.project_id !== projectId || p.deleted !== null) return null;
    return { kind, id, title: p.title, body: p.body, status: null };
  }
  const t = getLinkTask(db, projectId, id);
  return t ? { kind, id, title: t.title, body: t.body, status: t.status } : null;
}

function backlinks(db: DatabaseSync, projectId: number, kind: KbLinkKind, id: string): KbBacklink[] {
  const out: KbBacklink[] = [];
  const seen = new Set<string>();
  for (const l of listLinksTo(db, projectId, kind, id)) {
    const key = `${l.from_kind}:${l.from_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const src = linkSource(db, projectId, l.from_kind, l.from_id);
    if (!src) continue;
    out.push({
      from_kind: src.kind,
      from_id: src.id,
      title: src.title,
      status: src.status,
      context: kbLinkContext(src.body, l.pos, l.pos_end),
    });
  }
  return out;
}

/** Исходящие ссылки страницы и кто ссылается на неё. */
export function pageLinks(db: DatabaseSync, projectId: number, pageId: number): KbLinks {
  prepareLinks(db, projectId);
  const id = String(pageId);
  return {
    links: listLinksFrom(db, projectId, "page", id).map((l) => linkOut(db, projectId, l)),
    backlinks: backlinks(db, projectId, "page", id),
  };
}

/** Исходящие ссылки из тела задачи и кто ссылается на неё. */
export function taskLinks(db: DatabaseSync, projectId: number, taskId: string): KbLinks {
  prepareLinks(db, projectId);
  return {
    links: listLinksFrom(db, projectId, "task", taskId).map((l) => linkOut(db, projectId, l)),
    backlinks: backlinks(db, projectId, "task", taskId),
  };
}
