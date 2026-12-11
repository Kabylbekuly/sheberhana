import { COMPLEXITY_LABEL, TaskIdSchema, defaultVerifyAgent, isDocArea } from "@sheberhana/shared";
import type { ComplexityEstimateRequest, CreateTask, Task, UpdateTask } from "@sheberhana/shared";
import { getProject } from "../db/projects.ts";
import { deletePlanDrafts, getTask, insertTask, listPlanTasks, listTasks, updateTask } from "../db/tasks.ts";
import type { TaskPatch } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import { DEFAULT_BODY } from "./taskfile.ts";
import { estimateComplexity } from "../routing/estimate.ts";
import { taskChanged, tasksRemoved } from "../kb/links.ts";
import { idParts } from "./board-text.ts";
import type { BoardCore } from "./board-core.ts";

// Создание и правка задач, снятие черновиков и черновики плана. Каждая операция — одна транзакция (core.op).

export function createOp(core: BoardCore, projectId: number, data: CreateTask, opts?: { planId?: number }): Task {
  const { db, deps, now, op, needText, checkParent, parentEvent, refineComplexity } = core;
  // присваивается внутри op: приведение типа, чтобы TypeScript не сузил его до null
  let refineReq = null as ComplexityEstimateRequest | null;
  const created = op((log) => {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    if (!TaskIdSchema.safeParse(data.id).success) {
      throw new BoardError("bad_request", `неверный ID ${data.id}: нужен вид SPR-1-AREA-SLUG`);
    }
    needText(data.title, 'использование: sheber new SPR-1-AREA-SLUG "Заголовок" [P0..P3]');
    if (getTask(db, projectId, data.id)) throw new BoardError("conflict", `${data.id} уже существует`);
    if (data.parent_id !== undefined) checkParent(projectId, data.id, data.parent_id);
    const { sprint, area } = idParts(data.id);
    // документная задача (TEXT, MARKETING) — текст, а не код: проверки кода (check) не нужны и строгие тесты не включаются
    const doc = isDocArea(area);
    const time = now();
    const task: Task = {
      id: data.id,
      project_id: projectId,
      title: data.title,
      sprint,
      area,
      priority: data.priority ?? "P2",
      status: data.draft ? "draft" : "new",
      branch: `task/${data.id}`,
      scope: data.scope ?? [],
      depends_on: data.depends_on ?? [],
      check: doc ? "" : data.check !== undefined && data.check !== "" ? data.check : project.check,
      cost: 0,
      tokens: 0,
      returns: 0,
      created: time,
      updated: time,
    };
    if (opts?.planId !== undefined) task.plan_id = opts.planId;
    if (data.engine) task.engine = data.engine;
    if (data.model) task.model = data.model;
    if (data.parent_id !== undefined) task.parent_id = data.parent_id;
    if (data.max_turns !== undefined) task.max_turns = data.max_turns;
    if (data.estimate_min !== undefined) task.estimate_min = data.estimate_min;
    const body = data.body !== undefined && data.body.trim() !== "" ? data.body : DEFAULT_BODY;
    let auto: string | null = null;
    if (data.complexity) {
      task.complexity = data.complexity;
    } else {
      refineReq = { title: task.title, body, scope: task.scope, depends_on: task.depends_on };
      const est = estimateComplexity(refineReq);
      task.complexity = est.level;
      task.complexity_auto = true;
      auto = `сложность предложена автоматически: ${est.reason}`;
    }
    // галочки строгости: нет — задача на доверии; «проверка другим агентом» сама при сложности hard
    task.strict_tests = !doc && data.strict_tests === true;
    task.strict_security = data.strict_security === true;
    task.verify_agent = data.verify_agent ?? defaultVerifyAgent(task.complexity);
    const t = insertTask(db, task, body);
    taskChanged(db, projectId, t.id, { created: true });
    log.event(projectId, t.id, "lead", "создана", "created");
    if (auto) log.event(projectId, t.id, "sheber", auto, "note");
    log.changed(t);
    if (t.parent_id) parentEvent(projectId, t.parent_id, `добавлена подзадача ${t.id}: ${t.title}`, log);
    return t;
  });
  if (refineReq && deps.jev) void refineComplexity(projectId, created.id, refineReq, deps.jev);
  return created;
}

export function updateOp(core: BoardCore, projectId: number, id: string, data: UpdateTask): Task {
  const { db, now, op, needTask, checkParent, parentEvent } = core;
  return op((log) => {
    const before = needTask(projectId, id);
    const { complexity, parent_id, ...rest } = data;
    const patch: TaskPatch = { ...rest, updated: now() };
    let changedNote: string | null = null;
    let detachedFrom: string | undefined;
    let attachedTo: string | undefined;
    if (parent_id !== undefined && parent_id !== (before.parent_id ?? null)) {
      if (parent_id !== null) {
        checkParent(projectId, id, parent_id);
        if (before.children) {
          throw new BoardError(
            "bad_request",
            `${id} сама родитель (подзадач: ${before.children.total}): подзадачей её сделать нельзя, не больше двух уровней`,
          );
        }
        attachedTo = parent_id;
      }
      detachedFrom = before.parent_id;
      patch.parent_id = parent_id;
    }
    if (complexity !== undefined) {
      if (before.status === "work") {
        throw new BoardError("conflict", "сложность нельзя менять, пока задача в работе");
      }
      const prev = before.complexity ?? null;
      if (prev !== complexity) {
        patch.complexity = complexity;
        patch.complexity_auto = false;
        const label = (c: typeof prev) => (c ? COMPLEXITY_LABEL[c] : "не задана");
        changedNote = `сложность: ${label(prev)} → ${label(complexity)}`;
      }
    }
    const t = updateTask(db, projectId, id, patch);
    if (data.body !== undefined) taskChanged(db, projectId, id);
    if (changedNote) log.event(projectId, id, "lead", changedNote, "note");
    const flags = strictChangeNote(before, t);
    if (flags) log.event(projectId, id, "lead", flags, "note");
    log.changed(t);
    if (detachedFrom) parentEvent(projectId, detachedFrom, `отвязана подзадача ${id}`, log);
    if (attachedTo) parentEvent(projectId, attachedTo, `добавлена подзадача ${id}: ${t.title}`, log);
    return t;
  });
}

const STRICT_LABEL = { strict_tests: "тесты", strict_security: "безопасность", verify_agent: "проверка другим агентом" } as const;

/** Запись журнала о смене галочек строгости; не менялись — null. */
function strictChangeNote(before: Task, after: Task): string | null {
  const parts: string[] = [];
  for (const key of Object.keys(STRICT_LABEL) as (keyof typeof STRICT_LABEL)[]) {
    const was = before[key] === true;
    const now = after[key] === true;
    if (was !== now) parts.push(`${now ? "+" : "−"}${STRICT_LABEL[key]}`);
  }
  return parts.length > 0 ? `строгость: ${parts.join(", ")}` : null;
}

// Снимает черновик без проверки заполненности (как cmd_ready). Возвращает снятые ID.
export function readyOp(core: BoardCore, projectId: number, ids: string[] | "all"): string[] {
  const { db, op, needProject, needTask, move } = core;
  return op((log) => {
    needProject(projectId);
    const list = ids === "all" ? listTasks(db, projectId, { status: ["draft"] }).map((t) => t.id) : ids;
    if (list.length === 0 && ids !== "all") throw new BoardError("bad_request", "использование: sheber ready ID... | --all");
    const out: string[] = [];
    for (const id of list) {
      const t = needTask(projectId, id);
      if (t.status === "new") continue; // не черновик
      if (t.status !== "draft") throw new BoardError("conflict", `${id} нет в new/`);
      const nt = move(projectId, id, ["draft"], { status: "new" }, `${id} нет в new/`);
      log.event(projectId, id, "lead", "черновик снят, задача доступна исполнителям", "ready");
      log.changed(nt);
      out.push(id);
    }
    return out;
  });
}

// Черновики плана → new (как ready); задачи из skip остаются черновиками, причина уходит в left.
export function publishPlanDraftsOp(
  core: BoardCore,
  projectId: number,
  planId: number,
  skip: Map<string, string>,
): { published: string[]; left: { id: string; text: string }[] } {
  const { db, op, needProject, move } = core;
  return op((log) => {
    needProject(projectId);
    const published: string[] = [];
    const left: { id: string; text: string }[] = [];
    const drafts = listPlanTasks(db, projectId, planId)
      .filter((t) => t.status === "draft")
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const t of drafts) {
      const why = skip.get(t.id);
      if (why !== undefined) {
        left.push({ id: t.id, text: why });
        continue;
      }
      const nt = move(projectId, t.id, ["draft"], { status: "new" }, `${t.id} нет в draft`);
      log.event(projectId, t.id, "lead", "черновик снят, задача доступна исполнителям", "ready");
      log.changed(nt);
      published.push(t.id);
    }
    return { published, left };
  });
}

// Удаляет только черновики плана; событий по удалённым нет.
export function removePlanDraftsOp(core: BoardCore, projectId: number, planId: number): string[] {
  const { db, op, needProject } = core;
  return op(() => {
    needProject(projectId);
    const removed = deletePlanDrafts(db, projectId, planId);
    tasksRemoved(db, projectId, removed);
    return removed;
  });
}
