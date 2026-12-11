import type { DatabaseSync } from "node:sqlite";
import { taskWorktree } from "../git/worktree.ts";
import {
  AUTOPILOT_WHO,
  AttentionKindSchema,
  AttentionListSchema,
  BACKUP_STALE_HOURS,
  DEFAULT_MAX_RUNNERS,
  LocalBackupStateSchema,
  OffsiteRunSchema,
} from "@sheberhana/shared";
import type { AttentionItem, AttentionKind, AttentionList, Dashboard, Runner, TaskEventKind } from "@sheberhana/shared";
import { listIdeas } from "../api/ideas.ts";
import { eventKind } from "../core/event-kind.ts";
import { holdOptions } from "../core/hold-options.ts";
import { parsePermissionDetails } from "../core/permission-request.ts";
import { depsState } from "../core/rules.ts";
import { listProjects } from "../db/projects.ts";
import { activeLimitHits } from "../db/quota.ts";
import { listTasks } from "../db/tasks.ts";
import { startBlocker } from "../runner/autostart.ts";
import { parseFuseTasks } from "../db/fuse.ts";
import { FUSE_WHO, fuseCause, fuseText } from "../runner/fuse.ts";
import { gitGuardItems } from "./attention-git.ts";
import { cliOutdatedItems } from "./attention-cli.ts";
import { nowSecond } from "../core/time.ts";
import { costDriftItems } from "../quota/drift.ts";
import { changedFiles } from "./changed-files.ts";
import { silentRunItems } from "./silent-runs.ts";
import {
  AUTOMATIONS_OFF_SQL,
  EXITS_SQL,
  KB_QUESTIONS_SQL,
  MCP_REQUESTS_SQL,
  PLANS_SQL,
  TASKS_SQL,
  clip,
  guessQuestion,
  isStall,
  mcpCallText,
  parseOptions,
  sec,
  str,
} from "./attention-sql.ts";

export { guessQuestion, isStall } from "./attention-sql.ts";

// «Ждёт меня» по всем неотключённым проектам: три запроса на весь список, независимо от числа задач.
// 1) задачи-кандидаты вместе с последним значимым событием (оконная функция по (project_id, task_id));
// 2) последний выход каждого исполнителя по проекту.

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

type Stall = NonNullable<Dashboard["stalls"]>[number];

const BOUNCE_PREFIX = "СЛИЯНИЕ НЕ ПРОШЛО: ";
const RANK = new Map<AttentionKind, number>(AttentionKindSchema.options.map((k, i) => [k, i]));

/**
 * Запись предохранителя из общего запроса (src = 'fuse'): JSON {cause, reason, tasks}, tasks — JSON-строкой.
 * Испорченный список задач — пустой: предохранитель всё равно стоит, и пункт с «Продолжить» нужен владельцу.
 */
function fuseOf(row: Row): { cause: string; reason: string; tasks: string[] } | null {
  try {
    const v = JSON.parse(str(row.disabled_reason)) as { cause?: unknown; reason?: unknown; tasks?: unknown };
    if (typeof v.cause !== "string" || typeof v.reason !== "string") return null;
    return { cause: v.cause, reason: v.reason, tasks: parseFuseTasks(v.tasks) };
  } catch {
    return null;
  }
}

function taskItem(row: Row, alive: (projectId: number, name: string) => boolean): AttentionItem | null {
  const status = str(row.status);
  const projectId = Number(row.project_id);
  const base = {
    project_id: projectId,
    project_name: str(row.project_name),
    task_id: str(row.id),
    title: str(row.title),
  };
  const owner = str(row.owner);
  const evText = str(row.ev_text);
  const kind: TaskEventKind | null =
    row.ev_time === null || row.ev_time === undefined
      ? null
      : str(row.ev_kind) !== ""
        ? (str(row.ev_kind) as TaskEventKind)
        : eventKind(evText, str(row.ev_who));
  const evTime = kind ? sec(str(row.ev_time)) : sec(str(row.updated));

  switch (status) {
    case "hold": {
      const reason = str(row.hold_reason) || evText.replace(/^HOLD: /, "");
      const who = kind ? str(row.ev_who) || null : owner || null;
      const blocks = Number(row.blocks ?? 0);
      // Сбой исполнителя — отдельный вид, без вопроса: что запускалось и что осталось в рабочей копии.
      if (kind === "hold_auto" && isStall(reason)) {
        return {
          ...base,
          kind: "stalled",
          text: reason,
          time: evTime,
          who,
          question: null,
          details: reason,
          blocks,
          engine: row.run_engine == null ? null : str(row.run_engine),
          model: row.run_model == null ? null : str(row.run_model),
          changed_files: changedFiles(taskWorktree(str(row.project_path), base.task_id)),
        };
      }
      // Пауза агента — вопрос владельцу; пауза владельца, сервиса или без записи в журнале — просто пауза.
      // Вопрос sheber ask — из task_questions; у старых пауз — догадка по тексту.
      const asked = row.q_question != null;
      const askedDetails = asked ? str(row.q_details) : "";
      return {
        ...base,
        kind: kind === "hold" ? "question" : "hold",
        text: reason,
        time: evTime,
        who,
        question: asked ? str(row.q_question) : guessQuestion(reason),
        options: asked ? parseOptions(row.q_options) : holdOptions(reason),
        details: asked ? (parsePermissionDetails(askedDetails) ? "" : askedDetails) : reason,
        blocks,
      };
    }
    case "new":
      if (kind !== "bounced") return null;
      return {
        ...base,
        kind: "bounced",
        text: evText.startsWith(BOUNCE_PREFIX) ? evText.slice(BOUNCE_PREFIX.length) : evText,
        time: evTime,
        who: str(row.ev_who) || null,
      };
    case "work":
      if (kind !== "check_failed" || (owner !== "" && alive(projectId, owner))) return null;
      return { ...base, kind: "check_failed", text: evText, time: evTime, who: owner || null };
    case "done":
      if (row.merge_mode === "pr" && row.pr_ready !== 1) return null;
      return {
        ...base,
        kind: "unmerged",
        text: row.merge_mode === "pr" ? "PR готов к слиянию" : "закрыта, но не влита в основную ветку",
        time: sec(str(row.updated)),
        who: owner || null,
      };
    case "review":
      return {
        ...base,
        kind: "review_waiting",
        text: "ждёт проверки, проверяющего нет",
        time: sec(str(row.updated)),
        who: owner || null,
      };
    default:
      return null;
  }
}

/** «YYYY-MM-DD HH:MM:SS» по местному времени → мс; не разобралось — NaN. */
function localMs(time: string): number {
  return new Date(time.replace(" ", "T")).getTime();
}

function parseJson<T>(raw: unknown, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }): T | null {
  try {
    const p = schema.safeParse(JSON.parse(str(raw)));
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

/**
 * Копия базы не сделана или не прошла проверку: последняя суточная попытка упала, последней проверенной копии больше
 * BACKUP_STALE_HOURS часов или упала последняя отправка наружу. Записей о копиях нет (сервис ещё не делал) — пункта нет.
 * Пункт вида backup_failed без проекта (project_id 0), who = backup / backup-offsite.
 * Строки приходят из общего запроса AUTOMATIONS_OFF_SQL (src = 'backup'): disabled_reason — JSON, updated — ключ записи;
 * число выборок «Ждёт меня» не растёт (тест «без N+1»).
 */
function backupItems(rows: Row[], now: Date): AttentionItem[] {
  const byKey = new Map<string, unknown>();
  for (const r of rows) byKey.set(str(r.updated), r.disabled_reason);
  const last = parseJson(byKey.get("backup_local_last"), LocalBackupStateSchema);
  const lastOk = parseJson(byKey.get("backup_local_last_ok"), LocalBackupStateSchema);
  const off = parseJson(byKey.get("backup_offsite_last"), OffsiteRunSchema);
  const out: AttentionItem[] = [];
  const base = { kind: "backup_failed" as const, project_id: 0, project_name: "", task_id: null, title: null };
  const text = (why: string) => `Копия базы не сделана или не прошла проверку: ${why} (страница «Копии»)`;

  if (last && !last.ok) {
    out.push({ ...base, text: text(last.error || "причина не записана"), time: sec(last.time), who: "backup" });
  } else if (lastOk) {
    const age = now.getTime() - localMs(lastOk.time);
    if (age > BACKUP_STALE_HOURS * 3600_000) {
      out.push({
        ...base,
        text: text(`последней проверенной копии больше ${BACKUP_STALE_HOURS} часов (от ${lastOk.time.slice(0, 16)})`),
        time: sec(lastOk.time),
        who: "backup",
      });
    }
  }
  if (off && !off.ok) {
    out.push({ ...base, text: text(`копия наружу: ${off.message}`), time: sec(off.time), who: "backup-offsite" });
  }
  return out;
}

/**
 * «Ждёт меня». mcpArgs: true — текст пункта mcp_request с аргументами запроса (в том числе check — команда оболочки);
 * по умолчанию только «просит: <tool>». Аргументы — явное разрешение маршрута владельцу по токену или куке сайта:
 * телефон, люди, MCP и сводки их не получают.
 */
export function listAttention(db: DatabaseSync, opts: { runners: Runner[]; project?: number; now?: Date; mcpArgs?: boolean }): AttentionList {
  const project: SqlValue = opts.project ?? null;
  const live = new Set(opts.runners.filter((r) => r.alive).map((r) => `${r.project_id}\u0000${r.name}`));
  const alive = (projectId: number, name: string) => live.has(`${projectId}\u0000${name}`);

  const items: AttentionItem[] = [];
  // выключенное сервисом и предохранители очереди — до задач: задачи, упавшие по причине предохранителя, свёрнуты в его пункт
  const offRows = db.prepare(AUTOMATIONS_OFF_SQL).all(project) as Row[];
  const fuses = new Map<number, { cause: string; tasks: Set<string> }>();
  for (const row of offRows) {
    if (str(row.src) !== "fuse") continue;
    const f = fuseOf(row);
    if (f) fuses.set(Number(row.project_id), { cause: f.cause, tasks: new Set(f.tasks) });
  }
  const folded = (it: AttentionItem): boolean => {
    const f = fuses.get(it.project_id);
    if (!f || it.task_id === null || !f.tasks.has(it.task_id) || (it.kind !== "stalled" && it.kind !== "hold")) return false;
    return fuseCause(it.text, it.task_id) === f.cause;
  };
  for (const row of db.prepare(TASKS_SQL).all(project) as Row[]) {
    const item = taskItem(row, alive);
    if (item && !folded(item)) items.push(item);
  }
  for (const row of db.prepare(EXITS_SQL).all(project) as Row[]) {
    const projectId = Number(row.project_id);
    const name = str(row.name);
    if (alive(projectId, name)) continue;
    items.push({
      kind: name.startsWith("automation:") ? "automation_off" : "budget_stop",
      project_id: projectId,
      project_name: str(row.project_name),
      task_id: null,
      title: null,
      text: str(row.reason),
      time: sec(str(row.time)),
      who: name,
    });
  }

  // Автоматизации, выключенные защитой от петель (core/automations.ts): своего вида у сайта пока нет —
  // пункт вида budget_stop («потолок»), who = automation:<id>. Владелец включает правило — пункт пропадает.
  // Автопилот, выключенный предохранителем (autopilot/runner.ts), — из того же запроса (src = 'autopilot'): своего вида
  // у сайта нет — automation_off, who = autopilot. Архивные проекты отсеяны запросом.
  // Копии базы не относятся к проекту: в списке по проекту их нет.
  if (project === null) items.push(...backupItems(offRows.filter((r) => str(r.src) === "backup"), opts.now ?? new Date()));
  for (const row of offRows) {
    if (str(row.src) === "backup") continue;
    if (str(row.src) === "fuse") {
      const f = fuseOf(row);
      if (!f) continue;
      items.push({
        kind: "fuse",
        project_id: Number(row.project_id),
        project_name: str(row.project_name),
        task_id: null,
        title: null,
        text: fuseText(f),
        time: sec(str(row.updated)),
        who: FUSE_WHO,
      });
      continue;
    }
    const pilot = str(row.src) === "autopilot";
    items.push({
      kind: pilot ? "automation_off" : "budget_stop",
      project_id: Number(row.project_id),
      project_name: str(row.project_name),
      task_id: null,
      title: null,
      text: pilot ? `автопилот выключен: ${str(row.disabled_reason)}` : `автоматизация №${Number(row.id)} выключена: ${str(row.disabled_reason)}`,
      time: sec(str(row.updated)),
      who: pilot ? AUTOPILOT_WHO : `automation:${Number(row.id)}`,
    });
  }

  // Активные отказы по лимиту: пункт привязан к проекту отказа; отключённый и чужой проект пропускаем.
  const now = opts.now ?? new Date();
  const hits = activeLimitHits(db, now).filter((hit) => project === null || hit.project_id === project);
  // Один запрос для всех отказов; json_each не требует отдельного параметра на каждый отказ.
  const contexts = hits.length === 0 ? [] : db.prepare(`
    SELECT h.key AS idx, p.name, t.id AS task_id, t.title, t.status, t.engine
    FROM json_each(?) h
    JOIN projects p ON p.id = json_extract(h.value, '$.project_id') AND p.archived = 0
    LEFT JOIN tasks t ON t.project_id = p.id AND t.id = json_extract(h.value, '$.task_id')
  `).all(JSON.stringify(hits)) as Row[];
  const byIndex = new Map(contexts.map((row) => [Number(row.idx), row]));
  for (const [index, hit] of hits.entries()) {
    const p = byIndex.get(index);
    if (!p) continue;
    const t = p.task_id == null ? undefined : p;
    // задачу уже перенесли на другой движок или закрыли — решать нечего, сам лимит виден на странице «Лимиты»
    if (t && ((t.engine != null && str(t.engine) !== "" && str(t.engine) !== hit.engine) || ["done", "old"].includes(str(t.status)))) continue;
    items.push({
      kind: "engine_limit",
      project_id: hit.project_id,
      project_name: str(p.name),
      task_id: hit.task_id,
      title: t ? str(t.title) : null,
      text: `лимит движка ${hit.engine} исчерпан до ${hit.until.slice(0, 16)}${hit.until_known ? "" : " (время сброса не распознано)"}`,
      time: hit.time,
      who: hit.agent,
      engine: hit.engine,
    });
  }

  // Идеи всех проектов (включая архивные) — один общий проход listIdeas: активные дают idea_waiting,
  // а планы, привязанные к архивным идеям, не дают plan_ready/plan_failed.
  const allIdeas = listIdeas(db, { ...(project === null ? {} : { projectId: project }), archived: "all" });
  const archivedPlanIds = new Set<number>();
  for (const idea of allIdeas) {
    if (idea.archived_at != null && idea.links.plan !== null) archivedPlanIds.add(idea.links.plan);
  }

  for (const row of db.prepare(PLANS_SQL).all(project) as Row[]) {
    const planId = Number(row.id);
    if (archivedPlanIds.has(planId)) continue;
    const ready = str(row.status) === "ready";
    items.push({
      kind: ready ? "plan_ready" : "plan_failed",
      project_id: Number(row.project_id),
      project_name: str(row.project_name),
      task_id: null,
      title: null,
      text: ready
        ? `план №${planId} ждёт утверждения: ${clip(str(row.goal))} (задач: ${Number(row.task_count)})`
        : `планирование не удалось: ${str(row.error).trim() || clip(str(row.goal))}`,
      time: sec(str(row.updated)),
      who: "lead",
      plan_id: planId,
    });
  }

  for (const row of db.prepare(KB_QUESTIONS_SQL).all(project) as Row[]) {
    items.push({
      kind: "kb_question",
      project_id: Number(row.project_id),
      project_name: str(row.project_name),
      task_id: null,
      title: null,
      text: clip(str(row.text)),
      time: sec(str(row.created)),
      who: str(row.asked_by) || null,
      question_id: Number(row.id),
      ...(row.plan_id === null || row.plan_id === undefined ? {} : { plan_id: Number(row.plan_id) }),
    });
  }

  for (const row of db.prepare(MCP_REQUESTS_SQL).all(project) as Row[]) {
    items.push({
      kind: "mcp_request",
      project_id: row.project_id == null ? 0 : Number(row.project_id),
      project_name: str(row.project_name),
      task_id: null,
      title: null,
      text: `внешний ИИ «${str(row.key_name)}» просит: ${opts.mcpArgs === true ? mcpCallText(str(row.tool), str(row.args)) : str(row.tool)}`,
      time: str(row.created),
      who: str(row.key_name) || null,
      mcp_request_id: Number(row.id),
      mcp_tool: str(row.tool),
    });
  }

  // Идеи, ждущие владельца: признак waiting — из listIdeas (общий с /api/ideas). Архивные идеи пропускаются.
  // Утверждение плана и сбой плана без чата/оркестра уже есть пунктами plan_ready/plan_failed — не дублируем.
  for (const idea of allIdeas) {
    if (idea.archived_at != null) continue;
    const w = idea.waiting;
    if (!w || w.kind === "plan_approval") continue;
    if (w.kind === "failed" && idea.links.chat === null && idea.links.orchestra === null) continue;
    items.push({
      kind: "idea_waiting",
      project_id: idea.project_id,
      project_name: idea.project_name,
      task_id: null,
      title: idea.title,
      text: w.text,
      time: sec(idea.updated),
      who: null,
      idea_key: idea.key,
      idea_waiting: w.kind,
      idea_links: idea.links,
    });
  }

  items.push(
    ...silentRunItems(db, { runners: opts.runners, ...(opts.project === undefined ? {} : { project: opts.project }), now }),
  );
  items.push(...gitGuardItems(db, opts.project));
  items.push(...costDriftItems(db, { ...(opts.project === undefined ? {} : { project: opts.project }), now }));
  if (opts.project === undefined) items.push(...cliOutdatedItems(db, nowSecond(now)));

  // По важности вида (вопросы первыми, сбои stalled последними); вопросы — по убыванию blocks;
  // внутри — новые сначала; дальше — для устойчивого порядка.
  items.sort(
    (a, b) =>
      RANK.get(a.kind)! - RANK.get(b.kind)! ||
      (a.kind === "question" ? (b.blocks ?? 0) - (a.blocks ?? 0) : 0) ||
      (a.time < b.time ? 1 : a.time > b.time ? -1 : 0) ||
      a.project_id - b.project_id ||
      (a.plan_id ?? 0) - (b.plan_id ?? 0) ||
      str(a.idea_key).localeCompare(str(b.idea_key)) ||
      (a.question_id ?? 0) - (b.question_id ?? 0) ||
      (a.mcp_request_id ?? 0) - (b.mcp_request_id ?? 0) ||
      str(a.task_id ?? a.who).localeCompare(str(b.task_id ?? b.who)) ||
      (a.run_id ?? 0) - (b.run_id ?? 0),
  );
  return AttentionListSchema.parse({ items });
}

/**
 * Почему проект стоит: проекты без живых исполнителей, где есть new-задачи, но ни одна не может стартовать
 * (startBlocker при нуле живых). question — новые ждут задачу на паузе (прямо или по цепочке depends_on);
 * limit — активный отказ движка по проекту или max_runners = 0; depends — ждут незакрытых задач;
 * scope — пустой scope или пересечение с задачей в работе.
 */
export function buildStalls(db: DatabaseSync, opts: { runners: Runner[]; now?: Date }): Stall[] {
  const limited = new Set(activeLimitHits(db, opts.now ?? new Date()).map((h) => h.project_id));
  const out: Stall[] = [];
  for (const p of listProjects(db)) {
    if (p.archived) continue;
    if (opts.runners.some((r) => r.alive && r.project_id === p.id)) continue;
    const all = listTasks(db, p.id);
    const fresh = all.filter((t) => t.status === "new");
    if (fresh.length === 0) continue;
    const max = p.max_runners ?? DEFAULT_MAX_RUNNERS;
    const base = { project_id: p.id, project_name: p.name, waiting: fresh.length };
    const startable = fresh.some((t) => startBlocker(t, all, max, 0) === null);
    if (startable && max > 0 && !limited.has(p.id)) continue;
    if (limited.has(p.id) || max <= 0) {
      out.push({ ...base, reason: "limit", text: `${fresh.length} новых ждут: лимит движка или исполнителей — запуск закрыт` });
      continue;
    }
    // задачи на паузе, до которых доходит цепочка зависимостей новых задач
    const byId = new Map(all.map((t) => [t.id, t]));
    const asked = new Map<string, number>();
    for (const t of fresh) {
      const seen = new Set<string>([t.id]);
      const stack = [...t.depends_on];
      const roots = new Set<string>();
      while (stack.length > 0) {
        const id = stack.pop()!.trim();
        if (seen.has(id)) continue;
        seen.add(id);
        const dep = byId.get(id);
        if (!dep) continue;
        if (dep.status === "hold") roots.add(id);
        else if (dep.status === "new" || dep.status === "draft") stack.push(...dep.depends_on);
      }
      for (const id of roots) asked.set(id, (asked.get(id) ?? 0) + 1);
    }
    const top = [...asked].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    if (top) {
      out.push({ ...base, reason: "question", task_id: top[0], text: `${fresh.length} новых ждут ответа на вопрос в ${top[0]}` });
    } else if (fresh.some((t) => depsState(t, all).waiting.length > 0)) {
      out.push({ ...base, reason: "depends", text: `${fresh.length} новых ждут закрытия задач, от которых зависят` });
    } else {
      out.push({ ...base, reason: "scope", text: `${fresh.length} новых не стартуют: пустой scope или пересечение с задачей в работе` });
    }
  }
  return out;
}

// Число пунктов «ждёт меня» по проекту — для обзора проектов.
export function waitingByProject(list: AttentionList): Map<number, number> {
  const out = new Map<number, number>();
  for (const item of list.items) out.set(item.project_id, (out.get(item.project_id) ?? 0) + 1);
  return out;
}
