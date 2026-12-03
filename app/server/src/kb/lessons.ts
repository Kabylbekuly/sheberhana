import type { DatabaseSync } from "node:sqlite";
import { engineProvider } from "@sheberhana/shared";
import type { KbPage, TaskEvent } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { priceUsage, usageLine } from "../core/budget.ts";
import { getModelByKey } from "../db/agents.ts";
import { listPages } from "../db/kb.ts";
import { effectiveRouting, getProjectRouting, getRouting } from "../db/routing.ts";
import { getTask, getTaskDetail, updateTask } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { git } from "../git/exec.ts";
import { runLead } from "../planning/lead-run.ts";
import { createPage, updatePage } from "./pages.ts";
import type { KbAuthor } from "./pages.ts";
import { pathsOverlap } from "./upkeep.ts";

// Уроки из возвратов: после возврата задачи (с проверки, со слияния, от владельца, из линз) дешёвая модель пишет
// урок общего вида с масками путей на страницу базы знаний «Уроки»; повтор по смыслу — счётчик. Уроки, чьи маски
// пересекаются со scope задачи, попадают в её задание разделом «## Уроки по этим файлам».

export const LESSONS_TITLE = "Уроки";
/** Кто пишет заметки об уроке в журнал задачи; заметка после возврата — урок по нему уже разобран. */
export const LESSON_WHO = "lesson";
/** Сколько уроков попадает в задание. */
export const LESSONS_IN_TASK = 10;
const AUTHOR: KbAuthor = { name: "sheberhana", kind: "agent" };
const RETURN_KINDS = new Set(["reject", "bounced", "owner_return"]);
const TEXT_MAX = 300;
const MASKS_MAX = 10;
const DIFF_MAX = 20_000;
const REASON_MAX = 4_000;

export interface Lesson {
  text: string;
  masks: string[];
  /** Задача, по возврату которой урок записан впервые. */
  task: string;
  /** Сколько раз урок встречался (1 — впервые). */
  count: number;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

const LINE_RE = /^- (.+?) · пути: (.+?) · \[\[([^\]]+)\]\] · повторов: (\d+)\s*$/;

/** Строки уроков страницы; чужие строки (правка владельца) пропускаются. */
export function parseLessons(body: string): Lesson[] {
  const out: Lesson[] = [];
  for (const line of body.split("\n")) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const masks = [...m[2]!.matchAll(/`([^`]+)`/g)].map((x) => x[1]!.trim()).filter((x) => x !== "");
    if (masks.length === 0) continue;
    out.push({ text: m[1]!, masks, task: m[3]!, count: Number(m[4]) });
  }
  return out;
}

export function lessonLine(l: Lesson): string {
  return `- ${l.text} · пути: ${l.masks.map((m) => `\`${m}\``).join(", ")} · [[${l.task}]] · повторов: ${l.count}`;
}

function norm(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

function globRe(mask: string): RegExp {
  let re = "";
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i]!;
    if (c === "*" && mask[i + 1] === "*") {
      // «**/» — любое число папок, «**» в конце — всё ниже
      if (mask[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * Маска урока относится к пути scope: без `*` и `?` — как пути-источники (совпадение или папка одного — другой);
 * с ними — путь подходит под маску или путь scope — папка, в которой лежит постоянная часть маски.
 */
export function maskMatches(mask: string, scopePath: string): boolean {
  const m = norm(mask);
  const p = norm(scopePath);
  if (!/[*?]/.test(m)) return pathsOverlap(m, p);
  if (globRe(m).test(p)) return true;
  const fixed = m.slice(0, m.search(/[*?]/));
  const dir = fixed.includes("/") ? fixed.slice(0, fixed.lastIndexOf("/")) : "";
  return p === "" || dir === p || dir.startsWith(`${p}/`);
}

export function findLessonsPage(db: DatabaseSync, projectId: number): KbPage | undefined {
  return listPages(db, projectId, { deleted: false }).find((p) => p.title === LESSONS_TITLE && p.parent_id === null);
}

export function listLessons(db: DatabaseSync, projectId: number): Lesson[] {
  const page = findLessonsPage(db, projectId);
  return page ? parseLessons(page.body) : [];
}

/** Уроки для задачи: маски пересекаются со scope, сначала частые, не больше `limit`. Пустой scope — ничего. */
export function lessonsForScope(db: DatabaseSync, projectId: number, scope: readonly string[], limit = LESSONS_IN_TASK): Lesson[] {
  const paths = scope.map(norm).filter((p) => p !== "");
  if (paths.length === 0) return [];
  return listLessons(db, projectId)
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.masks.some((m) => paths.some((p) => maskMatches(m, p))))
    .sort((a, b) => b.l.count - a.l.count || a.i - b.i)
    .slice(0, limit)
    .map(({ l }) => l);
}

export interface LessonInput {
  text: string;
  masks: string[];
  task: string;
  /** Номер (с 1) существующего урока страницы, который повторяется; нет — новый урок. */
  same?: number | null | undefined;
}

/** Записывает урок: повтор — счётчик +1, иначе новая строка; страница «Уроки» создаётся при первом уроке. */
export function recordLesson(db: DatabaseSync, projectId: number, input: LessonInput): { lesson: Lesson; repeated: boolean } {
  return withTx(db, () => {
    const page = findLessonsPage(db, projectId);
    const lessons = page ? parseLessons(page.body) : [];
    const same = input.same ?? null;
    const note = `урок по ${input.task}`;
    if (page && same !== null && same >= 1 && same <= lessons.length) {
      const old = lessons[same - 1]!;
      const lesson = { ...old, count: old.count + 1 };
      const oldLine = lessonLine(old);
      const lines = page.body.split("\n");
      const at = lines.findIndex((l) => l.trimEnd() === oldLine);
      if (at >= 0) {
        lines[at] = lessonLine(lesson);
        updatePage(db, projectId, page.id, { body: lines.join("\n"), note: `повтор: ${note}` }, AUTHOR);
        return { lesson, repeated: true };
      }
    }
    const lesson: Lesson = {
      text: clip(oneLine(input.text).replace(/ · /g, " — "), TEXT_MAX),
      masks: [...new Set(input.masks.map(norm).filter((m) => m !== "" && !m.includes("`")))].slice(0, MASKS_MAX),
      task: input.task,
      count: 1,
    };
    if (lesson.text === "" || lesson.masks.length === 0) throw new Error("урок без текста или без путей");
    const line = lessonLine(lesson);
    if (!page) {
      createPage(db, projectId, { title: LESSONS_TITLE, kind: "free", body: `${line}\n`, role: null }, AUTHOR);
    } else {
      const body = `${page.body.replace(/\s+$/, "")}${page.body.trim() === "" ? "" : "\n"}${line}\n`;
      updatePage(db, projectId, page.id, { body, note }, AUTHOR);
    }
    return { lesson, repeated: false };
  });
}

/** Последний возврат задачи, по которому урок ещё не разобран (после него нет заметки LESSON_WHO); нет — null. */
export function pendingReturn(events: readonly TaskEvent[]): TaskEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.who === LESSON_WHO) return null;
    if (e.kind && RETURN_KINDS.has(e.kind)) return e;
  }
  return null;
}

export function lessonPrompt(o: { taskId: string; reason: string; scope: readonly string[]; diff: string; lessons: readonly Lesson[] }): string {
  const list = o.lessons.length
    ? o.lessons.map((l, i) => `${i + 1}. ${l.text} (пути: ${l.masks.join(", ")})`).join("\n")
    : "(уроков пока нет)";
  return [
    `Ты техлид в системе SHEBERHANA. Задачу ${o.taskId} вернули исполнителю. По причине возврата, диффу и scope напиши урок для следующих задач в тех же файлах.`,
    "Урок — одна-две строки общего вида, не про эту задачу: правило, которое уберегло бы любого исполнителя от такого возврата " +
      "(например «миграции добавляются в конец migrations.ts, выпущенные не меняются»).",
    "paths — маски путей от корня репозитория, к которым урок относится: файлы, папки или маски с * и **.",
    "Если урок по смыслу повторяет один из уже записанных — укажи его номер в same и не пиши новый текст.",
    "Если общего урока из возврата не вынести (опечатка, вкусовщина) — ответь {\"lesson\": null}.",
    "Ничего не меняй и команд не запускай. Ответ — последним сообщением, только JSON без пояснений:",
    '{"lesson": "текст урока", "paths": ["app/server/src/db/migrations.ts"], "same": null}',
    "",
    `## Причина возврата\n${clip(o.reason, REASON_MAX)}`,
    "",
    `## Scope задачи\n${o.scope.length ? o.scope.join("\n") : "(не задан)"}`,
    "",
    `## Записанные уроки\n${list}`,
    "",
    `## Дифф задачи\n${o.diff.trim() === "" ? "(дифф недоступен)" : clip(o.diff, DIFF_MAX)}`,
  ].join("\n");
}

export type LessonAnswer = { skip: true } | { skip: false; text: string; masks: string[]; same: number | null };

/** Ответ модели → урок; последний JSON-объект в тексте; не разобрать — null. */
export function parseLessonAnswer(text: string): LessonAnswer | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(m[1]!);
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a >= 0 && b > a) candidates.push(text.slice(a, b + 1));
  for (const c of candidates.reverse()) {
    let raw: unknown;
    try {
      raw = JSON.parse(c.trim());
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    const same = typeof o.same === "number" && Number.isInteger(o.same) && o.same >= 1 ? o.same : null;
    const lesson = typeof o.lesson === "string" ? o.lesson.trim() : "";
    const masks = Array.isArray(o.paths) ? o.paths.filter((p): p is string => typeof p === "string" && p.trim() !== "") : [];
    if (same !== null) return { skip: false, text: lesson, masks, same };
    if (o.lesson === null) return { skip: true };
    if (lesson === "" || masks.length === 0) continue;
    return { skip: false, text: lesson, masks, same: null };
  }
  return null;
}

export interface LessonDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: Record<string, EngineAdapter>;
  logsDir?: string | undefined;
}

export interface LessonJob {
  projectId: number;
  taskId: string;
  /** Репозиторий проекта: отсюда дифф ветки задачи. */
  repo: string;
  mainBranch: string;
  /** Рабочая копия, где идёт запуск модели (только чтение). */
  cwd: string;
  signal: AbortSignal;
}

export type LessonOutcome = "none" | "no_model" | "written" | "repeated" | "skipped" | "failed" | "stopped";

/** Модель урока — правило сложности «лёгкая» (проекта, затем общее), если его движок есть и он не поддельный. */
export function lessonModel(
  db: DatabaseSync,
  projectId: number,
  engines: Record<string, EngineAdapter>,
): { engine: string; model: string; adapter: EngineAdapter; source: "project_rule" | "global_rule" } | null {
  const { rule, from } = effectiveRouting(getRouting(db), getProjectRouting(db, projectId)).rules.easy;
  if (!rule || !Object.hasOwn(engines, rule.engine)) return null;
  const adapter = engines[rule.engine]!;
  if (adapter.name === "fake") return null;
  return { engine: rule.engine, model: rule.model, adapter, source: from === "project" ? "project_rule" : "global_rule" };
}

async function branchDiff(repo: string, main: string, id: string): Promise<string> {
  try {
    const r = await git(repo, ["diff", "--no-color", "--no-ext-diff", `${main}...task/${id}`]);
    return r.code === 0 ? r.stdout : "";
  } catch {
    return "";
  }
}

/**
 * Урок из последнего неразобранного возврата задачи. Нет возврата — "none"; нет модели (правила «лёгкая» с доступным
 * движком, поддельный движок) — "no_model", ничего не пишется. Разобранный возврат помечается заметкой LESSON_WHO,
 * расход запуска добавляется к задаче. Ошибки не бросает.
 */
export async function learnFromReturn(deps: LessonDeps, job: LessonJob): Promise<LessonOutcome> {
  const { db, board, bus } = deps;
  const { projectId: pid, taskId: id } = job;
  try {
    const detail = getTaskDetail(db, pid, id);
    if (!detail) return "none";
    const ret = pendingReturn(detail.events);
    if (!ret) return "none";
    const model = lessonModel(db, pid, deps.engines);
    if (!model) return "no_model";
    const lessons = listLessons(db, pid);
    const diff = await branchDiff(job.repo, job.mainBranch, id);
    const res = await runLead(
      { db, bus, logsDir: deps.logsDir },
      {
        project_id: pid,
        task_id: id,
        adapter: model.adapter,
        engine: model.engine,
        model: model.model,
        agent: LESSON_WHO,
        complexity: "easy",
        model_source: model.source,
        model_reason: `урок: правило «лёгкая» → ${model.model}`,
        logLabel: `урок по ${id}`,
        cwd: job.cwd,
        prompt: lessonPrompt({ taskId: id, reason: ret.text, scope: detail.scope, diff, lessons }),
        maxTurns: 5,
        mainBranch: job.mainBranch,
        signal: job.signal,
      },
    );
    if (res.usage) {
      const u = res.usage;
      const priced = priceUsage(u, getModelByKey(db, engineProvider(model.engine), u.model));
      const t = getTask(db, pid, id);
      if (t) {
        const cost = Math.round((t.cost + priced.cost_usd) * 100) / 100;
        const tokens = t.tokens + u.input + u.output + u.cache_read + u.cache_write;
        bus.emit({ type: "task.changed", project_id: pid, task: updateTask(db, pid, id, { cost, tokens }) });
        const shown = { ...u, cost_usd: Math.round(priced.cost_usd * 10000) / 10000 };
        board.note(pid, id, LESSON_WHO, `расход урока: ${usageLine(model.engine, shown, res.run.seconds ?? 0)}`, "usage");
      }
    }
    if (res.outcome === "stopped") return "stopped";
    const answer = parseLessonAnswer(res.lastText);
    if (!answer) {
      const why = res.outcome === "ok" ? "ответ не JSON урока" : `модель завершилась с ошибкой${res.endError ? `: ${res.endError.slice(0, 200)}` : ""}`;
      board.note(pid, id, LESSON_WHO, `урок не записан: ${why}`);
      return "failed";
    }
    if (answer.skip) {
      board.note(pid, id, LESSON_WHO, "урок: из возврата общего правила не вынести — не записан");
      return "skipped";
    }
    const { lesson, repeated } = recordLesson(db, pid, { text: answer.text, masks: answer.masks, task: id, same: answer.same });
    bus.emit({ type: "kb.changed", project_id: pid, page_id: findLessonsPage(db, pid)?.id ?? null });
    board.note(
      pid,
      id,
      LESSON_WHO,
      repeated ? `урок повторился (${lesson.count}-й раз): ${lesson.text}` : `урок записан в «${LESSONS_TITLE}»: ${lesson.text} (${lesson.masks.join(", ")})`,
    );
    return repeated ? "repeated" : "written";
  } catch (e) {
    try {
      board.note(pid, id, LESSON_WHO, `урок не записан: ${e instanceof Error ? e.message : String(e)}`);
    } catch {
      /* заметка — не повод ронять исполнителя */
    }
    return "failed";
  }
}
