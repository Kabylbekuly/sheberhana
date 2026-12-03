import type { DatabaseSync } from "node:sqlite";
import type { Orchestra, OrchestraBuild, OrchestraMessage, RebuildOrchestra } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import {
  createOrchestraBuild,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraMessages,
  listOrchestraRoles,
  updateOrchestra,
  updateOrchestraBuild,
} from "../db/orchestra.ts";
import type { NewOrchestraMessage } from "../db/orchestra.ts";
import { getPlan } from "../db/plans.ts";
import { withTx } from "../db/tx.ts";
import { discardPlan } from "../planning/view.ts";
import { CONTINUE_TEXT } from "./rounds.ts";
import type { OrchestraRunner } from "./rounds.ts";
import { TEAM_APPROVED_TEXT, teamShapeError } from "./team.ts";

// Пересборка чата на точке перед роем: «продолжить» — тот же чат с сообщением владельца и новой частью обсуждения;
// «с нуля» — новая сборка с ролями прошлой (вместе с правками владельца), прошлая остаётся в истории как `rebuilt`.

export interface RebuildDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Доска проекта: черновики плана прошлого итога удаляются через неё. */
  board?: Board | undefined;
  runner?: Pick<OrchestraRunner, "kick"> | undefined;
}

export interface RebuildResult {
  orchestra: Orchestra;
  /** Текущая сборка после пересборки (та же при «продолжить», новая при «с нуля»). */
  build: OrchestraBuild;
}

const conflict = (message: string): BoardError => new BoardError("conflict", message);

/** План итога сборки: идёт или утверждён — пересобирать нельзя; готов или не удался — отклоняется вместе с черновиками. */
function dropResultPlan(deps: RebuildDeps, o: Orchestra, build: OrchestraBuild): void {
  if (build.plan_id === null) return;
  const plan = getPlan(deps.db, build.plan_id);
  if (!plan || plan.status === "discarded") return;
  if (plan.status === "running") throw conflict(`Итог оркестра ${o.id} ещё собирается (план №${plan.id}): пересобрать чат нельзя`);
  if (plan.status === "approved") throw conflict(`План итога №${plan.id} уже утверждён: пересобрать чат нельзя`);
  if (!deps.board) throw conflict("Доска не настроена — черновики итога удалить нельзя");
  discardPlan({ db: deps.db, board: deps.board, bus: deps.bus }, plan);
}

/**
 * Пересборка чата из `summary` или `failed`. План итога отклоняется, у сборки сбрасываются `plan_id`, ТЗ и контракт.
 * `continue`: сообщение владельца (если есть текст), «Продолжение обсуждения», сборка и оркестр → `running`.
 * `fresh`: новая сборка с копией ролей, команда сразу одобрена, сообщение владельца; оркестр → `running`.
 */
export function rebuildOrchestra(deps: RebuildDeps, o: Orchestra, input: RebuildOrchestra): RebuildResult {
  const { db, bus } = deps;
  if (o.status !== "summary" && o.status !== "failed") {
    throw conflict(`Оркестр ${o.id} в статусе «${o.status}»: пересобрать чат можно только из итога или после сбоя`);
  }
  const current = latestOrchestraBuild(db, o.id);
  if (!current) throw new BoardError("not_found", `У оркестра ${o.id} нет сборки чата`);
  const shape = teamShapeError(listOrchestraRoles(db, current.id), o.kind);
  if (shape) throw conflict(`Чат нельзя пересобрать: ${shape}`);

  dropResultPlan(deps, o, current);

  const text = input.text.trim();
  const at = nowSecond();
  const added: OrchestraMessage[] = [];
  const add = (msg: Omit<NewOrchestraMessage, "created">) => added.push(insertOrchestraMessage(db, { ...msg, created: at }));
  const owner = (buildId: number, round: number) => {
    if (text !== "") add({ build_id: buildId, author: "owner", kind: "message", text, round });
  };

  const { orchestra, build } = withTx(db, () => {
    updateOrchestraBuild(db, current.id, { plan_id: null, spec: "", contract: "", updated: at });
    let build: OrchestraBuild;
    if (input.mode === "continue") {
      const round = listOrchestraMessages(db, current.id).reduce((max, m) => Math.max(max, m.round), 0);
      owner(current.id, round);
      add({ build_id: current.id, author: "orchestrator", kind: "system", text: CONTINUE_TEXT, round });
      build = updateOrchestraBuild(db, current.id, { status: "running", updated: at });
    } else {
      build = createOrchestraBuild(db, o.id, at, { copyRoles: true });
      add({ build_id: build.id, author: "orchestrator", kind: "system", text: `Сборка ${build.number} — с нуля` });
      add({ build_id: build.id, author: "orchestrator", kind: "system", text: `${TEAM_APPROVED_TEXT} владельцем (пересборка)` });
      owner(build.id, 0);
    }
    return { orchestra: updateOrchestra(db, o.id, { status: "running", updated: at }), build };
  });

  bus.emit({ type: "orchestra.changed", project_id: orchestra.project_id, orchestra });
  for (const message of added) {
    const number = message.build_id === build.id ? build.number : current.number;
    bus.emit({ type: "orchestra.message", project_id: orchestra.project_id, orchestra_id: orchestra.id, build: number, message });
  }
  deps.runner?.kick(orchestra.id);
  return { orchestra, build };
}
