import type { DatabaseSync } from "node:sqlite";
import type { Idea, IdeaListQuery, IdeaStage, IdeaWaiting } from "@sheberhana/shared";
import { ROLE_FAILED_TEXT, WAIT_OWNER_TEXT } from "../orchestra/rounds.ts";
import { PLAN_ALL_MERGED_SQL, syncPlansFinished } from "../planning/swarm-store.ts";

// Сборка общего списка идей всех проектов (без маршрутов): чат идеи → оркестр (source_id) → план (plan_id) → задачи —
// одна запись. План без оркестра (обычный план или быстрая задача) — своя запись. Постоянное число SQL, без N+1.

export const TEAM_WAIT_TEXT = "Жду одобрения команды";
const LAST_TEXT_MAX = 300;
const TITLE_MAX = 200;

export type Row = Record<string, unknown>;

interface OrchestraRow {
  id: number;
  kind: "build" | "idea";
  source_id: number | null;
  project_id: number;
  goal: string;
  status: string;
  plan_id: number | null;
  main_task_id: string | null;
  updated: string;
  archived_at: string | null;
}

interface BuildRow { id: number; orchestra_id: number; number: number; summary: string; plan_id: number | null; }
interface MessageRow { author: string; kind: string; text: string; }
interface PlanTasks { total: number; merged: number; main: string | null; }

interface PlanRow {
  id: number;
  project_id: number;
  goal: string;
  title: string;
  kind: string;
  status: string;
  error: string;
  updated: string;
  done: boolean;
  archived_at: string | null;
}

export const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
export const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

/** Первая непустая строка раздела «## Вывод» итога; нет раздела — null. */
export function outcomeOf(summary: string): string | null {
  const lines = summary.split("\n");
  const at = lines.findIndex((l) => /^#{1,6}\s*Вывод\s*$/.test(l.trim()));
  if (at < 0) return null;
  for (const l of lines.slice(at + 1)) {
    const t = l.trim();
    if (/^#{1,6}\s/.test(t)) break;
    const clean = t.replace(/^[-*]\s+/, "").trim();
    if (clean !== "") return clip(clean, LAST_TEXT_MAX);
  }
  return null;
}

/** Данные всех проектов (или одного) для сборки идей. */
function load(db: DatabaseSync, projectId: number | undefined) {
  const params = projectId === undefined ? [] : [projectId];
  const byOrchestra = projectId === undefined ? "" : "WHERE o.project_id = ?";
  const addCost = (target: Map<number, Map<number, number>>, ownerId: number, runId: number, cost: number) => {
    const map = target.get(ownerId) ?? new Map<number, number>();
    map.set(runId, cost);
    target.set(ownerId, map);
  };

  const projects = new Map<number, { name: string; archived: boolean }>();
  for (const r of db.prepare(`SELECT id, name, archived FROM projects ${projectId === undefined ? "" : "WHERE id = ?"}`).all(...params)) {
    projects.set(num(r.id), { name: str(r.name), archived: num(r.archived) === 1 });
  }

  const orchestras: OrchestraRow[] = db
    .prepare(
      `SELECT o.id, o.kind, o.source_id, o.project_id, o.goal, o.status, o.plan_id, o.main_task_id, o.updated,
         ia.archived_at
       FROM orchestras o
       LEFT JOIN idea_archives ia ON ia.idea_key = ('orchestra:' || o.id)
       ${byOrchestra} ORDER BY o.id`,
    )
    .all(...params)
    .map((r: Row) => ({
      id: num(r.id),
      kind: r.kind === "idea" ? "idea" : "build",
      source_id: numOrNull(r.source_id),
      project_id: num(r.project_id),
      goal: str(r.goal),
      status: str(r.status),
      plan_id: numOrNull(r.plan_id),
      main_task_id: r.main_task_id ? str(r.main_task_id) : null,
      updated: str(r.updated),
      archived_at: r.archived_at ? str(r.archived_at) : null,
    }));

  // сборки по номеру: последняя — текущая
  const builds = new Map<number, BuildRow[]>();
  for (const r of db
    .prepare(`SELECT b.id, b.orchestra_id, b.number, b.summary, b.plan_id FROM orchestra_builds b JOIN orchestras o ON o.id = b.orchestra_id ${byOrchestra} ORDER BY b.orchestra_id, b.number`)
    .all(...params)) {
    const b: BuildRow = { id: num(r.id), orchestra_id: num(r.orchestra_id), number: num(r.number), summary: str(r.summary), plan_id: numOrNull(r.plan_id) };
    const list = builds.get(b.orchestra_id) ?? [];
    list.push(b);
    builds.set(b.orchestra_id, list);
  }

  // последние сообщения сборок: любое, системное, блокирующий вопрос владельцу
  const lastIds = new Map<number, { last: number | null; sys: number | null; ask: number | null }>();
  const wanted: number[] = [];
  for (const r of db
    .prepare(
      `SELECT m.build_id, MAX(m.id) AS last_id,
         MAX(CASE WHEN m.kind = 'system' THEN m.id END) AS sys_id,
         MAX(CASE WHEN m.kind = 'question' AND m.blocking = 1 AND m."to" LIKE '%"owner"%' THEN m.id END) AS ask_id
       FROM orchestra_messages m JOIN orchestra_builds b ON b.id = m.build_id JOIN orchestras o ON o.id = b.orchestra_id
       ${byOrchestra} GROUP BY m.build_id`,
    )
    .all(...params)) {
    const ids = { last: numOrNull(r.last_id), sys: numOrNull(r.sys_id), ask: numOrNull(r.ask_id) };
    lastIds.set(num(r.build_id), ids);
    for (const id of [ids.last, ids.sys, ids.ask]) if (id !== null) wanted.push(id);
  }
  const messages = new Map<number, MessageRow>();
  if (wanted.length > 0) {
    const list = [...new Set(wanted)];
    for (const r of db
      .prepare(`SELECT id, author, kind, text FROM orchestra_messages WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(list))) {
      messages.set(num(r.id), { author: str(r.author), kind: str(r.kind), text: str(r.text) });
    }
  }

  const roles = new Map<number, { key: string; title: string }[]>();
  for (const r of db
    .prepare(`SELECT ro.build_id, ro.key, ro.title FROM orchestra_roles ro JOIN orchestra_builds b ON b.id = ro.build_id JOIN orchestras o ON o.id = b.orchestra_id ${byOrchestra} ORDER BY ro.id`)
    .all(...params)) {
    const list = roles.get(num(r.build_id)) ?? [];
    list.push({ key: str(r.key), title: str(r.title) });
    roles.set(num(r.build_id), list);
  }

  // расход: запуски, на которые ссылаются сообщения оркестра (модератор, роли, команда, куратор)
  const orchestraRuns = new Map<number, Map<number, number>>();
  for (const r of db
    .prepare(
      `SELECT DISTINCT b.orchestra_id, m.run_id, u.cost_usd
       FROM orchestra_messages m JOIN orchestra_builds b ON b.id = m.build_id JOIN orchestras o ON o.id = b.orchestra_id
       JOIN usage u ON u.run_id = m.run_id ${byOrchestra}`,
    )
    .all(...params)) {
    addCost(orchestraRuns, num(r.orchestra_id), num(r.run_id), Number(r.cost_usd) || 0);
  }

  // планы задач и быстрые задачи; «готово» — утверждён и всё влито
  const plans = new Map<number, PlanRow>();
  const planRuns = new Map<number, Map<number, number>>();
  for (const r of db
    .prepare(
      `SELECT plans.id, plans.project_id, plans.goal, plans.title, plans.kind, plans.status, plans.error, plans.updated,
         plans.run_id, u.cost_usd AS lead_cost, CASE WHEN ${PLAN_ALL_MERGED_SQL} THEN 1 ELSE 0 END AS done,
         ia.archived_at
       FROM plans
       LEFT JOIN usage u ON u.run_id = plans.run_id
       LEFT JOIN idea_archives ia ON ia.idea_key = ('plan:' || plans.id)
       WHERE plans.kind IN ('tasks', 'task') ${projectId === undefined ? "" : "AND plans.project_id = ?"}`,
    )
    .all(...params)) {
    const p: PlanRow = {
      id: num(r.id),
      project_id: num(r.project_id),
      goal: str(r.goal),
      title: str(r.title),
      kind: str(r.kind),
      status: str(r.status),
      error: str(r.error),
      updated: str(r.updated),
      done: num(r.done) === 1,
      archived_at: r.archived_at ? str(r.archived_at) : null,
    };
    plans.set(p.id, p);
    if (r.run_id !== null && r.lead_cost !== null) addCost(planRuns, p.id, num(r.run_id), Number(r.lead_cost) || 0);
  }

  const planTasks = new Map<number, PlanTasks>();
  for (const r of db
    .prepare(
      `SELECT plan_id, COUNT(*) AS total,
         SUM(CASE WHEN status = 'done' AND merged IS NOT NULL AND merged <> '' THEN 1 ELSE 0 END) AS merged,
         MIN(CASE WHEN parent_id IS NULL THEN id END) AS main
       FROM tasks WHERE plan_id IS NOT NULL AND status <> 'old' ${projectId === undefined ? "" : "AND project_id = ?"}
       GROUP BY plan_id`,
    )
    .all(...params)) {
    planTasks.set(num(r.plan_id), { total: num(r.total), merged: num(r.merged ?? 0), main: r.main ? str(r.main) : null });
  }

  // расход задач плана: запуски исполнителей и проверяющих
  for (const r of db
    .prepare(
      `SELECT t.plan_id, r.id AS run_id, u.cost_usd FROM runs r
       JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
       JOIN usage u ON u.run_id = r.id
       WHERE t.plan_id IS NOT NULL ${projectId === undefined ? "" : "AND r.project_id = ?"}`,
    )
    .all(...params)) {
    addCost(planRuns, num(r.plan_id), num(r.run_id), Number(r.cost_usd) || 0);
  }

  return { projects, orchestras, builds, lastIds, messages, roles, orchestraRuns, plans, planRuns, planTasks };
}

function maxTime(...times: (string | undefined)[]): string {
  return times.filter((t): t is string => !!t).reduce((a, b) => (b > a ? b : a), "");
}

/** Чего ждёт от владельца оркестр/чат — по статусу и последнему системному сообщению текущей сборки. */
function orchestraWaiting(o: OrchestraRow, sys: MessageRow | undefined, ask: MessageRow | undefined): IdeaWaiting | null {
  const sysText = sys?.text ?? "";
  if (o.status === "failed") return { kind: "failed", text: clip(sysText || "Чат остановлен из-за ошибки", LAST_TEXT_MAX) };
  // остановлен, пока ждал ответа владельца (после этого системных сообщений не было) — вопрос всё ещё открыт
  if (o.status === "stopped") {
    return sysText.startsWith(WAIT_OWNER_TEXT) ? { kind: "owner_question", text: clip(ask?.text ?? sysText, LAST_TEXT_MAX) } : null;
  }
  if (o.status === "paused") {
    if (sysText.startsWith(WAIT_OWNER_TEXT)) return { kind: "owner_question", text: clip(ask?.text ?? sysText, LAST_TEXT_MAX) };
    if (sysText.startsWith(ROLE_FAILED_TEXT)) return { kind: "role_failed", text: clip(sysText, LAST_TEXT_MAX) };
    return null; // пауза владельцем
  }
  if (o.status === "summary") {
    return { kind: "summary", text: o.kind === "idea" ? "Итог готов: решите, передать ли идею в оркестр" : "Итог обсуждения готов" };
  }
  if (o.status === "running" && sysText.startsWith(TEAM_WAIT_TEXT)) return { kind: "team_approval", text: clip(sysText, LAST_TEXT_MAX) };
  return null;
}

function planWaiting(p: PlanRow): IdeaWaiting | null {
  if (p.status === "ready") return { kind: "plan_approval", text: clip(p.title || firstLine(p.goal), LAST_TEXT_MAX) };
  if (p.status === "failed") return { kind: "failed", text: clip(p.error || "Планирование не удалось", LAST_TEXT_MAX) };
  return null;
}

function planStage(p: PlanRow): IdeaStage {
  if (p.status === "running" || p.status === "ready") return "plan";
  if (p.status === "approved") return p.done ? "done" : "tasks";
  if (p.status === "failed") return "failed";
  return "stopped";
}

function orchestraStageOf(o: OrchestraRow): IdeaStage {
  if (o.status === "running" || o.status === "paused") return "discuss";
  if (o.status === "summary" || o.status === "approved") return "summary";
  if (o.status === "swarm") return "tasks";
  if (o.status === "done") return o.kind === "idea" ? "summary" : "done";
  return o.status === "failed" ? "failed" : "stopped";
}

export type IdeaArchiveFilter = "active" | "archived" | "all";

/** Все идеи (по умолчанию без архивных), по порядку: сначала ждущие владельца, потом свежие. */
export function listIdeas(db: DatabaseSync, opts: { projectId?: number; archived?: IdeaArchiveFilter } = {}): Idea[] {
  syncPlansFinished(db);
  const d = load(db, opts.projectId);
  const byId = new Map(d.orchestras.map((o) => [o.id, o]));

  // корень цепочки: чат идеи; оркестр с source_id на чат — его продолжение (берём последний)
  const next = new Map<number, OrchestraRow>();
  for (const o of d.orchestras) {
    if (o.kind !== "build" || o.source_id === null) continue;
    const src = byId.get(o.source_id);
    if (src?.kind === "idea" && src.project_id === o.project_id) next.set(src.id, o);
  }
  const attached = new Set([...next.values()].map((o) => o.id));

  // планы, на которые ссылается любой оркестр или его сборка, — часть цепочки, не отдельная запись
  const claimed = new Set<number>();
  const planOf = (o: OrchestraRow): PlanRow | null => {
    const list = d.builds.get(o.id) ?? [];
    for (const b of list) if (b.plan_id !== null) claimed.add(b.plan_id);
    if (o.plan_id !== null) claimed.add(o.plan_id);
    const id = o.plan_id ?? [...list].reverse().find((b) => b.plan_id !== null)?.plan_id ?? null;
    return id === null ? null : (d.plans.get(id) ?? null);
  };

  const out: Idea[] = [];
  const skip = (pid: number) => {
    const p = d.projects.get(pid);
    return !p || (opts.projectId === undefined && p.archived);
  };

  for (const root of d.orchestras) {
    if (attached.has(root.id)) continue;
    const chat = root.kind === "idea" ? root : null;
    const build = chat ? (next.get(chat.id) ?? null) : root;
    const top = build ?? chat!;
    const plan = build ? planOf(build) : null;
    if (chat) planOf(chat);
    if (skip(root.project_id)) continue;

    const topBuild = d.builds.get(top.id)?.at(-1);
    const ids = topBuild ? d.lastIds.get(topBuild.id) : undefined;
    const msg = (id: number | null | undefined) => (id == null ? undefined : d.messages.get(id));
    const last = msg(ids?.last);
    const sys = msg(ids?.sys);
    const ask = msg(ids?.ask);

    let stage: IdeaStage = orchestraStageOf(top);
    let waiting = orchestraWaiting(top, sys, ask);
    if (plan) {
      const broken = top.status === "failed" || top.status === "stopped";
      if (top.status === "done") stage = "done";
      else if (!(broken && plan.status !== "approved")) {
        stage = planStage(plan);
        // итог оркестра уже собирается в план: ждём план, а не итог
        if (waiting === null || waiting.kind === "summary") waiting = planWaiting(plan);
      }
    }

    const summaries = [chat, build].flatMap((o) => (o ? [...(d.builds.get(o.id) ?? [])].reverse() : []));
    let outcome: string | null = null;
    for (const b of summaries) {
      outcome = outcomeOf(b.summary);
      if (outcome !== null) break;
    }

    const runs = new Map<number, number>();
    for (const o of [chat, build]) if (o) for (const [id, c] of d.orchestraRuns.get(o.id) ?? []) runs.set(id, c);
    if (plan) for (const [id, c] of d.planRuns.get(plan.id) ?? []) runs.set(id, c);
    const tasks = plan ? d.planTasks.get(plan.id) : undefined;

    out.push({
      key: `orchestra:${root.id}`,
      project_id: root.project_id,
      project_name: d.projects.get(root.project_id)!.name,
      title: clip(firstLine(root.goal) || root.goal, TITLE_MAX),
      stage,
      waiting,
      last: last ? { author: last.author, text: clip(last.text, LAST_TEXT_MAX) } : null,
      outcome,
      roles: topBuild ? (d.roles.get(topBuild.id) ?? []) : [],
      cost_total: [...runs.values()].reduce((a, b) => a + b, 0),
      tasks_total: tasks?.total ?? 0,
      tasks_merged: tasks?.merged ?? 0,
      links: {
        chat: chat?.id ?? null,
        orchestra: build?.id ?? null,
        plan: plan?.id ?? null,
        main_task: build?.main_task_id ?? (plan?.kind === "task" ? (tasks?.main ?? null) : null),
      },
      updated: maxTime(chat?.updated, build?.updated, plan?.updated) || root.updated,
      archived_at: root.archived_at,
    });
  }

  for (const plan of d.plans.values()) {
    if (claimed.has(plan.id) || skip(plan.project_id)) continue;
    const tasks = d.planTasks.get(plan.id);
    out.push({
      key: `plan:${plan.id}`,
      project_id: plan.project_id,
      project_name: d.projects.get(plan.project_id)!.name,
      title: clip(plan.title || firstLine(plan.goal), TITLE_MAX),
      stage: planStage(plan),
      waiting: planWaiting(plan),
      last: null,
      outcome: null,
      roles: [],
      cost_total: [...(d.planRuns.get(plan.id)?.values() ?? [])].reduce((a, b) => a + b, 0),
      tasks_total: tasks?.total ?? 0,
      tasks_merged: tasks?.merged ?? 0,
      links: { chat: null, orchestra: null, plan: plan.id, main_task: plan.kind === "task" ? (tasks?.main ?? null) : null },
      updated: plan.updated,
      archived_at: plan.archived_at,
    });
  }

  const mode: IdeaArchiveFilter = opts.archived ?? "active";
  const filtered = mode === "all" ? out : out.filter((i) => (mode === "archived") === (i.archived_at != null));

  return filtered.sort(
    (a, b) =>
      Number(b.waiting !== null) - Number(a.waiting !== null) ||
      (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

export function filterIdeas(ideas: Idea[], q: IdeaListQuery): Idea[] {
  const wantArchived = q.archived === "1";
  return ideas.filter(
    (i) =>
      (wantArchived ? i.archived_at != null : i.archived_at == null) &&
      (q.stage === undefined || i.stage === q.stage) &&
      (q.waiting !== "1" || i.waiting !== null),
  );
}

function parseIdeaKey(raw: string): { kind: "orchestra" | "plan"; id: number } | null {
  const m = /^(orchestra|plan):(\d+)$/.exec(raw);
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { kind: m[1] as "orchestra" | "plan", id };
}

export function findIdeaByKey(db: DatabaseSync, key: string): Idea | undefined {
  const parsed = parseIdeaKey(key);
  if (!parsed) return undefined;
  const row =
    parsed.kind === "orchestra"
      ? (db.prepare("SELECT project_id FROM orchestras WHERE id = ?").get(parsed.id) as Row | undefined)
      : (db.prepare("SELECT project_id FROM plans WHERE id = ? AND kind IN ('tasks', 'task')").get(parsed.id) as Row | undefined);
  if (!row) return undefined;
  return listIdeas(db, { projectId: num(row.project_id), archived: "all" }).find((i) => i.key === key);
}
