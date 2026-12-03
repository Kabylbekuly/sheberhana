import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_MAX_RUNNERS, ProjectWaitingSchema } from "@sheberhana/shared";
import type { ProjectLoad, ProjectWaiting, Task, TaskWaiting } from "@sheberhana/shared";
import { depsState, incompleteMessage, scopeConflict, takeBlocker } from "../core/rules.ts";
import { getProject } from "../db/projects.ts";
import { getCheckSlots } from "../db/settings.ts";
import { listTasks } from "../db/tasks.ts";
import { autoEngineSource, startBlocker } from "../runner/autostart.ts";
import { admitCheck, engineBusy, engineLoad } from "../runner/capacity.ts";
import { checkSlotStats } from "../runner/check-slots.ts";
import type { Pool } from "../runner/pool.ts";
import { primaryEngine, startableEngine } from "../runner/worker-claim.ts";
import type { EngineSource } from "../runner/worker-claim.ts";

// Почему новые задачи проекта стоят и загрузка машины — те же правила, что у запуска исполнителя:
// takeBlocker и startBlocker (зависимости, scope, max_runners), startableEngine (предел сессий движка),
// допуск по памяти (capacity; загрузка процессора старт не держит — её держат слоты проверок, они видны в
// load.checks). Ничего не меняет: допуск считается без записи причины отказа в пул.

export type WaitingPool = Pick<Pool, "list"> & Partial<Pick<Pool, "installed" | "admitState" | "engineNames">>;

const MB = 2 ** 20;

/** Причина ожидания из правил взятия: зависимость, scope, незаполненная карточка; null — правила пускают. */
function ruleWait(task: Task, all: Task[]): TaskWaiting | null {
  const text = takeBlocker(task, all);
  if (text === null) return null;
  const base = { task_id: task.id, text };
  if (incompleteMessage(task)) return { ...base, kind: "scope" };
  const deps = depsState(task, all);
  const dep = deps.unmerged[0] ?? deps.waiting[0];
  if (dep !== undefined) return { ...base, kind: "dep", blocker_id: dep };
  const clash = scopeConflict(task, all);
  return clash ? { ...base, kind: "scope", blocker_id: clash } : { ...base, kind: "scope" };
}

/**
 * Почему задачу сейчас не начать из-за движков: null — startableEngine (как у запуска) нашёл движок; иначе основной
 * движок задачи и причина «ждёт движок claude: 6/6».
 */
function taskEngineWait(s: EngineSource, task: Task): { engine: string; text: string } | null {
  if (startableEngine(s, task) !== null) return null;
  const { engine } = primaryEngine(s, task);
  return { engine, text: engineBusy(s.db, engine) ?? `ждёт движок ${engine}` };
}

// cpu — для старых ответов и совместимости схемы: допуск его больше не выдаёт
const HIDDEN_TEXT: Record<"engine" | "memory" | "cpu", string> = {
  engine: "ждёт свободный движок",
  memory: "ждёт памяти машины",
  cpu: "ждёт процессора машины",
};

/**
 * Ответ без данных машины — для входа с телефона: движки, их занятость и пределы, память и загрузка процессора
 * телефону закрыты (PHONE_READ_DENY закрывает /api/engines). Причины dep/scope/no_runner остаются как есть.
 */
export function hideMachine(w: ProjectWaiting): ProjectWaiting {
  const { memory: _m, admit, ...load } = w.load;
  const tasks = w.tasks.map((t): TaskWaiting => {
    if (t.kind !== "engine" && t.kind !== "memory" && t.kind !== "cpu") return t;
    const { engine: _e, ...rest } = t;
    const prefix = t.kind === "engine" ? "" : "исполнитель не запущен — ";
    return { ...rest, text: `${t.task_id}: ${prefix}${HIDDEN_TEXT[t.kind]}` };
  });
  return ProjectWaitingSchema.parse({
    tasks,
    load: {
      ...load,
      engines: [],
      ...(admit ? { admit: { kind: admit.kind, text: HIDDEN_TEXT[admit.kind] } } : {}),
      machine_hidden: true,
    },
  });
}

/** Почему стоят новые задачи проекта (по приоритету и ID) и загрузка; проекта нет — undefined. */
export function projectWaiting(db: DatabaseSync, pool: WaitingPool, projectId: number): ProjectWaiting | undefined {
  const project = getProject(db, projectId);
  if (!project) return undefined;
  const all = listTasks(db, projectId);
  const live = pool.list(projectId).filter((r) => r.alive);
  const idle = live.filter((r) => r.task_id === null).length;
  const max = project.max_runners ?? DEFAULT_MAX_RUNNERS;
  const autoStart = !!project.auto_start && !project.archived;

  const state = pool.admitState?.();
  const check = state ? admitCheck(state) : undefined;
  const admit = check?.blocker ?? undefined;

  const load: ProjectLoad = {
    runners: { live: live.length, idle, max },
    auto_start: autoStart,
    engines: engineLoad(db, pool.engineNames?.() ?? []),
    checks: checkSlotStats((kind) => getCheckSlots(db, kind)),
    ...(state && check
      ? {
          memory: {
            available_bytes: Math.max(0, Math.round(state.availableBytes)),
            need_bytes: check.needBytes,
            min_free_bytes: state.minFreeMb * MB,
            load1: Math.max(0, state.load1),
            cores: state.cores,
          },
        }
      : {}),
    ...(admit ? { admit } : {}),
  };

  const src = autoEngineSource(db, pool, projectId);
  const key = (t: Task) => `${t.priority} ${t.id}`;
  const fresh = all.filter((t) => t.status === "new").sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const tasks: TaskWaiting[] = [];
  for (const t of fresh) {
    const w = taskWait(t);
    if (w) tasks.push(w);
  }
  return ProjectWaitingSchema.parse({ tasks, load });

  function taskWait(t: Task): TaskWaiting | null {
    const rule = ruleWait(t, all);
    if (rule) return rule;
    const eng = taskEngineWait(src, t);
    if (eng) return { task_id: t.id, kind: "engine", text: `${t.id}: ${eng.text}`, engine: eng.engine };
    // свободный живой исполнитель возьмёт задачу сам — новый не нужен, ни предел, ни допуск не мешают
    if (idle > 0) return null;
    const full = startBlocker(t, all, max, live.length);
    if (full) return { task_id: t.id, kind: "no_runner", text: full };
    if (project!.archived) return { task_id: t.id, kind: "no_runner", text: `${t.id}: проект отключён — исполнители не запускаются` };
    if (!autoStart) {
      return { task_id: t.id, kind: "no_runner", text: `${t.id}: нет свободного исполнителя, автозапуск выключен — запустите исполнителя` };
    }
    if (admit) return { task_id: t.id, kind: admit.kind, text: `${t.id}: исполнитель не запущен — ${admit.text}` };
    return null;
  }
}
