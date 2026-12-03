import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  CreateOrchestraSchema,
  IdeaToOrchestraSchema,
  OrchestraKindSchema,
  OrchestraDetailSchema,
  OrchestraListItemSchema,
  OrchestraMessageSchema,
  OrchestraRoleSchema,
  OrchestraSchema,
  OrchestraTeamRoleSchema,
  OwnerMessageSchema,
  RebuildOrchestraSchema,
  UpdateOrchestraRoleSchema,
  UpdateOrchestraSchema,
} from "@sheberhana/shared";
import type { Orchestra, OrchestraBuild, OrchestraDetail, OrchestraListItem, OrchestraMessage } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { withTx } from "../db/tx.ts";
import {
  deleteOrchestraRole,
  getOrchestra,
  getOrchestraMessage,
  getOrchestraRoleByKey,
  insertOrchestra,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraBuilds,
  listOrchestraMessages,
  listOrchestraMessagesAfter,
  listOrchestraRoles,
  listOrchestras,
  orchestraListStats,
  updateOrchestra,
  updateOrchestraBuild,
  updateOrchestraRole,
} from "../db/orchestra.ts";
import { getProject } from "../db/projects.ts";
import { addRole, agentIdForModel, approveTeam, assertTeamEditable, isTeamApproved, teamShapeError } from "../orchestra/team.ts";
import type { TeamReadyHandler } from "../orchestra/team.ts";
import { orchestraSpent } from "../orchestra/rounds.ts";
import type { OrchestraRunner } from "../orchestra/rounds.ts";
import { orchestraStage } from "../orchestra/stage.ts";
import { sopState } from "../orchestra/sop-draft.ts";
import { getUsage } from "../db/runs.ts";
import { rebuildOrchestra } from "../orchestra/rebuild.ts";
import type { OrchestraResultService } from "../orchestra/result.ts";
import { launchSwarm } from "../orchestra/handoff.ts";
import type { Board } from "../core/board.ts";
import type { Swarm } from "../runner/swarm.ts";
import { parseBody } from "./errors.ts";

export interface OrchestraDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** «Команда готова» (одобрена владельцем): дальше — раунды чата. */
  onTeamReady?: TeamReadyHandler | undefined;
  /** Раунды чата: запуск команды при создании, пауза/продолжение/остановка, ответы владельца. */
  runner?: OrchestraRunner | undefined;
  /** Доска проекта (для роя из итога). */
  board?: Board | undefined;
  /** Рой подзадач плана итога. */
  swarm?: Pick<Swarm, "start"> | undefined;
  /** Сборка итога чата в план (нет — планирование не настроено). */
  result?: OrchestraResultService | undefined;
}

function numId(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw} не найден`);
  return id;
}

function queryInt(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const s = String(raw);
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n)) throw new BoardError("bad_request", `Неверный параметр ${name}: нужно целое число`);
  return n;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, board, swarm, orchestraRunner: runner, orchestraResult: result } = ctx;
  registerOrchestra(app, {
    db,
    bus,
    board,
    swarm,
    ...(runner ? { runner, onTeamReady: (o: { id: number }) => runner.kick(o.id) } : {}),
    ...(result ? { result } : {}),
  });
}

export function registerOrchestra(app: FastifyInstance, deps: OrchestraDeps): void {
  const { db, bus } = deps;
  // автопилот роя в сервисе итога: доска и рой есть здесь
  if (deps.result && deps.board && deps.swarm) deps.result.setHandoff({ db, bus, board: deps.board, swarm: deps.swarm });

  function project(raw: string): number {
    const id = numId(raw, "Проект");
    if (!getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  function orchestra(raw: string): Orchestra {
    const found = getOrchestra(db, numId(raw, "Оркестр"));
    if (!found) throw new BoardError("not_found", `Оркестр ${raw} не найден`);
    return found;
  }

  function currentBuild(o: Orchestra): OrchestraBuild {
    const b = latestOrchestraBuild(db, o.id);
    if (!b) throw new BoardError("not_found", `У оркестра ${o.id} нет сборки чата`);
    return b;
  }

  function pickBuild(o: Orchestra, raw: unknown): OrchestraBuild {
    const n = queryInt(raw, "build");
    if (n === undefined) return currentBuild(o);
    const found = listOrchestraBuilds(db, o.id).find((b) => b.number === n);
    if (!found) throw new BoardError("not_found", `Сборка ${n} оркестра ${o.id} не найдена`);
    return found;
  }

  /** Расход $ по ключам ролей выбранной сборки: usage запусков, на которые ссылаются сообщения роли. */
  function spentByRole(roleKeys: Set<string>, messages: OrchestraMessage[]): Record<string, number> {
    const runs = new Map<string, Set<number>>();
    for (const m of messages) {
      if (m.run_id === null || !roleKeys.has(m.author)) continue;
      const set = runs.get(m.author) ?? new Set<number>();
      set.add(m.run_id);
      runs.set(m.author, set);
    }
    const spent: Record<string, number> = {};
    for (const [key, ids] of runs) {
      let sum = 0;
      for (const id of ids) sum += getUsage(db, id)?.cost_usd ?? 0;
      spent[key] = sum;
    }
    return spent;
  }

  function detailOf(o: Orchestra, build: OrchestraBuild): OrchestraDetail {
    const roles = listOrchestraRoles(db, build.id);
    const messages = listOrchestraMessages(db, build.id);
    return OrchestraDetailSchema.parse({
      orchestra: o,
      build: o.kind === "idea" ? build : { ...build, sop_draft: sopState(o.goal, roles, messages).draft },
      builds: listOrchestraBuilds(db, o.id).map((b) => ({ number: b.number, status: b.status })),
      roles,
      messages,
      stage: orchestraStage(db, o, build, messages),
      writing: deps.runner?.writing(o.id) ?? [],
      spent: spentByRole(new Set(roles.map((r) => r.key)), messages),
      spent_total: orchestraSpent(db, o.id),
      ...(deps.result ? { result: deps.result.state(build) } : {}),
    });
  }
  const detail = detailOf;

  const emitChanged = (o: Orchestra) => bus.emit({ type: "orchestra.changed", project_id: o.project_id, orchestra: o });
  const emitMessage = (o: Orchestra, build: OrchestraBuild, message: OrchestraMessage) =>
    bus.emit({
      type: "orchestra.message",
      project_id: o.project_id,
      orchestra_id: o.id,
      build: build.number,
      message,
    });

  app.post<{ Params: { id: string } }>("/api/projects/:id/orchestras", async (req, reply) => {
    const projectId = project(req.params.id);
    const data = parseBody(CreateOrchestraSchema, req.body);
    const created = nowSecond();
    const { orchestra: o, build, message } = withTx(db, () => {
      const c = insertOrchestra(db, { project_id: projectId, ...data, created });
      const m = insertOrchestraMessage(db, {
        build_id: c.build.id,
        author: "orchestrator",
        kind: "system",
        text: `Оркестр создан: ${data.goal}`,
        created,
      });
      return { ...c, message: m };
    });
    emitChanged(o);
    emitMessage(o, build, message);
    deps.runner?.start(o.id);
    reply.code(201);
    return OrchestraSchema.parse(o);
  });

  app.get<{ Params: { id: string }; Querystring: { kind?: string } }>("/api/projects/:id/orchestras", async (req): Promise<OrchestraListItem[]> => {
    const projectId = project(req.params.id);
    const kind = req.query.kind === undefined ? undefined : parseBody(OrchestraKindSchema, req.query.kind);
    const stats = orchestraListStats(db, projectId);
    return listOrchestras(db, projectId, kind).map((o) => {
      const st = stats.get(o.id);
      return OrchestraListItemSchema.parse({
        id: o.id,
        kind: o.kind,
        source_id: o.source_id,
        goal: o.goal,
        status: o.status,
        build: st?.build ?? 1,
        messages: st?.messages ?? 0,
        created: o.created,
        updated: o.updated,
      });
    });
  });

  app.get<{ Params: { id: string }; Querystring: { build?: string } }>(
    "/api/orchestras/:id",
    async (req): Promise<OrchestraDetail> => {
      const o = orchestra(req.params.id);
      return detail(o, pickBuild(o, req.query.build));
    },
  );

  app.get<{ Params: { pid: string; id: string }; Querystring: { build?: string } }>(
    "/api/projects/:pid/orchestras/:id",
    async (req): Promise<OrchestraDetail> => {
      const projectId = project(req.params.pid);
      const o = orchestra(req.params.id);
      if (o.project_id !== projectId) throw new BoardError("not_found", `Оркестр ${o.id} не найден в проекте ${projectId}`);
      return detail(o, pickBuild(o, req.query.build));
    },
  );

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/to-orchestra", async (req, reply) => {
    const data = parseBody(IdeaToOrchestraSchema, req.body ?? {});
    const result = withTx(db, () => {
      const idea = orchestra(req.params.id);
      if (idea.kind !== "idea" || idea.status !== "summary") {
        throw new BoardError("conflict", "Передать в оркестр можно только чат идеи в статусе summary");
      }
      const created = nowSecond();
      const next = insertOrchestra(db, { project_id: idea.project_id, kind: "build", source_id: idea.id, goal: data.goal ?? idea.goal, created });
      const message = insertOrchestraMessage(db, {
        build_id: next.build.id, author: "orchestrator", kind: "system",
        text: `Из чата идеи №${idea.id}:\n\n${currentBuild(idea).summary}`, created,
      });
      const source = updateOrchestra(db, idea.id, { status: "done", report: `Передано в оркестр №${next.orchestra.id}`, updated: created });
      return { ...next, message, source };
    });
    emitChanged(result.source);
    emitChanged(result.orchestra);
    emitMessage(result.orchestra, result.build, result.message);
    deps.runner?.start(result.orchestra.id);
    reply.code(201);
    return OrchestraSchema.parse(result.orchestra);
  });

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/result", async (req): Promise<OrchestraDetail> => {
    const o = orchestra(req.params.id);
    if (o.kind === "idea") throw new BoardError("conflict", "Для чата идеи план не собирается — передайте итог в оркестр");
    const result = deps.result;
    if (!result) throw new BoardError("conflict", "Планирование не настроено — итог собрать нельзя");
    if (o.status !== "summary") {
      throw new BoardError("conflict", `Оркестр ${o.id} в статусе «${o.status}»: собрать итог нельзя`);
    }
    const build = currentBuild(o);
    const now = result.state(build);
    if (now.state === "running") throw new BoardError("conflict", `Итог уже собирается (план №${now.plan_id})`);
    if (now.state === "ready") throw new BoardError("conflict", `Итог уже готов (план №${now.plan_id})`);
    await result.start(o.id);
    const fresh = orchestra(req.params.id);
    return detail(fresh, currentBuild(fresh));
  });

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/swarm", async (req): Promise<OrchestraDetail> => {
    const o = orchestra(req.params.id);
    if (o.kind === "idea") throw new BoardError("conflict", "Для чата идеи рой недоступен — передайте итог в оркестр");
    if (!deps.board || !deps.swarm) throw new BoardError("conflict", "Рой не настроен — запустить нельзя");
    const res = launchSwarm({ db, bus, board: deps.board, swarm: deps.swarm }, o);
    return detail(res.orchestra, res.build);
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; build?: string } }>(
    "/api/orchestras/:id/messages",
    async (req) => {
      const o = orchestra(req.params.id);
      const build = pickBuild(o, req.query.build);
      const after = queryInt(req.query.after, "after");
      const list = after === undefined ? listOrchestraMessages(db, build.id) : listOrchestraMessagesAfter(db, build.id, after);
      return list.map((m) => OrchestraMessageSchema.parse(m));
    },
  );

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/messages", async (req, reply) => {
    const o = orchestra(req.params.id);
    const data = parseBody(OwnerMessageSchema, req.body);
    if (o.status === "stopped") throw new BoardError("conflict", `Оркестр ${o.id} остановлен — писать в чат нельзя`);
    const build = currentBuild(o);
    const keys = new Set(listOrchestraRoles(db, build.id).map((r) => r.key));
    const unknown = data.to.filter((k) => !keys.has(k));
    if (unknown.length > 0) {
      throw new BoardError("bad_request", `Нет таких ролей в текущей сборке: ${unknown.join(", ")}`);
    }
    if (data.reply_to !== undefined) {
      const target = getOrchestraMessage(db, data.reply_to);
      if (!target || target.build_id !== build.id) {
        throw new BoardError("bad_request", `Сообщения ${data.reply_to} нет в текущей сборке чата`);
      }
    }
    const message = insertOrchestraMessage(db, {
      build_id: build.id,
      author: "owner",
      to: data.to,
      kind: "message",
      text: data.text,
      ...(data.reply_to !== undefined ? { reply_to: data.reply_to } : {}),
      created: nowSecond(),
    });
    emitMessage(o, build, message);
    deps.runner?.ownerMessage(o.id, message);
    reply.code(201);
    return OrchestraMessageSchema.parse(message);
  });

  /** Меняет статус оркестра и его текущей сборки; `from` — из каких статусов переход допустим. */
  function transition(raw: string, to: "running" | "paused" | "stopped", from: Orchestra["status"][], verb: string) {
    const o = orchestra(raw);
    if (!from.includes(o.status)) {
      throw new BoardError("conflict", `Оркестр ${o.id} в статусе «${o.status}»: ${verb} нельзя`);
    }
    const build = currentBuild(o);
    const at = nowSecond();
    const next = withTx(db, () => {
      updateOrchestraBuild(db, build.id, { status: to, updated: at });
      return updateOrchestra(db, o.id, { status: to, updated: at });
    });
    emitChanged(next);
    return OrchestraSchema.parse(next);
  }

  /** После правки роли: обновить время оркестра и сообщить клиентам. */
  function touched(o: Orchestra): void {
    emitChanged(updateOrchestra(db, o.id, { updated: nowSecond() }));
  }

  const resultState = (build: OrchestraBuild) => deps.result?.state(build).state;

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/rebuild", async (req): Promise<OrchestraDetail> => {
    const o = orchestra(req.params.id);
    const data = parseBody(RebuildOrchestraSchema, req.body);
    const res = rebuildOrchestra({ db, bus, board: deps.board, runner: deps.runner }, o, data);
    return detail(res.orchestra, res.build);
  });

  const AddRoleSchema =OrchestraTeamRoleSchema.extend({ why: OrchestraTeamRoleSchema.shape.why.optional() });

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/team/approve", async (req) => {
    const o = orchestra(req.params.id);
    const build = currentBuild(o);
    approveTeam(db, bus, o, build, "owner", deps.onTeamReady);
    return detail(o, build);
  });

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/roles", async (req, reply) => {
    const o = orchestra(req.params.id);
    const build = currentBuild(o);
    const data = parseBody(AddRoleSchema, req.body);
    if (o.kind === "idea" && (data.phase !== "need" || data.rights !== "worker")) throw new BoardError("bad_request", "Для идеи роли только need с правами worker");
    assertTeamEditable(db, o, build, resultState(build));
    const role = addRole(db, build, { ...data, why: data.why ?? "добавлена владельцем" });
    touched(o);
    reply.code(201);
    return OrchestraRoleSchema.parse(role);
  });

  function editableRole(raw: string, key: string) {
    const o = orchestra(raw);
    const build = currentBuild(o);
    const role = getOrchestraRoleByKey(db, build.id, key);
    if (!role) throw new BoardError("not_found", `Роли ${key} нет в текущей сборке оркестра ${o.id}`);
    assertTeamEditable(db, o, build, resultState(build));
    return { o, role };
  }

  app.patch<{ Params: { id: string; key: string } }>("/api/orchestras/:id/roles/:key", async (req) => {
    const { o, role } = editableRole(req.params.id, req.params.key);
    const data = parseBody(UpdateOrchestraRoleSchema, req.body);
    if (o.kind === "idea" && data.phase !== undefined && data.phase !== "need") throw new BoardError("bad_request", "Для идеи роли только need");
    const agentId = data.model ? agentIdForModel(db, role, data.model) : undefined;
    const updated = updateOrchestraRole(db, role.id, {
      ...(data.instruction !== undefined ? { instruction: data.instruction } : {}),
      ...(data.knowledge !== undefined ? { knowledge: data.knowledge } : {}),
      ...(data.phase !== undefined ? { phase: data.phase } : {}),
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
    });
    touched(o);
    return OrchestraRoleSchema.parse(updated);
  });

  app.delete<{ Params: { id: string; key: string } }>("/api/orchestras/:id/roles/:key", async (req, reply) => {
    const { o, role } = editableRole(req.params.id, req.params.key);
    deleteOrchestraRole(db, role.id);
    touched(o);
    reply.code(204);
  });

  app.patch<{ Params: { id: string } }>("/api/orchestras/:id", async (req) => {
    const o = orchestra(req.params.id);
    const data = parseBody(UpdateOrchestraSchema, req.body);
    if (o.status === "stopped" || o.status === "done") {
      throw new BoardError("conflict", `Оркестр ${o.id} в статусе «${o.status}»: менять настройки нельзя`);
    }
    const next = updateOrchestra(db, o.id, {
      ...(data.autopilot !== undefined ? { autopilot: data.autopilot } : {}),
      ...(data.autopilot_swarm !== undefined ? { autopilot_swarm: data.autopilot_swarm } : {}),
      ...(data.max_rounds !== undefined ? { max_rounds: data.max_rounds } : {}),
      ...(data.max_cost !== undefined ? { max_cost: data.max_cost } : {}),
      updated: nowSecond(),
    });
    emitChanged(next);

    const build = latestOrchestraBuild(db, o.id);
    // автопилот включили, а команда ждёт одобрения — одобряем сами и запускаем раунды
    if (data.autopilot === true && build && next.status === "running" && !isTeamApproved(db, build)) {
      if (teamShapeError(listOrchestraRoles(db, build.id), next.kind) === null) {
        approveTeam(db, bus, next, build, "autopilot", deps.onTeamReady);
        deps.runner?.kick(next.id);
      }
    }
    // автопилот роя включили на готовом итоге — рой запускается сразу
    if (next.kind !== "idea" && data.autopilot_swarm === true && build && next.status === "summary" && deps.board && deps.swarm) {
      if (deps.result?.state(build).state === "ready") {
        launchSwarm({ db, bus, board: deps.board, swarm: deps.swarm }, next);
      }
    }
    return OrchestraSchema.parse(orchestra(req.params.id));
  });

  app.post<{ Params: { id: string } }>("/api/orchestras/:id/pause", async (req) =>
    transition(req.params.id, "paused", ["running"], "поставить на паузу"),
  );
  app.post<{ Params: { id: string } }>("/api/orchestras/:id/resume", async (req) => {
    const res = transition(req.params.id, "running", ["paused"], "продолжить");
    deps.runner?.kick(res.id);
    return res;
  });
  app.post<{ Params: { id: string } }>("/api/orchestras/:id/stop", async (req) => {
    const res = transition(req.params.id, "stopped", ["running", "paused", "summary", "approved", "swarm"], "остановить");
    await deps.runner?.stop(res.id);
    return res;
  });
}
