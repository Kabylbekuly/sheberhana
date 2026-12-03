import type { DatabaseSync } from "node:sqlite";
import { ORCHESTRA_SWARM_PARALLEL } from "@sheberhana/shared";
import type { KbPage, KbPageKind, Orchestra, OrchestraBuild } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { listPages } from "../db/kb.ts";
import {
  getOrchestra,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraMessages,
  updateOrchestra,
  updateOrchestraBuild,
} from "../db/orchestra.ts";
import { getPlan } from "../db/plans.ts";
import { listPlanTasks } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import { createPage, updatePage } from "../kb/pages.ts";
import type { KbAuthor } from "../kb/pages.ts";
import { approvePlan } from "../planning/view.ts";
import type { Swarm } from "../runner/swarm.ts";
import { contractPageTitle, specPageTitle } from "./result-prompt.ts";

// «Запустить рой» из одобренного итога: план итога утверждается, ТЗ и контракт — страницами базы,
// рой стартует, оркестр → swarm. Зовут кнопка (POST /api/orchestras/:id/swarm) и автопилот роя.

export const SWARM_STARTED_PREFIX = "Рой запущен";
export const SWARM_NOT_STARTED_PREFIX = "Рой не запущен";

export interface HandoffDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Board;
  swarm: Pick<Swarm, "start">;
}

export interface LaunchSwarmResult {
  orchestra: Orchestra;
  build: OrchestraBuild;
  main_task_id: string;
  pages: KbPage[];
}

const AUTHOR: KbAuthor = { name: "orchestra", kind: "agent" };

/** Страница с заголовком уже есть (не в корзине) — обновить, иначе создать. */
function upsertPage(db: DatabaseSync, projectId: number, title: string, kind: KbPageKind, body: string): KbPage {
  const found = listPages(db, projectId, { deleted: false }).find((p) => p.title === title);
  if (found) return updatePage(db, projectId, found.id, { title, kind, body, note: "итог оркестра" }, AUTHOR);
  return createPage(db, projectId, { title, kind, body }, AUTHOR);
}

function pageBody(text: string, mainId: string): string {
  const head = text.trimEnd();
  const link = `Главная задача: [[${mainId}]]`;
  return head === "" ? `${link}\n` : `${head}\n\n${link}\n`;
}

export function launchSwarm(deps: HandoffDeps, given: Orchestra): LaunchSwarmResult {
  const { db, bus, board, swarm } = deps;
  const o = getOrchestra(db, given.id) ?? given;
  if (o.kind === "idea") throw new BoardError("conflict", "Для чата идеи рой недоступен — передайте итог в оркестр");
  if (o.status !== "summary") {
    throw new BoardError("conflict", `Оркестр ${o.id} в статусе «${o.status}»: запустить рой нельзя`);
  }
  const build = latestOrchestraBuild(db, o.id);
  if (!build) throw new BoardError("conflict", `У оркестра ${o.id} нет сборки чата`);
  if (build.plan_id === null) throw new BoardError("conflict", "Итог ещё не собран — запустить рой нельзя");
  let plan = getPlan(db, build.plan_id);
  if (!plan) throw new BoardError("conflict", `План итога №${build.plan_id} не найден`);
  if (plan.status !== "ready" && plan.status !== "approved") {
    throw new BoardError("conflict", `Итог не готов (план №${plan.id} в состоянии «${plan.status}») — запустить рой нельзя`);
  }

  const before = listPlanTasks(db, plan.project_id, plan.id);
  const main = before.find((t) => t.parent_id === undefined);
  if (!main) throw new BoardError("conflict", `В плане №${plan.id} нет главной задачи — запустить рой нельзя`);
  const subtasks = before.filter((t) => t.parent_id === main.id).length;

  // план уже утвердили через «Планы» — там же стартовал рой; повторно не утверждаем и не стартуем
  if (plan.status === "ready") {
    const res = approvePlan({ db, board, bus }, plan);
    if (res.plan.status !== "approved") {
      const left = res.left.map((l) => `${l.id}: ${l.text}`).join("; ");
      throw new BoardError("conflict", `План №${plan.id} утверждён не целиком: ${left}`);
    }
    plan = res.plan;
    swarm.start(plan);
  }

  const pages = [
    upsertPage(db, o.project_id, specPageTitle(o.id, o.goal), "requirements", pageBody(build.spec, main.id)),
    upsertPage(db, o.project_id, contractPageTitle(o.id, o.goal), "free", pageBody(build.contract, main.id)),
  ];
  for (const p of pages) bus.emit({ type: "kb.changed", project_id: o.project_id, page_id: p.id });

  const at = nowSecond();
  const text =
    `${SWARM_STARTED_PREFIX}: главная задача ${main.id}, ${subtasks} подзадач, до ${ORCHESTRA_SWARM_PARALLEL} исполнителей. ` +
    "ТЗ и контракт — в базе знаний";
  const planId = plan.id;
  const { next, nextBuild, message } = withTx(db, () => {
    const round = listOrchestraMessages(db, build.id).reduce((max, m) => Math.max(max, m.round), 0);
    const m = insertOrchestraMessage(db, { build_id: build.id, author: "orchestrator", kind: "system", text, round, created: at });
    const b = updateOrchestraBuild(db, build.id, { status: "approved", updated: at });
    const n = updateOrchestra(db, o.id, { status: "swarm", plan_id: planId, main_task_id: main.id, updated: at });
    return { next: n, nextBuild: b, message: m };
  });
  bus.emit({ type: "orchestra.message", project_id: o.project_id, orchestra_id: o.id, build: build.number, message });
  bus.emit({ type: "orchestra.changed", project_id: o.project_id, orchestra: next });
  return { orchestra: next, build: nextBuild, main_task_id: main.id, pages };
}
