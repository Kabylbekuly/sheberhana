import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { OrchestraTeamSchema, OrchestraTeamRoleSchema, connectionAllowed, engineProvider } from "@sheberhana/shared";
import { z } from "zod";
import type {
  Agent,
  AgentRole,
  Model,
  Orchestra,
  OrchestraBuild,
  OrchestraMessage,
  OrchestraResultState,
  OrchestraRole,
  OrchestraTeam,
  OrchestraTeamModel,
  OrchestraTeamRole,
} from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { defaultAgentName, getAgentByName, getModelByKey, insertAgent } from "../db/agents.ts";
import {
  deleteOrchestraRole,
  getOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  listOrchestraMessages,
  listOrchestraRoles,
  updateOrchestra,
} from "../db/orchestra.ts";
import { getProject } from "../db/projects.ts";
import { getRoleByKey } from "../db/roles.ts";
import { withTx } from "../db/tx.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { exportKb } from "../kb/export.ts";
import { runLead } from "../planning/lead-run.ts";
import { TEAM_FILE, teamPrompt } from "./prompt.ts";
import type { ReplyEngine } from "./reply.ts";

// Первый шаг оркестра: по цели он сам подбирает роли (team.json), роли сохраняются в сборку,
// без автопилота владелец одобряет команду (и может править роли), потом — «команда готова».

export const KB_TEAM_DIR = "knowledge";
const DEFAULT_MAX_TURNS = 60;
/** Начало системного сообщения об одобрении: по нему определяется, что команду уже одобрили. */
export const TEAM_APPROVED_TEXT = "Команда одобрена";

/** «Команда готова»: вызывается, когда команда одобрена (владельцем или автопилотом). Дальше — раунды чата. */
export type TeamReadyHandler = (orchestra: Orchestra, build: OrchestraBuild, roles: OrchestraRole[]) => void;

export interface TeamDeps {
  db: DatabaseSync;
  bus: EventBus;
  logsDir?: string | undefined;
  /** Папка планов: команда пишется в `<plansDir>/orchestra-<id>/build-<n>/team.json`. */
  plansDir: string;
  /** Движки сервиса: модель роли должна быть из этих движков. */
  engines: Record<string, EngineAdapter>;
  /** Чем запускается сам оркестр. */
  lead: ReplyEngine;
  signal: AbortSignal;
  maxTurns?: number | undefined;
  onTeamReady?: TeamReadyHandler | undefined;
}

export interface TeamResult {
  /** Команда собрана и сохранена. */
  ok: boolean;
  roles: OrchestraRole[];
  run_id: number | null;
  /** Причина, если не вышло (оркестр уже помечен `failed`). */
  error?: string;
  /** Запуск остановлен — состояние оркестра не менялось. */
  stopped?: boolean;
}

export function teamDir(plansDir: string, orchestraId: number, buildNumber: number): string {
  return path.join(plansDir, `orchestra-${orchestraId}`, `build-${buildNumber}`);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const bad = (message: string): BoardError => new BoardError("bad_request", message);

// --- модель и агент роли

/** Модель из каталога для движка; нет такой или способ подключения не подходит движку — ошибка с понятным текстом. */
export function resolveModel(db: DatabaseSync, engine: string, id: string): Model {
  const model = getModelByKey(db, engineProvider(engine), id);
  if (!model) throw bad(`модели ${id} для движка ${engine} нет в каталоге`);
  const deny = connectionAllowed(model.connection, engine, id);
  if (deny) throw bad(deny);
  return model;
}

function agentName(roleKey: string, model: Model): string {
  const name = defaultAgentName(roleKey, model).replace(/[^A-Za-z0-9_.-]/g, "-");
  return name.slice(0, 40);
}

/** Агент «роль × модель»: существующий с тем же именем и параметрами или новый. Имя занято другим агентом — берём свободное с суффиксом. */
export function agentForRole(
  db: DatabaseSync,
  role: { key: string; rights: AgentRole; from_role: string | null },
  engine: string,
  model: Model,
): Agent {
  const base = agentName(role.key, model);
  let name = base;
  for (let n = 2; ; n++) {
    const existing = getAgentByName(db, name);
    if (!existing) break;
    if (existing.role === role.rights && existing.engine === engine && existing.model === model.model_id) return existing;
    if (n > 99) throw bad(`роль ${role.key}: не нашлось свободного имени агента на основе «${base}»`);
    const suffix = `-${n}`;
    name = `${base.slice(0, 40 - suffix.length)}${suffix}`;
  }
  const dir = role.from_role === null ? undefined : getRoleByKey(db, role.from_role);
  return insertAgent(db, {
    name,
    role: role.rights,
    engine,
    model: model.model_id,
    allowed_commands: [],
    ...(dir ? { role_id: dir.id } : {}),
  });
}

/** Проверка роли до записи: движок есть в сервисе, from_role есть в справочнике, модель — в каталоге. */
function checkRole(db: DatabaseSync, engines: string[] | null, r: OrchestraTeamRole): Model {
  if (engines && !engines.includes(r.model.engine)) {
    throw bad(`роль ${r.key}: движка ${r.model.engine} нет в сервисе`);
  }
  if (r.from_role !== null && !getRoleByKey(db, r.from_role)) {
    throw bad(`роль ${r.key}: from_role «${r.from_role}» нет в справочнике ролей`);
  }
  try {
    return resolveModel(db, r.model.engine, r.model.id);
  } catch (e) {
    throw bad(`роль ${r.key}: ${errorText(e)}`);
  }
}

// --- чтение team.json

export async function readTeam(file: string, kind: Orchestra["kind"] = "build"): Promise<{ team: OrchestraTeam } | { error: string }> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return { error: `файл ${TEAM_FILE} не создан` };
  }
  if (raw.trim() === "") return { error: `файл ${TEAM_FILE} пуст` };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { error: `файл ${TEAM_FILE} — не JSON` };
  }
  const schema = kind === "idea" ? z.object({ roles: z.array(OrchestraTeamRoleSchema) }) : OrchestraTeamSchema;
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { error: `неверный ${TEAM_FILE} — ${where}${issue?.message ?? "не по схеме"}` };
  }
  if (kind === "idea") {
    const roles = parsed.data.roles;
    const shape = teamShapeError(roles, kind);
    if (shape) return { error: shape };
    if (new Set(roles.map((r) => r.key)).size !== roles.length) return { error: "ключи ролей повторяются" };
    if (roles.length > 5 || !["analyst", "ideas", "skeptic"].every((key) => roles.some((r) => r.key === key))) {
      return { error: "Нужны Аналитик (analyst), Генератор идей (ideas), Скептик (skeptic) и до двух дополнительных ролей" };
    }
  }
  return { team: parsed.data };
}

// --- сообщения

function emitMessage(bus: EventBus, o: Orchestra, build: OrchestraBuild, message: OrchestraMessage): void {
  bus.emit({ type: "orchestra.message", project_id: o.project_id, orchestra_id: o.id, build: build.number, message });
}

function systemMessage(
  db: DatabaseSync,
  bus: EventBus,
  o: Orchestra,
  build: OrchestraBuild,
  text: string,
  runId: number | null = null,
): void {
  const m = insertOrchestraMessage(db, {
    build_id: build.id,
    author: "orchestrator",
    kind: "system",
    text,
    run_id: runId,
    created: nowSecond(),
  });
  emitMessage(bus, o, build, m);
}

/** Команда одобрена: есть сообщение `system` об одобрении в этой сборке. */
export function isTeamApproved(db: DatabaseSync, build: OrchestraBuild): boolean {
  return listOrchestraMessages(db, build.id).some((m) => m.kind === "system" && m.text.startsWith(TEAM_APPROVED_TEXT));
}

/** Не меньше одной роли `need` и одной `build` — тот же закон, что у team.json. */
export function teamShapeError(roles: (Pick<OrchestraRole, "phase"> & Partial<Pick<OrchestraRole, "rights">>)[], kind: Orchestra["kind"] = "build"): string | null {
  if (!roles.some((r) => r.phase === "need")) return "в команде нет роли фазы need («что нужно»)";
  if (kind === "idea") return roles.some((r) => r.phase !== "need" || (r.rights !== undefined && r.rights !== "worker"))
    ? "В чате идеи допустимы только роли need с правами worker" : null;
  if (!roles.some((r) => r.phase === "build")) return "в команде нет роли фазы build («как сделать»)";
  return null;
}

/**
 * Одобрение команды: сообщение `system`, затем «команда готова» (onTeamReady).
 * Нельзя, если оркестр не `running`, команда уже одобрена или в ней нет нужных ролей.
 */
export function approveTeam(
  db: DatabaseSync,
  bus: EventBus,
  o: Orchestra,
  build: OrchestraBuild,
  by: "owner" | "autopilot",
  onTeamReady?: TeamReadyHandler,
): OrchestraRole[] {
  if (o.status !== "running") throw new BoardError("conflict", `Оркестр ${o.id} в статусе «${o.status}»: одобрить команду нельзя`);
  if (isTeamApproved(db, build)) throw new BoardError("conflict", `Команда оркестра ${o.id} уже одобрена`);
  const roles = listOrchestraRoles(db, build.id);
  const shape = teamShapeError(roles, o.kind);
  if (shape) throw new BoardError("conflict", `Команду нельзя одобрить: ${shape}`);
  systemMessage(db, bus, o, build, by === "autopilot" ? `${TEAM_APPROVED_TEXT} автоматически (автопилот)` : `${TEAM_APPROVED_TEXT} владельцем`);
  onTeamReady?.(o, build, roles);
  return roles;
}

/**
 * Правки команды разрешены, пока оркестр жив и команда не одобрена, и на итоге (`summary`) — перед пересборкой,
 * если итог сейчас не собирается (`resultState` — состояние итога текущей сборки).
 */
export function assertTeamEditable(
  db: DatabaseSync,
  o: Orchestra,
  build: OrchestraBuild,
  resultState?: OrchestraResultState,
): void {
  if (o.status === "summary") {
    if (resultState === "running") {
      throw new BoardError("conflict", `Итог оркестра ${o.id} сейчас собирается: роли менять нельзя, дождитесь конца`);
    }
    return;
  }
  if (o.status !== "running" && o.status !== "paused") {
    throw new BoardError("conflict", `Оркестр ${o.id} в статусе «${o.status}»: менять роли нельзя`);
  }
  if (isTeamApproved(db, build)) throw new BoardError("conflict", `Команда оркестра ${o.id} уже одобрена: роли менять нельзя`);
}

/** Роль владельца: проверка, агент «роль × модель» и запись в сборку. Для POST /roles. */
export function addRole(db: DatabaseSync, build: OrchestraBuild, r: OrchestraTeamRole): OrchestraRole {
  const model = checkRole(db, null, r);
  return withTx(db, () => {
    const agent = agentForRole(db, r, r.model.engine, model);
    return insertOrchestraRole(db, {
      build_id: build.id,
      key: r.key,
      title: r.title,
      rights: r.rights,
      instruction: r.instruction,
      agent_id: agent.id,
      phase: r.phase,
      knowledge: r.knowledge,
      from_role: r.from_role,
    });
  });
}

/** Агент роли для новой модели. */
export function agentIdForModel(db: DatabaseSync, role: OrchestraRole, m: OrchestraTeamModel): number {
  let model: Model;
  try {
    model = resolveModel(db, m.engine, m.id);
  } catch (e) {
    throw bad(`роль ${role.key}: ${errorText(e)}`);
  }
  return agentForRole(db, role, m.engine, model).id;
}

// --- сохранение команды

function teamLine(r: OrchestraTeamRole): string {
  return `${r.title} · ${r.model.id} — ${r.why}`;
}

/** Роли и агенты одной транзакцией; прежние роли сборки заменяются. */
function saveTeam(db: DatabaseSync, build: OrchestraBuild, team: OrchestraTeam, engines: string[]): OrchestraRole[] {
  const models = team.roles.map((r) => checkRole(db, engines, r));
  return withTx(db, () => {
    for (const old of listOrchestraRoles(db, build.id)) deleteOrchestraRole(db, old.id);
    return team.roles.map((r, i) => {
      const agent = agentForRole(db, r, r.model.engine, models[i]!);
      return insertOrchestraRole(db, {
        build_id: build.id,
        key: r.key,
        title: r.title,
        rights: r.rights,
        instruction: r.instruction,
        agent_id: agent.id,
        phase: r.phase,
        knowledge: r.knowledge,
        from_role: r.from_role,
      });
    });
  });
}

/**
 * Запуск оркестра для подбора команды. Любой сбой (движок, файл, схема, модель) — оркестр `failed`
 * и сообщение `system` с причиной. Успех — роли в `orchestra_roles`, сообщение «Команда: …»;
 * с автопилотом сразу «команда готова», без него — ждём `POST /team/approve`.
 */
export async function runTeam(deps: TeamDeps, input: { orchestra: Orchestra; build: OrchestraBuild }): Promise<TeamResult> {
  const { db, bus } = deps;
  const { build } = input;
  const orchestra = getOrchestra(db, input.orchestra.id);
  if (!orchestra) throw new Error(`Оркестр ${input.orchestra.id} не найден`);
  let runId: number | null = null;

  const fail = (reason: string): TeamResult => {
    const failed = updateOrchestra(db, orchestra.id, { status: "failed", updated: nowSecond() });
    systemMessage(db, bus, failed, build, `Не удалось собрать команду: ${reason}`, runId);
    bus.emit({ type: "orchestra.changed", project_id: failed.project_id, orchestra: failed });
    return { ok: false, roles: [], run_id: runId, error: reason };
  };

  try {
    const project = getProject(db, orchestra.project_id);
    if (!project) throw new Error(`Проект ${orchestra.project_id} не найден`);
    const dir = teamDir(deps.plansDir, orchestra.id, build.number);
    await fs.mkdir(dir, { recursive: true });
    const kb = await exportKb(db, project.id, path.join(dir, KB_TEAM_DIR));
    const file = path.join(dir, TEAM_FILE);
    await fs.rm(file, { force: true });

    const lead = deps.lead;
    const res = await runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: project.id,
        adapter: lead.adapter,
        engine: lead.engine,
        ...(lead.model ? { model: lead.model } : {}),
        agent: lead.agent,
        ...(lead.agent_id !== undefined ? { agent_id: lead.agent_id } : {}),
        logLabel: `оркестр №${orchestra.id} · сборка ${build.number} · команда`,
        cwd: project.path,
        outDir: dir,
        ...(kb ? { kbDir: kb.dir } : {}),
        prompt: teamPrompt(db, { kind: orchestra.kind, goal: orchestra.goal, project, dir, kb, engines: Object.keys(deps.engines) }),
        maxTurns: deps.maxTurns ?? DEFAULT_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: [],
        signal: deps.signal,
        onStart(run) {
          runId = run.id;
        },
      },
    );
    runId = res.run.id;
    if (res.outcome === "stopped") return { ok: false, roles: [], run_id: runId, stopped: true };

    const parsed = await readTeam(file, orchestra.kind);
    if ("error" in parsed) {
      return fail(res.outcome === "failed" && res.endError ? `${parsed.error}; движок: ${res.endError}` : parsed.error);
    }
    const roles = saveTeam(db, build, parsed.team, Object.keys(deps.engines));

    const lines = parsed.team.roles.map((r) => `- ${teamLine(r)}`);
    systemMessage(db, bus, orchestra, build, ["Команда:", ...lines].join("\n"), runId);
    if (orchestra.autopilot) {
      approveTeam(db, bus, orchestra, build, "autopilot", deps.onTeamReady);
    } else {
      systemMessage(db, bus, orchestra, build, "Жду одобрения команды владельцем.");
    }
    return { ok: true, roles, run_id: runId };
  } catch (e) {
    return fail(errorText(e));
  }
}
