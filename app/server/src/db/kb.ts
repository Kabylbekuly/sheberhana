import type { DatabaseSync } from "node:sqlite";
import {
  KbPageSchema,
  KbProposalSchema,
  KbQuestionSchema,
  KbUpkeepModeSchema,
  KbVersionListItemSchema,
  KbVersionSchema,
} from "@sheberhana/shared";
import type {
  KbAuthorKind,
  KbPage,
  KbPageKind,
  KbProposal,
  KbProposalStatus,
  KbQuestion,
  KbQuestionStatus,
  KbUpkeepMode,
  KbVersion,
  KbVersionListItem,
} from "@sheberhana/shared";
import { withTx } from "./tx.ts";

// Ссылки [[...]] — в kb-links.ts; реэкспорт для прежних импортов из db/kb.ts.
export {
  deleteLinksFrom,
  deleteProjectLinks,
  getLinkTask,
  linksIndexed,
  listLinkTasks,
  listLinksFrom,
  listLinksTo,
  listProjectLinks,
  markLinksIndexed,
  replaceLinksFrom,
  setLinkTarget,
} from "./kb-links.ts";
export type { KbLinkRow, LinkTask, NewKbLink } from "./kb-links.ts";

// Слой базы знаний: только SQL и разбор строк через схемы. Правила (глубина, конфликты версий, корзина) —
// в слое выше.

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

// --- страницы

export type NewKbPage = {
  project_id: number;
  parent_id: number | null;
  kind: KbPageKind;
  title: string;
  body: string;
  position: number;
  author: string;
  author_kind: KbAuthorKind;
  /** Пометка к версии 1, по умолчанию пусто. */
  note?: string;
  created: string;
  role?: string | null;
  sources?: string[];
};

export type KbPagePatch = Partial<
  Pick<
    KbPage,
    | "parent_id"
    | "kind"
    | "title"
    | "body"
    | "position"
    | "version"
    | "updated_by"
    | "updated_by_kind"
    | "deleted"
    | "updated"
    | "role"
    | "sources"
    | "stale_by"
  >
>;

const PAGE_COLS = [
  "parent_id",
  "kind",
  "title",
  "body",
  "position",
  "version",
  "updated_by",
  "updated_by_kind",
  "deleted",
  "updated",
  "role",
  "sources",
  "stale_by",
] as const;

function parseSources(raw: unknown): string[] {
  try {
    const v: unknown = JSON.parse(typeof raw === "string" ? raw : "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toPage(row: Row): KbPage {
  // stale_by — только у устаревшей страницы: у свежей поля нет, как до миграции 39
  const { stale_by, ...rest } = row;
  return KbPageSchema.parse({
    ...rest,
    parent_id: row.parent_id ?? null,
    deleted: row.deleted ?? null,
    role: row.role ?? null,
    sources: parseSources(row.sources),
    ...(typeof stale_by === "string" && stale_by !== "" ? { stale_by } : {}),
  });
}

export function getPage(db: DatabaseSync, id: number): KbPage | undefined {
  const row = db.prepare("SELECT * FROM kb_pages WHERE id = ?").get(id);
  return row ? toPage(row) : undefined;
}

export function insertPage(db: DatabaseSync, page: NewKbPage): KbPage {
  return withTx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO kb_pages (project_id, parent_id, kind, title, body, position, version, updated_by, updated_by_kind, deleted, created, updated, role, sources)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        page.project_id,
        page.parent_id,
        page.kind,
        page.title,
        page.body,
        page.position,
        page.author,
        page.author_kind,
        page.created,
        page.created,
        page.role ?? null,
        JSON.stringify(page.sources ?? []),
      );
    const id = Number(res.lastInsertRowid);
    insertVersion(db, {
      page_id: id,
      version: 1,
      title: page.title,
      kind: page.kind,
      body: page.body,
      author: page.author,
      author_kind: page.author_kind,
      note: page.note ?? "",
      created: page.created,
    });
    return getPage(db, id)!;
  });
}

/** Страницы проекта по parent_id, position, id; `deleted: true` — вместе со страницами из корзины. */
export function listPages(db: DatabaseSync, projectId: number, opts: { deleted: boolean }): KbPage[] {
  const where = opts.deleted ? "" : " AND deleted IS NULL";
  return db
    .prepare(`SELECT * FROM kb_pages WHERE project_id = ?${where} ORDER BY parent_id, position, id`)
    .all(projectId)
    .map(toPage);
}

/**
 * Пишет поля страницы как есть: версию и авторство выставляет вызывающий.
 * Новая версия (`version` в правке) снимает пометку «устарела», если её не задали явно.
 */
export function updatePageRow(db: DatabaseSync, id: number, patch: KbPagePatch): KbPage {
  const sets: string[] = [];
  const values: SqlValue[] = [];
  const full: KbPagePatch = patch.version !== undefined && patch.stale_by === undefined ? { ...patch, stale_by: null } : patch;
  for (const col of PAGE_COLS) {
    const v = full[col];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(col === "sources" ? JSON.stringify(v) : (v as SqlValue));
  }
  if (sets.length > 0) db.prepare(`UPDATE kb_pages SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  const page = getPage(db, id);
  if (!page) throw new Error(`Страница ${id} не найдена`);
  return page;
}

// --- версии

export function insertVersion(db: DatabaseSync, v: KbVersion): void {
  db.prepare(
    `INSERT INTO kb_versions (page_id, version, title, kind, body, author, author_kind, note, created)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(v.page_id, v.version, v.title, v.kind, v.body, v.author, v.author_kind, v.note, v.created);
}

/** Версии страницы, новые сначала, без тела. */
export function listVersions(db: DatabaseSync, pageId: number): KbVersionListItem[] {
  return db
    .prepare(
      `SELECT page_id, version, title, kind, author, author_kind, note, created
       FROM kb_versions WHERE page_id = ? ORDER BY version DESC`,
    )
    .all(pageId)
    .map((r) => KbVersionListItemSchema.parse(r));
}

export function getVersion(db: DatabaseSync, pageId: number, version: number): KbVersion | undefined {
  const row = db
    .prepare(
      `SELECT page_id, version, title, kind, body, author, author_kind, note, created
       FROM kb_versions WHERE page_id = ? AND version = ?`,
    )
    .get(pageId, version);
  return row ? KbVersionSchema.parse(row) : undefined;
}

// --- предложения

/** plan_id правки из задачи в API; в базе — NULL. */
export const NO_PLAN = 0;

/** plan_id: null или NO_PLAN — правка не из плана (тогда нужен task_id). */
export type NewKbProposal = Omit<KbProposal, "id" | "status" | "decided" | "plan_id"> & { plan_id: number | null };

/** role и sources — необязательные поля: у предложений без роли (lead) их нет в ответе, как до миграции 40. */
function toProposal(row: Row): KbProposal {
  // task_id — только у правки из задачи: у предложений плана поля нет, как до миграции 39
  const { task_id, role, sources: rawSources, ...rest } = row;
  const sources = parseSources(rawSources);
  return KbProposalSchema.parse({
    ...rest,
    // в API plan_id остаётся числом: у правки из задачи (plan_id NULL) — 0
    plan_id: row.plan_id ?? NO_PLAN,
    page_id: row.page_id ?? null,
    parent_id: row.parent_id ?? null,
    base_version: row.base_version ?? null,
    decided: row.decided ?? null,
    ...(typeof role === "string" ? { role } : {}),
    ...(sources.length > 0 ? { sources } : {}),
    ...(typeof task_id === "string" && task_id !== "" ? { task_id } : {}),
  });
}

export function getProposal(db: DatabaseSync, id: number): KbProposal | undefined {
  const row = db.prepare("SELECT * FROM kb_proposals WHERE id = ?").get(id);
  return row ? toProposal(row) : undefined;
}

export function insertProposal(db: DatabaseSync, p: NewKbProposal): KbProposal {
  const res = db
    .prepare(
      `INSERT INTO kb_proposals (project_id, plan_id, page_id, file, title, kind, parent_id, body, base_version, status, created, task_id, role, sources)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    )
    .run(
      p.project_id,
      p.plan_id === NO_PLAN ? null : p.plan_id,
      p.page_id,
      p.file,
      p.title,
      p.kind,
      p.parent_id,
      p.body,
      p.base_version,
      p.created,
      p.task_id ?? null,
      p.role ?? null,
      JSON.stringify(p.sources ?? []),
    );
  return getProposal(db, Number(res.lastInsertRowid))!;
}

/** Ждущие решения предложения плана в порядке появления. */
export function listPendingProposals(db: DatabaseSync, planId: number): KbProposal[] {
  return db
    .prepare("SELECT * FROM kb_proposals WHERE plan_id = ? AND status = 'pending' ORDER BY id")
    .all(planId)
    .map(toProposal);
}

/** Предложения плана в порядке появления. */
export function listProposals(db: DatabaseSync, planId: number): KbProposal[] {
  return db.prepare("SELECT * FROM kb_proposals WHERE plan_id = ? ORDER BY id").all(planId).map(toProposal);
}

/** Правки базы из задачи (папка kb-out) в порядке появления. */
export function listTaskProposals(db: DatabaseSync, projectId: number, taskId: string): KbProposal[] {
  return db
    .prepare("SELECT * FROM kb_proposals WHERE project_id = ? AND task_id = ? ORDER BY id")
    .all(projectId, taskId)
    .map(toProposal);
}

// --- настройка проекта: правки базы после влития

export function getKbUpkeepMode(db: DatabaseSync, projectId: number): KbUpkeepMode {
  const row = db.prepare("SELECT kb_upkeep FROM projects WHERE id = ?").get(projectId);
  const v = KbUpkeepModeSchema.safeParse(row?.kb_upkeep);
  return v.success ? v.data : "apply";
}

export function setKbUpkeepMode(db: DatabaseSync, projectId: number, mode: KbUpkeepMode): void {
  db.prepare("UPDATE projects SET kb_upkeep = ? WHERE id = ?").run(mode, projectId);
}

export function setProposalStatus(
  db: DatabaseSync,
  id: number,
  status: KbProposalStatus,
  decided: string | null,
): KbProposal {
  db.prepare("UPDATE kb_proposals SET status = ?, decided = ? WHERE id = ?").run(status, decided, id);
  const p = getProposal(db, id);
  if (!p) throw new Error(`Предложение ${id} не найдено`);
  return p;
}

// --- вопросы

export type NewKbQuestion = {
  project_id: number;
  page_id: number | null;
  plan_id: number | null;
  text: string;
  asked_by: string;
  created: string;
};

function toQuestion(row: Row): KbQuestion {
  return KbQuestionSchema.parse({
    ...row,
    page_id: row.page_id ?? null,
    plan_id: row.plan_id ?? null,
    answered_by: row.answered_by ?? null,
    answered: row.answered ?? null,
  });
}

export function getQuestion(db: DatabaseSync, id: number): KbQuestion | undefined {
  const row = db.prepare("SELECT * FROM kb_questions WHERE id = ?").get(id);
  return row ? toQuestion(row) : undefined;
}

export function insertQuestion(db: DatabaseSync, q: NewKbQuestion): KbQuestion {
  const res = db
    .prepare(
      `INSERT INTO kb_questions (project_id, page_id, plan_id, text, asked_by, status, created)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`,
    )
    .run(q.project_id, q.page_id, q.plan_id, q.text, q.asked_by, q.created);
  return getQuestion(db, Number(res.lastInsertRowid))!;
}

/** Вопросы проекта в порядке появления; `status` — только с этим статусом. */
export function listQuestions(db: DatabaseSync, projectId: number, status?: KbQuestionStatus): KbQuestion[] {
  if (status === undefined) {
    return db.prepare("SELECT * FROM kb_questions WHERE project_id = ? ORDER BY id").all(projectId).map(toQuestion);
  }
  return db
    .prepare("SELECT * FROM kb_questions WHERE project_id = ? AND status = ? ORDER BY id")
    .all(projectId, status)
    .map(toQuestion);
}

export function answerQuestionRow(
  db: DatabaseSync,
  id: number,
  a: { answer: string; answered_by: string; answered: string },
): KbQuestion {
  db.prepare("UPDATE kb_questions SET status = 'answered', answer = ?, answered_by = ?, answered = ? WHERE id = ?").run(
    a.answer,
    a.answered_by,
    a.answered,
    id,
  );
  const q = getQuestion(db, id);
  if (!q) throw new Error(`Вопрос ${id} не найден`);
  return q;
}

export function countOpenQuestions(db: DatabaseSync, projectId: number): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM kb_questions WHERE project_id = ? AND status = 'open'").get(projectId);
  return Number(row!.n);
}
