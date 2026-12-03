import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  KB_BODY_MAX,
  KB_ROLE_MAX,
  KB_SOURCE_MAX,
  KB_SOURCES_MAX,
  KB_TITLE_MAX,
  KbPageKindSchema,
  KbRoleSchema,
  KbSourcesSchema,
} from "@sheberhana/shared";
import type { KbAcceptAllResult, KbPageKind, KbProposal, KbProposalDecision, KbProposalView, Plan, PlanFileError } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import {
  getPage,
  getProposal,
  insertProposal,
  listPendingProposals,
  listProposals,
  listTaskProposals,
  setProposalStatus,
} from "../db/kb.ts";
import { getTask } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import { diffLines } from "./diff.ts";
import { createPage, updatePage } from "./pages.ts";
import type { KbAuthor } from "./pages.ts";

// Предложенные правки базы знаний: lead пишет файлы в `<папка плана>/kb/`, владелец принимает или отклоняет.
// Формат файла — как в выгрузке (`page-<id>.md`): шапка `page/title/kind/parent/version`, дальше тело.

const LEAD: KbAuthor = { name: "lead", kind: "agent" };
const MAX_FILE = 1024 * 1024;
/** Имя подпапки плана с предложениями; в file_errors файлы идут как `kb/<имя>`. */
export const KB_PROPOSALS_DIR = "kb";

export interface ProposalFile {
  /** null — новая страница. */
  page: number | null;
  title: string | null;
  kind: KbPageKind | null;
  parent: number | null;
  version: number | null;
  body: string;
  /** Ключ роли из шапки (`role: …`); нет — null. */
  role?: string | null;
  /** Пути-источники из шапки (`sources: a, b`); нет — пусто. */
  sources?: string[];
}

/** Роль и источники по умолчанию для предложений одного запуска и приставка имени файла. */
export interface CollectOptions {
  /** Роль запуска: перекрывает `role:` из шапки. */
  role?: string | undefined;
  /** Источники, если в шапке их нет. */
  sources?: string[] | undefined;
  /** Приставка файла в предложении и file_errors; по умолчанию `kb`. */
  prefix?: string | undefined;
}

function intField(v: string | undefined, name: string): { ok: number | null } | { error: string } {
  const s = (v ?? "").trim();
  if (s === "") return { ok: null };
  if (!/^\d+$/.test(s)) return { error: `поле ${name}: «${s}» — не число` };
  return { ok: Number(s) };
}

/** Разбор файла предложения без обращения к базе. */
export function parseProposalFile(text: string): ProposalFile | { error: string } {
  const clean = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) return { error: "нет шапки (строки --- в начале и конце полей page/title/kind/parent/version)" };
  const fields: Record<string, string> = {};
  for (const l of lines.slice(1, end)) {
    const c = l.indexOf(":");
    if (c <= 0) continue;
    const key = l.slice(0, c).trim();
    if (key in fields) continue;
    fields[key] = l.slice(c + 1).trim();
  }
  const page = intField(fields.page, "page");
  if ("error" in page) return page;
  const parent = intField(fields.parent, "parent");
  if ("error" in parent) return parent;
  const version = intField(fields.version, "version");
  if ("error" in version) return version;
  let kind: KbPageKind | null = null;
  const rawKind = (fields.kind ?? "").trim();
  if (rawKind !== "") {
    const k = KbPageKindSchema.safeParse(rawKind);
    if (!k.success) return { error: `неверный kind «${rawKind}» — нужен один из ${KbPageKindSchema.options.join(", ")}` };
    kind = k.data;
  }
  const title = (fields.title ?? "").trim();
  if (title.length > KB_TITLE_MAX) return { error: `заголовок длиннее ${KB_TITLE_MAX} знаков` };
  const body = lines.slice(end + 1).join("\n");
  if (body.length > KB_BODY_MAX) return { error: `текст длиннее ${KB_BODY_MAX} знаков` };
  if (page.ok === null && title === "") return { error: "новая страница без title" };
  const out: ProposalFile = { page: page.ok, title: title === "" ? null : title, kind, parent: parent.ok, version: version.ok, body };
  const rawRole = (fields.role ?? "").trim();
  if (rawRole !== "") {
    const r = KbRoleSchema.safeParse(rawRole);
    if (!r.success) return { error: `поле role: длиннее ${KB_ROLE_MAX} знаков` };
    out.role = r.data;
  }
  const rawSources = (fields.sources ?? "").trim();
  if (rawSources !== "") {
    const list = rawSources.split(",").map((s) => s.trim()).filter((s) => s !== "");
    const s = KbSourcesSchema.safeParse(list);
    if (!s.success) return { error: `поле sources: не больше ${KB_SOURCES_MAX} путей, каждый до ${KB_SOURCE_MAX} знаков` };
    out.sources = s.data;
  }
  return out;
}

/** Читает `<dir>/*.md` и заводит предложения плана. Ошибки — с `file: "kb/<имя>"` (или своей приставкой). */
export async function collectKbProposals(
  db: DatabaseSync,
  plan: Pick<Plan, "id" | "project_id">,
  dir: string,
  opts: CollectOptions = {},
): Promise<{ created: KbProposal[]; errors: PlanFileError[] }> {
  const prefix = opts.prefix ?? KB_PROPOSALS_DIR;
  const out: { created: KbProposal[]; errors: PlanFileError[] } = { created: [], errors: [] };
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name).sort();
  } catch {
    return out;
  }
  const pid = plan.project_id;
  for (const name of names) {
    const file = `${prefix}/${name}`;
    const fail = (text: string) => out.errors.push({ file, text });
    let text: string;
    try {
      const path = join(dir, name);
      if ((await stat(path)).size > MAX_FILE) {
        fail("файл больше 1 МБ");
        continue;
      }
      text = await readFile(path, "utf8");
    } catch (e) {
      fail(`не удалось прочитать файл: ${(e as Error).message}`);
      continue;
    }
    const parsed = parseProposalFile(text);
    if ("error" in parsed) {
      fail(parsed.error);
      continue;
    }
    const role = opts.role ?? parsed.role ?? null;
    const sources = parsed.sources ?? opts.sources ?? [];
    const meta = { ...(role !== null ? { role } : {}), ...(sources.length > 0 ? { sources } : {}) };
    try {
      if (parsed.page !== null) {
        const page = getPage(db, parsed.page);
        if (!page || page.project_id !== pid) {
          fail(`страница ${parsed.page} не найдена в проекте`);
          continue;
        }
        if (page.deleted !== null) {
          fail(`страница ${parsed.page} в корзине`);
          continue;
        }
        const title = parsed.title ?? page.title;
        const kind = parsed.kind ?? page.kind;
        if (parsed.body === page.body && title === page.title && kind === page.kind) continue;
        out.created.push(
          insertProposal(db, {
            project_id: pid,
            plan_id: plan.id,
            page_id: page.id,
            file,
            title,
            kind,
            parent_id: page.parent_id,
            body: parsed.body,
            base_version: parsed.version ?? page.version,
            created: nowSecond(),
            ...meta,
          }),
        );
      } else {
        if (parsed.parent !== null) {
          const parent = getPage(db, parsed.parent);
          if (!parent || parent.project_id !== pid || parent.deleted !== null) {
            fail(`родительская страница ${parsed.parent} не найдена`);
            continue;
          }
        }
        out.created.push(
          insertProposal(db, {
            project_id: pid,
            plan_id: plan.id,
            page_id: null,
            file,
            title: parsed.title!,
            kind: parsed.kind ?? "free",
            parent_id: parsed.parent,
            body: parsed.body,
            base_version: null,
            created: nowSecond(),
            ...meta,
          }),
        );
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }
  return out;
}

/** Предложение с текущей страницей и разницей против неё. */
export function proposalView(db: DatabaseSync, p: KbProposal): KbProposalView {
  const page = p.page_id !== null ? getPage(db, p.page_id) : undefined;
  const current = page ? { title: page.title, kind: page.kind, body: page.body, version: page.version } : null;
  return {
    ...p,
    current,
    diff: diffLines(current?.body ?? "", p.body),
    stale: current !== null && current.version !== p.base_version,
  };
}

export function listPlanProposals(db: DatabaseSync, planId: number): KbProposalView[] {
  return listProposals(db, planId).map((p) => proposalView(db, p));
}

/** Правки базы из задачи (kb-out), которые ждут решения владельца или уже решены. */
export function listTaskKbProposals(db: DatabaseSync, projectId: number, taskId: string): KbProposalView[] {
  return listTaskProposals(db, projectId, taskId).map((p) => proposalView(db, p));
}

function pendingProposal(db: DatabaseSync, projectId: number, id: number): KbProposal {
  const p = getProposal(db, id);
  if (!p || p.project_id !== projectId) throw new BoardError("not_found", `Предложение ${id} не найдено`);
  if (p.status !== "pending") {
    throw new BoardError("conflict", `Предложение ${id} уже ${p.status === "accepted" ? "принято" : "отклонено"}`);
  }
  return p;
}

/**
 * Принимает предложение: правка — новая версия страницы от lead (без проверки base_version: владелец видел
 * разницу против текущей версии), новая страница — создаётся от lead.
 */
export function acceptProposal(db: DatabaseSync, projectId: number, id: number): KbProposalDecision {
  return withTx(db, () => {
    const p = pendingProposal(db, projectId, id);
    // у предложения роли автор страницы — роль, иначе lead; роль и источники переходят на страницу
    const author: KbAuthor = p.role ? { name: p.role, kind: "agent" } : LEAD;
    const meta = { ...(p.role ? { role: p.role } : {}), ...(p.sources && p.sources.length > 0 ? { sources: p.sources } : {}) };
    let page;
    if (p.page_id !== null) {
      const cur = getPage(db, p.page_id);
      if (!cur || cur.project_id !== projectId) throw new BoardError("conflict", `Страницы ${p.page_id} больше нет`);
      if (cur.deleted !== null) throw new BoardError("conflict", `Страница ${p.page_id} в корзине`);
      // правка из задачи (kb-out) — от её исполнителя с заметкой «по [[ID]]», из плана — от lead
      const fromTask = p.task_id ? p.task_id : null;
      const owner = fromTask ? getTask(db, projectId, fromTask)?.owner : undefined;
      page = updatePage(
        db,
        projectId,
        p.page_id,
        { title: p.title, kind: p.kind, body: p.body, note: fromTask ? `по [[${fromTask}]]` : `правка из плана №${p.plan_id}`, ...meta },
        fromTask ? { name: owner || "agent", kind: "agent" } : author,
      );
    } else {
      page = createPage(db, projectId, { title: p.title, kind: p.kind, parent_id: p.parent_id, body: p.body, ...meta }, author);
    }
    const proposal = setProposalStatus(db, p.id, "accepted", nowSecond());
    return { proposal, page };
  });
}

/**
 * «Принять всё»: каждое ждущее предложение плана принимается своей транзакцией; не принятые (страница
 * в корзине или удалена, неверные данные) остаются ждать и попадают в failed. Повторный вызов — пустой итог.
 */
export function acceptAllProposals(db: DatabaseSync, projectId: number, planId: number): KbAcceptAllResult {
  const out: KbAcceptAllResult = { accepted: [], failed: [] };
  for (const p of listPendingProposals(db, planId)) {
    if (p.project_id !== projectId) continue;
    try {
      out.accepted.push(acceptProposal(db, projectId, p.id));
    } catch (e) {
      out.failed.push({ id: p.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

export function rejectProposal(db: DatabaseSync, projectId: number, id: number): KbProposalDecision {
  return withTx(db, () => {
    const p = pendingProposal(db, projectId, id);
    return { proposal: setProposalStatus(db, p.id, "rejected", nowSecond()), page: null };
  });
}
