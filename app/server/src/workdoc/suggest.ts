import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DocVariantSchema, WORK_DOC_VARIANTS_MAX } from "@sheberhana/shared";
import type { DocSuggestResult, DocVariant, Task, TaskStatus } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getProjectRouting, getRouting } from "../db/routing.ts";
import { listTasks } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { runLead } from "../planning/lead-run.ts";
import { suggestPrompt } from "./suggest-prompt.ts";
import { getWorkDoc } from "./store.ts";

// Варианты техлида для абзаца документа по ⌘K (SPR-54-SERVER-WORK_DOC_SUGGEST): короткий запуск лёгкой модели
// (правило `easy`) без задачи → JSON в последнем сообщении модели → 1–3 проверенных варианта. Расход — в runs/usage.
// В задание попадает текст участника, поэтому ход идёт без инструментов (textOnly — `claude --tools ""` — и readOnly
// для движков без поддержки textOnly: без записи и без команд доски) и в пустой рабочей папке вместо репозитория —
// инъекции нечем действовать.

export interface SuggestDeps {
  db: DatabaseSync;
  bus: EventBus;
  engines: Record<string, EngineAdapter>;
  /** Папка планов: рядом с ней — рабочие папки ходов `doc-suggest/`. Нет — conflict. */
  plansDir?: string | undefined;
  logsDir?: string | undefined;
  /** Потолок времени хода, мс (по умолчанию 120 с). */
  timeoutMs?: number | undefined;
}

export interface SuggestCall {
  projectId: number;
  docId: number;
  text: string;
  before?: string | undefined;
  /** Кто спрашивает (actorWho: `user:<id>`, `owner`, …) — для лимита на человека; нет — `owner`. */
  who?: string | undefined;
  signal?: AbortSignal | undefined;
}

/** Не больше стольких одновременных запросов вариантов на сервис. */
export const SUGGEST_CONCURRENT_MAX = 4;
/** Не больше стольких одновременных запросов вариантов от одного человека: один не займёт все слоты. */
export const SUGGEST_PER_USER_MAX = 2;
export const SUGGEST_TIMEOUT_MS = 120_000;
export const SUGGEST_MAX_TURNS = 4;
/** Сколько последних открытых задач видит техлид. */
export const SUGGEST_TASKS_MAX = 150;
const OPEN_STATUSES: TaskStatus[] = ["draft", "new", "work", "review", "hold"];
const LAST_TEXT_MAX = 300;

let active = 0;
const perUser = new Map<string, number>();

/** Сколько запросов вариантов идёт сейчас — всего или от одного человека (для тестов и диагностики). */
export function activeSuggests(who?: string): number {
  return who === undefined ? active : (perUser.get(who) ?? 0);
}

/** Движок и модель: правило easy проекта, иначе общее; движка правила нет — claude без модели; нет и его — conflict. */
export function suggestEngine(
  db: DatabaseSync,
  projectId: number,
  engines: Record<string, EngineAdapter>,
): { adapter: EngineAdapter; engine: string; model?: string } {
  const rule = getProjectRouting(db, projectId).rules.easy ?? getRouting(db).rules.easy;
  if (rule) {
    const adapter = engines[rule.engine];
    if (adapter) return { adapter, engine: rule.engine, model: rule.model };
  }
  const claude = engines.claude;
  if (claude) return { adapter: claude, engine: "claude" };
  throw new BoardError("conflict", "нет движка для вариантов");
}

/** Открытые задачи проекта, последние по созданию — первыми. */
function openTasks(db: DatabaseSync, projectId: number): Task[] {
  return listTasks(db, projectId, { status: OPEN_STATUSES }).sort((a, b) =>
    a.created === b.created ? (a.id < b.id ? 1 : -1) : a.created < b.created ? 1 : -1,
  );
}

/** Годные варианты из файла: битые пропускаются, append только на открытую задачу проекта, не больше трёх. */
export function pickVariants(raw: unknown, openIds: ReadonlySet<string>): DocVariant[] {
  const list = raw && typeof raw === "object" && Array.isArray((raw as { variants?: unknown }).variants)
    ? ((raw as { variants: unknown[] }).variants)
    : [];
  const out: DocVariant[] = [];
  for (const item of list) {
    const parsed = DocVariantSchema.safeParse(item);
    if (!parsed.success) continue;
    if (parsed.data.kind === "append" && !openIds.has(parsed.data.task_id ?? "")) continue;
    out.push(parsed.data);
    if (out.length >= WORK_DOC_VARIANTS_MAX) break;
  }
  return out;
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
}

/** JSON ответа из текста модели: весь текст, иначе последний огороженный блок, иначе от первой `{` до последней `}`. */
export function parseAnswer(text: string): unknown {
  const t = text.trim();
  if (t === "") return null;
  const whole = tryJson(t);
  if (whole !== null) return whole;
  const blocks = [...t.matchAll(/(`{3,})[^\n]*\n([\s\S]*?)\n\1/g)];
  for (const m of blocks.reverse()) {
    const v = tryJson(m[2]!.trim());
    if (v !== null) return v;
  }
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  return a >= 0 && b > a ? tryJson(t.slice(a, b + 1)) : null;
}

function lastLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return (lines.at(-1) ?? "").slice(0, LAST_TEXT_MAX);
}

export async function suggestVariants(deps: SuggestDeps, call: SuggestCall): Promise<DocSuggestResult> {
  const { db } = deps;
  const project = getProject(db, call.projectId);
  if (!project) throw new BoardError("not_found", `Проект ${call.projectId} не найден`);
  const doc = getWorkDoc(db, call.projectId, call.docId);
  if (!deps.plansDir) throw new BoardError("conflict", "планирование не настроено");
  const eng = suggestEngine(db, call.projectId, deps.engines);
  if (active >= SUGGEST_CONCURRENT_MAX) {
    throw new BoardError("conflict", `уже идут ${SUGGEST_CONCURRENT_MAX} запроса вариантов, подождите`);
  }
  const who = call.who ?? "owner";
  const mine = perUser.get(who) ?? 0;
  if (mine >= SUGGEST_PER_USER_MAX) {
    throw new BoardError("conflict", `у вас уже идут ${SUGGEST_PER_USER_MAX} запроса вариантов, подождите`);
  }

  active++;
  perUser.set(who, mine + 1);
  let dir: string | null = null;
  try {
    const parent = path.join(path.dirname(deps.plansDir), "doc-suggest");
    await fs.mkdir(parent, { recursive: true });
    dir = await fs.mkdtemp(path.join(parent, `p${project.id}-`));

    const tasks = openTasks(db, project.id);
    const openIds = new Set(tasks.map((t) => t.id));
    const prompt = suggestPrompt({
      project: project.name,
      doc: doc.title,
      text: call.text,
      before: call.before,
      tasks: tasks.slice(0, SUGGEST_TASKS_MAX).map((t) => ({ id: t.id, status: t.status, title: t.title })),
    });

    const timeout = AbortSignal.timeout(deps.timeoutMs ?? SUGGEST_TIMEOUT_MS);
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
    const res = await runLead(
      { db, bus: deps.bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: project.id,
        adapter: eng.adapter,
        engine: eng.engine,
        ...(eng.model ? { model: eng.model } : {}),
        agent: "lead",
        complexity: "easy",
        logLabel: `документ «${doc.title}» · варианты`,
        // пустая папка вместо репозитория, без outDir: писать модели некуда и незачем
        cwd: dir,
        readOnly: true,
        textOnly: true,
        prompt,
        maxTurns: SUGGEST_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: [],
        signal,
      },
    );

    const variants = pickVariants(parseAnswer(res.lastText), openIds);
    if (variants.length === 0) {
      if (res.outcome === "stopped") throw new BoardError("conflict", "техлид не успел предложить варианты");
      const said = lastLine(res.lastText) || lastLine(res.endError);
      throw new BoardError("conflict", `техлид не предложил вариантов${said ? `: ${said}` : ""}`);
    }
    return { variants, run_id: res.run.id };
  } finally {
    active--;
    const left = (perUser.get(who) ?? 1) - 1;
    if (left > 0) perUser.set(who, left);
    else perUser.delete(who);
    if (dir) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch (e) {
        console.error(`рабочая папка вариантов ${dir} не удалена — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}
