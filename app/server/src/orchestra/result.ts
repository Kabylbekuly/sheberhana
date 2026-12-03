import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Orchestra, OrchestraBuild, OrchestraResult } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import {
  findBuildByPlan,
  getOrchestra,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraMessages,
  listOrchestraRoles,
  updateOrchestra,
  updateOrchestraBuild,
} from "../db/orchestra.ts";
import { getPlan } from "../db/plans.ts";
import { listPlanTasks } from "../db/tasks.ts";
import type { Planner } from "../planning/planner.ts";
import { writeChatFile } from "./chat-file.ts";
import { SWARM_NOT_STARTED_PREFIX, launchSwarm } from "./handoff.ts";
import type { HandoffDeps } from "./handoff.ts";
import { CONTRACT_FILE, RESULT_DIR, SPEC_FILE, orchestraPlanPrompt } from "./result-prompt.ts";
import { teamDir } from "./team.ts";
import { sopPrompt, sopState } from "./sop-draft.ts";

// Итог чата → обычный план (вид task) через планировщик: ТЗ и контракт файлами, главная задача и подзадачи роя.
// Состояние итога считается по плану в базе, а не по событиям: событие конца плана можно пропустить при перезапуске.

export const RESULT_START_TEXT = "Собираю итог: ТЗ, контракт и задачи";
export const RESULT_READY_TEXT = "Итог готов";
export const RESULT_FAILED_TEXT = "Итог не собран";
/** Исполнителей роя по умолчанию. */
const RESULT_PARALLEL = 2;

export interface OrchestraResultDeps {
  db: DatabaseSync;
  bus: EventBus;
  planner: Pick<Planner, "startOrchestraPlan" | "planDir">;
  /** Папка планов: chat.md итога — в папке сборки `<plansDir>/orchestra-<id>/build-<n>/`. */
  plansDir: string;
  /** Доска и рой для автопилота роя; можно задать позже через setHandoff. */
  handoff?: HandoffDeps | undefined;
}

export interface OrchestraResultService {
  /** Собрать итог текущей сборки (оркестр в `summary`, итога нет или он не собрался); ошибки — сообщением в чат. */
  start(orchestraId: number): Promise<void>;
  /** Состояние итога сборки по её плану. */
  state(build: OrchestraBuild): OrchestraResult;
  /** Доска и рой для автопилота роя: итог готов и у оркестра autopilot_swarm — рой запускается сам. */
  setHandoff(handoff: HandoffDeps): void;
  dispose(): void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readOptional(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function createOrchestraResult(deps: OrchestraResultDeps): OrchestraResultService {
  const { db, bus, planner, plansDir } = deps;
  let handoff: HandoffDeps | undefined = deps.handoff;
  /** Оркестры, итог которых сейчас запускается (до записи plan_id). */
  const starting = new Set<number>();
  /** Планы, конец которых уже обработан: событие и проверка после запуска не дублируют сообщение. */
  const finished = new Set<number>();
  let closed = false;

  function say(o: Orchestra, build: OrchestraBuild, text: string): void {
    const round = listOrchestraMessages(db, build.id).reduce((max, m) => Math.max(max, m.round), 0);
    const m = insertOrchestraMessage(db, { build_id: build.id, author: "orchestrator", kind: "system", text, round, created: nowSecond() });
    bus.emit({ type: "orchestra.message", project_id: o.project_id, orchestra_id: o.id, build: build.number, message: m });
  }

  function touched(id: number): void {
    const o = updateOrchestra(db, id, { updated: nowSecond() });
    bus.emit({ type: "orchestra.changed", project_id: o.project_id, orchestra: o });
  }

  function state(build: OrchestraBuild): OrchestraResult {
    if (build.plan_id === null) return { state: "none", plan_id: null, error: "" };
    const plan = getPlan(db, build.plan_id);
    if (!plan) return { state: "failed", plan_id: build.plan_id, error: `план №${build.plan_id} не найден` };
    if (plan.status === "running") return { state: "running", plan_id: plan.id, error: "" };
    if (plan.status === "ready" || plan.status === "approved") return { state: "ready", plan_id: plan.id, error: "" };
    const fallback = plan.status === "stopped" ? "план остановлен" : plan.status === "discarded" ? "план отклонён" : "план не собран";
    return { state: "failed", plan_id: plan.id, error: plan.error.trim() !== "" ? plan.error : fallback };
  }

  /**
   * Конец плана сборки: ТЗ, контракт и сообщение. Синхронно — шина зовёт подписчиков сразу из updatePlan,
   * поэтому никто не увидит план `ready` раньше, чем у сборки появятся spec и contract.
   */
  function finish(planId: number): void {
    if (closed || finished.has(planId)) return;
    const plan = getPlan(db, planId);
    if (!plan || (plan.status !== "ready" && plan.status !== "failed" && plan.status !== "stopped")) return;
    const build = findBuildByPlan(db, planId);
    if (!build) return;
    const o = getOrchestra(db, build.orchestra_id);
    if (!o) return;
    finished.add(planId);

    if (plan.status === "ready") {
      const dir = path.join(planner.planDir(planId), RESULT_DIR);
      const spec = readOptional(path.join(dir, SPEC_FILE));
      const contract = readOptional(path.join(dir, CONTRACT_FILE));
      updateOrchestraBuild(db, build.id, { spec: spec ?? "", contract: contract ?? "", updated: nowSecond() });
      const n = listPlanTasks(db, plan.project_id, planId).length;
      const lines = [`${RESULT_READY_TEXT}: ТЗ, контракт и ${n} задач (план №${planId})`];
      if (spec === null) lines.push(`Файла ${RESULT_DIR}/${SPEC_FILE} нет — ТЗ пусто.`);
      if (contract === null) lines.push(`Файла ${RESULT_DIR}/${CONTRACT_FILE} нет — контракт пуст.`);
      say(o, build, lines.join("\n"));
      // после выхода из emit планировщика: утверждение плана внутри его updatePlan сломало бы конец плана
      if (o.autopilot_swarm) setImmediate(() => autopilot(o.id, planId));
    } else {
      say(o, build, `${RESULT_FAILED_TEXT}: ${state(build).error}`);
    }
    touched(o.id);
  }

  /** Автопилот роя: оркестр всё ещё в summary с этим итогом — запустить рой; ошибка — сообщением в чат. */
  function autopilot(orchestraId: number, planId: number): void {
    if (closed || !handoff) return;
    const o = getOrchestra(db, orchestraId);
    const build = latestOrchestraBuild(db, orchestraId);
    if (o?.kind === "idea") return;
    if (!o || !build || !o.autopilot_swarm || o.status !== "summary" || build.plan_id !== planId) return;
    try {
      launchSwarm(handoff, o);
    } catch (e) {
      if (closed) return;
      say(o, build, `${SWARM_NOT_STARTED_PREFIX}: ${errorText(e)}`);
      touched(o.id);
    }
  }

  const off = bus.on((e) => {
    if (e.type === "plan.changed") finish(e.plan.id);
  });

  async function start(orchestraId: number): Promise<void> {
    if (closed || starting.has(orchestraId)) return;
    const o = getOrchestra(db, orchestraId);
    const build = latestOrchestraBuild(db, orchestraId);
    if (!o || !build || o.status !== "summary") return;
    const now = state(build).state;
    if (now === "running" || now === "ready") return;
    starting.add(orchestraId);
    try {
      const dir = teamDir(plansDir, o.id, build.number);
      await fs.mkdir(dir, { recursive: true });
      const participants = listOrchestraRoles(db, build.id).map((role) => {
        const agent = role.agent_id === null ? undefined : getAgent(db, role.agent_id);
        return { role, model: agent?.model ?? undefined };
      });
      const chatFile = await writeChatFile(dir, { goal: o.goal, participants, messages: listOrchestraMessages(db, build.id) });
      const draft = sopState(o.goal, participants.map((p) => p.role), listOrchestraMessages(db, build.id)).draft;
      const plan = await planner.startOrchestraPlan(o.project_id, {
        goal: o.goal,
        parallel: RESULT_PARALLEL,
        prompt: ({ project, dir: planDir, sprint, kb }) =>
          orchestraPlanPrompt({
            orchestraId: o.id,
            goal: o.goal,
            discussion: [build.summary, sopPrompt(draft),
              "Собирай ТЗ, контракт и задачи из накопленного SOP. Исправленные разделы имеют приоритет над ранними репликами чата. " +
              "Передай бэкенду и фронтенду один и тот же контракт API/таблиц. Для каждой задачи укажи непересекающийся scope; " +
              "общие файлы контракта поручай одной задаче, остальные зависят от неё. Не выдавай незакрытые вопросы за согласованные решения."].join("\n\n"),
            chatFile,
            project,
            planDir,
            sprint,
            kb,
            parallel: RESULT_PARALLEL,
          }),
      });
      updateOrchestraBuild(db, build.id, { plan_id: plan.id, updated: nowSecond() });
      say(o, build, `${RESULT_START_TEXT} (план №${plan.id})`);
      touched(o.id);
      // план мог закончиться раньше, чем сборка узнала свой plan_id
      finish(plan.id);
    } catch (e) {
      if (closed) return;
      say(o, build, `${RESULT_FAILED_TEXT}: ${errorText(e)}`);
      touched(o.id);
    } finally {
      starting.delete(orchestraId);
    }
  }

  function dispose(): void {
    closed = true;
    off();
  }

  function setHandoff(next: HandoffDeps): void {
    handoff = next;
  }

  return { start, state, setHandoff, dispose };
}
