import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ORCHESTRA_SPEAKERS_MAX } from "@sheberhana/shared";
import type { Orchestra, OrchestraBuild, OrchestraMessage, OrchestraRole, Project } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { listOrchestraMessages, listOrchestraRoles } from "../db/orchestra.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import { exportKb } from "../kb/export.ts";
import { runLead } from "../planning/lead-run.ts";
import { writeChatFile } from "./chat-file.ts";
import type { ChatParticipant } from "./chat-file.ts";
import { nextPrompt } from "./prompt.ts";
import { replyTurn } from "./reply.ts";
import type { ReplyDeps, ReplyEngine, ReplyResult } from "./reply.ts";
import { ENTER_TEXT, IDEA_SECTIONS, MAX_ROLE_FAILURES, PHASE_DONE, chatPart, nextFileName, readNext } from "./rounds-text.ts";
import { sopPrompt, sopState } from "./sop-draft.ts";
import { KB_TEAM_DIR } from "./team.ts";

// Шаги раунда чата оркестра: папка раундов, кто говорит без модератора, ход модератора,
// ходы ролей, разбор тех, кто не ответил, и согласие ролей с SOP.

const MODERATOR_MAX_TURNS = 30;

/** Что шагам раунда нужно от раннера: база, шина и его функции записи в чат. */
export interface StepDeps {
  db: DatabaseSync;
  bus: EventBus;
  logsDir?: string | undefined;
  maxTurns?: number | undefined;
  say(o: Orchestra, build: OrchestraBuild, text: string, round: number, runId?: number | null): void;
  startWriting(o: Orchestra, build: OrchestraBuild, key: string): void;
  stopWriting(o: Orchestra, build: OrchestraBuild, key: string): void;
  engineFor(role: OrchestraRole): ReplyEngine;
  pickLead(projectId: number): ReplyEngine;
}

export interface Speaker {
  role: OrchestraRole;
  about: string;
}

export interface ModeratorInput {
  o: Orchestra;
  build: OrchestraBuild;
  project: Project;
  round: number;
  base: number;
  phase: "need" | "build";
  dir: string;
  kbDir?: string | undefined;
  roles: OrchestraRole[];
  phaseRoles: OrchestraRole[];
  msgs: OrchestraMessage[];
  signal: AbortSignal;
}

export type ModeratorResult =
  | { stopped: true }
  | { stopped: false; problem: string | null; speakers: Speaker[]; phaseDone: string | null; moderatorRun: number | null };

/** Папка раундов сборки и выгрузка базы знаний рядом (не вышло — чат идёт без неё). */
export async function roundsDir(db: DatabaseSync, dir: string, projectId: number): Promise<{ dir: string; kbDir?: string | undefined }> {
  await fs.mkdir(dir, { recursive: true });
  try {
    const kb = await exportKb(db, projectId, path.join(dir, KB_TEAM_DIR));
    if (kb) return { dir, kbDir: kb.dir };
  } catch {
    /* без базы знаний чат идёт */
  }
  return { dir };
}

export interface PresetInput {
  o: Orchestra;
  build: OrchestraBuild;
  msgs: OrchestraMessage[];
  /** Сообщения владельца с id не больше этого уже учтены. */
  handled: number;
  phaseRoles: OrchestraRole[];
  round: number;
}

/**
 * Говорящие без модератора: роли, к которым обратился владелец, или (в идее) роли без оценки в первом круге.
 * null — слово назначает модератор.
 */
export function presetSpeakers(deps: Pick<StepDeps, "say">, input: PresetInput): Speaker[] | null {
  const { o, build, msgs, handled, phaseRoles, round } = input;
  const direct: string[] = [];
  for (const m of msgs) {
    if (m.author !== "owner" || m.id <= handled) continue;
    for (const k of m.to) {
      if (phaseRoles.some((r) => r.key === k) && !direct.includes(k)) direct.push(k);
    }
  }
  const unsaid = o.kind === "idea" ? phaseRoles.filter((r) =>
    !chatPart(msgs).messages.some((m) => m.author === r.key && m.kind === "message")) : [];
  if (unsaid.length > 0 && direct.length === 0) {
    const speakers = unsaid.slice(0, ORCHESTRA_SPEAKERS_MAX).map((role) => ({ role, about: "Первый круг: оцени идею со своей стороны" }));
    deps.say(o, build, `Слово: ${speakers.map((s) => s.role.title).join(", ")}`, round);
    return speakers;
  }
  if (direct.length > 0) {
    const speakers = direct
      .slice(0, ORCHESTRA_SPEAKERS_MAX)
      .map((k) => ({ role: phaseRoles.find((r) => r.key === k)!, about: "ответь владельцу" }));
    deps.say(o, build, `Слово по просьбе владельца: ${speakers.map((s) => s.role.title).join(", ")}`, round);
    return speakers;
  }
  return null;
}

/**
 * Все роли части согласны с SOP (снимок после раунда, все ответили): пишет конец части
 * и, если это была часть «что нужно», — кто заходит. true — часть закончена.
 */
export function sopAcked(
  deps: Pick<StepDeps, "db" | "say">,
  o: Orchestra,
  build: OrchestraBuild,
  phase: "need" | "build",
  results: { res: ReplyResult }[],
  round: number,
): boolean {
  const roles = listOrchestraRoles(deps.db, build.id);
  const active = roles.filter((r) => r.phase === phase);
  const state = sopState(o.goal, roles, listOrchestraMessages(deps.db, build.id));
  if (active.length === 0 || !active.every((r) => state.acks.has(r.key)) || !results.every((r) => r.res.answered)) return false;
  deps.say(o, build, `${PHASE_DONE[phase]} Все роли ACK по SOP версии ${state.draft.revision}.\n${sopPrompt(state.draft)}`, round);
  if (phase === "need") {
    deps.say(o, build, `${ENTER_TEXT} ${roles.filter((r) => r.phase === "build").map((r) => r.title).join(", ")}`, round);
  }
  return true;
}

/**
 * Ход модератора: chat.md, запуск lead, разбор next-<раунд>.json.
 * Итог — кому слово, конец части или проблема (раунд не назначен); `stopped` — запуск прерван.
 */
export async function moderatorTurn(deps: StepDeps, input: ModeratorInput): Promise<ModeratorResult> {
  const { db, bus, say } = deps;
  const { o, build, project, round, base, phase, dir, kbDir, roles, phaseRoles, msgs, signal } = input;
  const speakers: Speaker[] = [];
  let phaseDone: string | null = null;
  let moderatorRun: number | null = null;
  const nextFile = path.join(dir, nextFileName(round));
  await fs.rm(nextFile, { force: true });
  const participants: ChatParticipant[] = roles.map((r) => {
    let model: string | undefined;
    try {
      model = deps.engineFor(r).model;
    } catch {
      /* подпись без модели */
    }
    return { role: r, model };
  });
  const chatFile = await writeChatFile(dir, { goal: o.goal, participants, messages: msgs });
  const lead = deps.pickLead(o.project_id);
  deps.startWriting(o, build, "orchestrator");
  let res: Awaited<ReturnType<typeof runLead>>;
  try {
    res = await runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: project.id,
        adapter: lead.adapter,
        engine: lead.engine,
        ...(lead.model ? { model: lead.model } : {}),
        agent: lead.agent,
        logLabel: `оркестр №${o.id} · сборка ${build.number} · раунд ${round} · модератор`,
        cwd: project.path,
        outDir: dir,
        ...(kbDir ? { kbDir } : {}),
        prompt: nextPrompt({
          kind: o.kind,
          goal: o.goal,
          round: round - base,
          phase,
          chatFile,
          nextFile,
          dir,
          project,
          roles: phaseRoles.map((r) => ({ key: r.key, title: r.title, phase: r.phase })),
          maxRounds: o.max_rounds,
          sopDraft: sopState(o.goal, roles, msgs).draft,
        }),
        maxTurns: deps.maxTurns ?? MODERATOR_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: [],
        signal,
        onStart(run) {
          moderatorRun = run.id;
        },
      },
    );
  } finally {
    deps.stopWriting(o, build, "orchestrator");
  }
  if (res.outcome === "stopped" || signal.aborted) return { stopped: true };
  moderatorRun = res.run.id;

  const parsed = await readNext(nextFile);
  let problem: string | null = null;
  if ("error" in parsed) {
    problem = res.outcome === "failed" && res.endError ? `${parsed.error}; движок: ${res.endError}` : parsed.error;
  } else if (parsed.next.phase_done && !(parsed.next.speakers && parsed.next.speakers.length > 0)) {
    const summary = parsed.next.phase_done.summary;
    phaseDone = summary;
    if (o.kind === "idea" && !IDEA_SECTIONS.every((section) => summary.split("\n").some((line) => line.trim() === `## ${section}`))) {
      problem = "Итог идеи должен содержать разделы: " + IDEA_SECTIONS.join(", ");
    }
  } else {
    const dropped: string[] = [];
    for (const s of parsed.next.speakers ?? []) {
      const r = phaseRoles.find((x) => x.key === s.role);
      if (r && !speakers.some((x) => x.role.key === r.key)) speakers.push({ role: r, about: s.about });
      else if (!r) dropped.push(s.role);
    }
    if (speakers.length === 0) {
      problem = `в части нет ролей ${dropped.map((k) => `«${k}»`).join(", ")}; нужны: ${phaseRoles.map((r) => r.key).join(", ")}`;
    } else if (dropped.length > 0) {
      say(o, build, `Оркестр назвал ролей, которых нет в этой части: ${dropped.join(", ")} — пропущены.`, round, moderatorRun);
    }
  }
  if (problem === null && phaseDone === null) {
    say(o, build, `Слово: ${speakers.map((s) => s.role.title).join(", ")}`, round, moderatorRun);
  }
  return { stopped: false, problem, speakers, phaseDone, moderatorRun };
}

/** Ходы ролей раунда параллельно; пока роль пишет, она в списке «пишут». */
export function speakTurns(
  deps: StepDeps,
  replyDeps: ReplyDeps,
  o: Orchestra,
  build: OrchestraBuild,
  speakers: Speaker[],
  round: number,
): Promise<{ role: OrchestraRole; res: ReplyResult }[]> {
  return Promise.all(
    speakers.map(async (s) => {
      deps.startWriting(o, build, s.role.key);
      try {
        return { role: s.role, res: await replyTurn(replyDeps, { build, role: s.role, about: s.about, round }) };
      } finally {
        deps.stopWriting(o, build, s.role.key);
      }
    }),
  );
}

/** Из-за чего пауза: лимит движка (и когда он сбросится), иная причина; по ней решается, продолжаться ли самому. */
export interface StuckInfo {
  limit: boolean;
  other: boolean;
  /** Самое позднее названное движком время сброса. */
  until: Date | null;
  /** Хоть у одного лимита время сброса не названо. */
  unknownUntil: boolean;
}

/**
 * Кто не отвечает: лимит движка или сбои подряд (счёт — в `roleFailures`, ответ сбрасывает его).
 * Возвращает причины паузы; пусто — раунд продолжается.
 */
export function stuckRoles(
  deps: Pick<StepDeps, "engineFor">,
  results: { role: OrchestraRole; res: ReplyResult }[],
  roleFailures: Map<string, number>,
  info?: StuckInfo,
): string[] {
  const stuck: string[] = [];
  for (const { role, res } of results) {
    if (res.answered) {
      roleFailures.delete(role.key);
      continue;
    }
    const n = (roleFailures.get(role.key) ?? 0) + 1;
    roleFailures.set(role.key, n);
    let engine: string | undefined;
    try {
      engine = deps.engineFor(role).engine;
    } catch {
      /* без движка — только счёт сбоев */
    }
    const limit = engine !== undefined && res.error ? detectEngineLimit(engine, res.error) : null;
    if (limit) {
      stuck.push(`${role.title} — движок ${engine} упёрся в лимит расхода`);
      if (info) {
        info.limit = true;
        if (limit.until === null) info.unknownUntil = true;
        else if (info.until === null || limit.until > info.until) info.until = limit.until;
      }
    } else if (n >= MAX_ROLE_FAILURES) {
      stuck.push(`${role.title} не ответила ${n} раза подряд`);
      if (info) info.other = true;
    }
  }
  return stuck;
}
