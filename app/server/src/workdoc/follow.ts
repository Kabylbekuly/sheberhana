import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID, PLAN_STATUS_LABEL, WORK_DOC_DRAFT_OVER } from "@sheberhana/shared";
import type { DocLink, Plan } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { getPlan } from "../db/plans.ts";
import { listPlanTasks } from "../db/tasks.ts";
import type { Planner } from "../planning/planner.ts";
import { approvePlan } from "../planning/view.ts";
import { kickQueue } from "./choose.ts";
import { findLinkByPlan, getDocLink, listLinksByStatus, updateDocLink } from "./links.ts";
import { getWorkDoc } from "./store.ts";

// Итог быстрой задачи из рабочего документа (SPR-54-EPIC-WORK_DOC): план вида task закончился —
// выбор владельца до WORK_DOC_DRAFT_OVER задач утверждается сам (связь created), иначе — черновик (связь draft);
// у главной задачи — заметка-подпись автора абзаца. После любого конца плана проекта очередь документа запускает следующий выбор.
// approvePlan сам шлёт plan.changed — обработчик повторно-входимый: связь created/failed не трогается.

const ERROR_MAX = 2000;
/** Причина failed у связи planning без plan_id при старте сервиса. */
export const LAUNCH_INTERRUPTED = "запуск прерван, выберите вариант заново";
const ENDED:ReadonlySet<Plan["status"]> = new Set(["failed", "stopped", "discarded"]);

export interface DocFollowDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Board;
  planner: Pick<Planner, "startQuickTask">;
}

export interface DocFollow {
  stop(): void;
  /** Проход при старте: связи planning/draft по статусу плана, затем очередь проектов. */
  resolveAll(): Promise<void>;
  /** Дождаться запущенных запусков очереди (для тестов и остановки). */
  idle(): Promise<void>;
}

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.trim() === "" ? "ошибка без текста" : msg;
}

function docTitle(db: DatabaseSync, link: DocLink): string {
  try {
    return getWorkDoc(db, link.project_id, link.page_id).title;
  } catch {
    return `документ №${link.page_id}`;
  }
}

/** Текст подписи автора у главной задачи. */
export function signatureText(title: string, projectId: number, docId: number, authorName: string): string {
  return `Задача заведена из рабочего документа «${title}» (/p/${projectId}/docs/${docId}) — автор: ${authorName}`;
}

/** Главная задача плана: первая без parent_id (порядок listPlanTasks); нет задач — undefined. */
function mainTaskId(db: DatabaseSync, plan: Plan): { id: string; count: number } | undefined {
  const tasks = listPlanTasks(db, plan.project_id, plan.id);
  const main = tasks.find((t) => t.parent_id === undefined) ?? tasks[0];
  return main ? { id: main.id, count: tasks.length } : undefined;
}

export function startDocFollow(deps: DocFollowDeps): DocFollow {
  const { db, bus, board, planner } = deps;
  const chains = new Map<number, Promise<void>>();
  let stopped = false;

  const changed = (link: DocLink) => bus.emit({ type: "kb.changed", project_id: link.project_id, page_id: link.page_id });

  /** Связь из planning: сначала статус и task_id главной задачи, потом подпись — сбой заметки не откатывает переход. */
  const settle = (link: DocLink, plan: Plan, status: "created" | "draft"): void => {
    const main = mainTaskId(db, plan);
    if (!main) {
      fail(link, plan, "план не предложил задач");
      return;
    }
    updateDocLink(db, link.project_id, link.id, { status, task_id: main.id, error: null });
    changed(link);
    try {
      const title = docTitle(db, link);
      board.note(link.project_id, main.id, link.author, signatureText(title, link.project_id, link.page_id, link.author_name));
    } catch (e) {
      console.error(`связь документа №${link.id}: подпись автора у задачи ${main.id} не записана — ${errorText(e)}`);
    }
  };

  const fail = (link: DocLink, plan: Plan, reason?: string): void => {
    const text = reason ?? (plan.error.trim() !== "" ? plan.error : `план №${plan.id}: ${PLAN_STATUS_LABEL[plan.status]}`);
    updateDocLink(db, link.project_id, link.id, { status: "failed", error: text.slice(0, ERROR_MAX) });
    changed(link);
  };

  /** Свести связь с состоянием плана; синхронно, повторный вызов ничего не меняет. */
  const resolve = (plan: Plan, link: DocLink): void => {
    if (link.kind !== "task") return;
    // повторный вход: связь могла смениться во вложенном событии
    const cur = getDocLink(db, link.project_id, link.id);
    if (cur.status !== "planning" && cur.status !== "draft") return;
    if (plan.status === "running") return;
    if (ENDED.has(plan.status)) {
      fail(cur, plan);
      return;
    }
    if (plan.status === "approved") {
      if (cur.status === "planning") settle(cur, plan, "created");
      else {
        updateDocLink(db, cur.project_id, cur.id, { status: "created" });
        changed(cur);
      }
      return;
    }
    // ready: черновик уже подписан — ждёт владельца
    if (cur.status === "draft") return;
    const main = mainTaskId(db, plan);
    if (!main) {
      fail(cur, plan, "план не предложил задач");
      return;
    }
    const chosenByOwner = cur.author === "owner" || cur.author === "owner@phone" || cur.author === `user:${OWNER_USER_ID}`;
    if (chosenByOwner && main.count <= WORK_DOC_DRAFT_OVER) {
      try {
        // Решение владельца №37 (02.12.2026), docs/WORK-DOC.md: автоутверждение только для выбора владельца
        // и не больше WORK_DOC_DRAFT_OVER задач; выбор участника всегда ждёт владельца черновиком.
        // вложенное plan.changed(approved) переводит связь в created
        approvePlan({ db, board, bus }, plan);
      } catch (e) {
        console.error(`связь документа №${cur.id}: план №${plan.id} не утверждён сам — ${errorText(e)}`);
      }
      // утверждено не целиком (часть задач заблокирована) — ждёт владельца черновиком
      if (getDocLink(db, cur.project_id, cur.id).status === "planning") settle(cur, plan, "draft");
      return;
    }
    settle(cur, plan, "draft");
  };

  const kick = (projectId: number): Promise<void> => {
    const prev = chains.get(projectId) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (stopped) return;
      try {
        await kickQueue({ db, bus, board, planner }, projectId);
      } catch (e) {
        console.error(`очередь документов проекта №${projectId}: ${errorText(e)}`);
      }
    });
    chains.set(projectId, next);
    void next.then(() => {
      if (chains.get(projectId) === next) chains.delete(projectId);
    });
    return next;
  };

  const onPlan = (plan: Plan): void => {
    if (plan.kind === "task") {
      try {
        const link = findLinkByPlan(db, plan.id);
        if (link) resolve(plan, link);
      } catch (e) {
        console.error(`план №${plan.id}: связь документа не обновлена — ${errorText(e)}`);
      }
    }
    if (plan.status !== "running") void kick(plan.project_id);
  };

  const off = bus.on((e) => {
    if (stopped || e.type !== "plan.changed") return;
    onPlan(e.plan);
  });

  return {
    stop() {
      stopped = true;
      off();
    },
    async resolveAll() {
      for (const link of listLinksByStatus(db, ["planning", "draft"])) {
        try {
          if (link.kind !== "task") continue;
          if (link.plan_id === null) {
            // сервис остановился во время запуска: план мог уже вставиться и идти без связи — в очередь не возвращаем
            // (второй запуск того же абзаца), выбор делается заново
            if (link.status === "planning") {
              updateDocLink(db, link.project_id, link.id, { status: "failed", error: LAUNCH_INTERRUPTED });
              changed(link);
            }
            continue;
          }
          const plan = getPlan(db, link.plan_id);
          if (!plan || plan.project_id !== link.project_id) {
            // plan_id сбрасывается: ссылка на несуществующий или чужой план не проходит проверку записи связи
            updateDocLink(db, link.project_id, link.id, { status: "failed", plan_id: null, error: `план №${link.plan_id} не найден` });
            changed(link);
            continue;
          }
          resolve(plan, link);
        } catch (e) {
          console.error(`связь документа №${link.id}: не разрешена при старте — ${errorText(e)}`);
        }
      }
      const projects = new Set(listLinksByStatus(db, ["queued"]).map((l) => l.project_id));
      await Promise.all([...projects].map((pid) => kick(pid)));
    },
    async idle() {
      while (chains.size > 0) await Promise.all([...chains.values()]);
    },
  };
}
