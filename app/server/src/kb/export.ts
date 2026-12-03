import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { KB_PAGE_KIND_LABEL, kbBodyIsBlank } from "@sheberhana/shared";
import type { KbPage, KbQuestion } from "@sheberhana/shared";
import { listPages, listQuestions } from "../db/kb.ts";
import { pathsOverlap } from "./upkeep.ts";

/**
 * Выгрузка базы знаний проекта файлами Markdown: агенты читают файлы, а не API.
 * Формат один для исполнителя, проверяющего и lead.
 */

export interface KbExport {
  dir: string;
  /** Оглавление — тот же текст, что в INDEX.md. */
  toc: string;
  /** Сколько страниц выгружено. */
  pages: number;
  /** Страницы по задаче — читать первыми (по scope, затем страницы роли); пусто — отбора нет. */
  first?: string;
  /** Оглавление остальных страниц, когда есть `first`. */
  rest?: string;
}

/** Что делает агент: пути scope задачи и ключ его роли — по ним страницы идут в задании первыми. */
export interface KbFocus {
  scope?: readonly string[];
  role?: string | null;
}

const pageFile = (id: number) => `page-${id}.md`;

function staleMark(p: KbPage): string {
  return p.stale_by ? ` (устарела после [[${p.stale_by}]])` : "";
}

/** Страницы по задаче: сначала те, чьи sources пересекаются со scope, затем страницы роли агента. */
export function focusPages(pages: KbPage[], focus: KbFocus): { page: KbPage; why: string }[] {
  const scope = (focus.scope ?? []).filter((s) => s.trim() !== "");
  const role = focus.role?.trim() ?? "";
  const out: { page: KbPage; why: string }[] = [];
  const seen = new Set<number>();
  for (const p of pages) {
    if (scope.length === 0) break;
    const hits = (p.sources ?? []).filter((s) => scope.some((x) => pathsOverlap(s, x)));
    if (hits.length === 0) continue;
    out.push({ page: p, why: `источники: ${hits.join(", ")}` });
    seen.add(p.id);
  }
  if (role !== "") {
    for (const p of pages) {
      if (seen.has(p.id) || (p.role ?? "") !== role) continue;
      out.push({ page: p, why: `страница роли ${role}` });
      seen.add(p.id);
    }
  }
  return out;
}

function pageText(p: KbPage): string {
  const head = [
    "---",
    `page: ${p.id}`,
    `title: ${p.title}`,
    `kind: ${p.kind}`,
    `parent: ${p.parent_id ?? ""}`,
    `version: ${p.version}`,
    "---",
  ];
  return `${head.join("\n")}\n${p.body}`;
}

function tocLine(p: KbPage): string {
  return `- [${p.title}](${pageFile(p.id)}) — ${KB_PAGE_KIND_LABEL[p.kind].toLowerCase()} · версия ${p.version}${staleMark(p)}`;
}

/** Оглавление деревом; страница, чей родитель не среди живых, считается корневой. */
function tocText(pages: KbPage[]): string {
  const ids = new Set(pages.map((p) => p.id));
  const kids = new Map<number | null, KbPage[]>();
  for (const p of pages) {
    const key = p.parent_id !== null && ids.has(p.parent_id) ? p.parent_id : null;
    const list = kids.get(key) ?? [];
    list.push(p);
    kids.set(key, list);
  }
  const lines: string[] = [];
  const walk = (parent: number | null, depth: number) => {
    for (const p of kids.get(parent) ?? []) {
      const blank = kbBodyIsBlank(p.body) ? " (пусто)" : "";
      lines.push(`${"  ".repeat(depth)}${tocLine(p)}${blank}`);
      walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n");
}

function questionsText(qs: KbQuestion[]): string {
  const answered = qs.filter((q) => q.status === "answered");
  const open = qs.filter((q) => q.status !== "answered");
  const out: string[] = ["# Вопросы владельцу"];
  if (answered.length > 0) {
    out.push("", "## Отвеченные");
    for (const q of answered) {
      out.push("", `### Вопрос ${q.id}`, q.text, "", `Ответ${q.answered_by ? ` (${q.answered_by})` : ""}:`, q.answer);
    }
  }
  if (open.length > 0) {
    out.push("", "## Открытые");
    for (const q of open) out.push("", `### Вопрос ${q.id}`, q.text);
  }
  return `${out.join("\n")}\n`;
}

/** Очищает папку и пишет выгрузку заново; `null` — живых страниц нет, папка удалена. */
/**
 * Очищает папку и пишет выгрузку заново; `null` — живых страниц нет, папка удалена.
 * С `focus` — в ответе отдельно страницы по задаче (`first`) и оглавление остальных (`rest`); файлы те же.
 */
export async function exportKb(db: DatabaseSync, projectId: number, dir: string, focus?: KbFocus): Promise<KbExport | null> {
  const pages = listPages(db, projectId, { deleted: false });
  await fs.rm(dir, { recursive: true, force: true });
  if (pages.length === 0) return null;
  await fs.mkdir(dir, { recursive: true });
  const toc = tocText(pages);
  await fs.writeFile(path.join(dir, "INDEX.md"), `# База знаний\n\n${toc}\n`);
  for (const p of pages) await fs.writeFile(path.join(dir, pageFile(p.id)), pageText(p));
  const qs = listQuestions(db, projectId);
  if (qs.length > 0) await fs.writeFile(path.join(dir, "QUESTIONS.md"), questionsText(qs));
  const out: KbExport = { dir, toc, pages: pages.length };
  const picked = focus ? focusPages(pages, focus) : [];
  if (picked.length > 0) {
    const ids = new Set(picked.map((x) => x.page.id));
    out.first = picked.map((x) => `${tocLine(x.page)} — ${x.why}`).join("\n");
    out.rest = tocText(pages.filter((p) => !ids.has(p.id)));
  }
  return out;
}

/** Абзац для задания агента; `kbOut` — папка, куда исполнитель кладёт новые версии страниц своего раздела. */
export function kbPromptBlock(r: KbExport, opts: { kbOut?: string } = {}): string {
  const lines = [`База знаний проекта (только чтение, не меняй эти файлы): ${r.dir}.`];
  if (r.first) {
    lines.push(`Сначала прочитай страницы по твоей задаче:`, r.first);
    if (r.rest) lines.push(`Остальные страницы (оглавление):`, r.rest);
  } else {
    lines.push(`Оглавление:`, r.toc);
  }
  lines.push(
    `Ответы владельца на вопросы — ${path.join(r.dir, "QUESTIONS.md")}.`,
    `Сверяйся с требованиями и решениями; если задача им противоречит — поставь на паузу с причиной.`,
  );
  if (opts.kbOut) {
    lines.push(
      `Если ты поменял то, что описано на странице своего раздела (схему, API, экраны), положи её новую версию в ${opts.kbOut}/<id-страницы>.md: ` +
        `скопируй файл страницы из выгрузки вместе с шапкой (не меняй в шапке page и version) и поправь текст. ` +
        `После влития задачи сервис применит её новой версией страницы; без правки страница, чьи источники ты изменил, будет помечена «устарела».`,
    );
  }
  return lines.join("\n");
}
