import type { DatabaseSync } from "node:sqlite";
import { engineProvider } from "@sheberhana/shared";
import type { Orchestra, OrchestraBuild, OrchestraMessage, OrchestraRole } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent, getModelByKey } from "../db/agents.ts";
import {
  getOrchestra,
  getOrchestraMessage,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraMessages,
  listOrchestraRoles,
  updateOrchestra,
  updateOrchestraBuild,
} from "../db/orchestra.ts";
import { getProject } from "../db/projects.ts";
import { getProjectRouting, getRouting } from "../db/routing.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { chooseModel } from "../routing/choose.ts";
import type { ReplyDeps, ReplyEngine } from "./reply.ts";
import { moderatorTurn, presetSpeakers, roundsDir, sopAcked, speakTurns, stuckRoles } from "./rounds-step.ts";
import type { Speaker, StepDeps, StuckInfo } from "./rounds-step.ts";
import { ENTER_TEXT, PHASE_DONE, RESTART_TEXT, ROLE_FAILED_TEXT, SUMMARY_READY_TEXT, WAIT_OWNER_TEXT } from "./rounds-text.ts";
import { AUTO_RETRY_TEXT, LIMIT_RETRY_FALLBACK_MIN, LIMIT_RETRY_MARK, MAX_AUTO_RETRIES, autoRetryCount, limitRetryAt } from "./rounds-text.ts";
import { buildSummaryText, chatPart, errorText, ideaSummaryText, partSpent, phaseOfChat } from "./rounds-text.ts";
import { isTeamApproved, runTeam, teamDir } from "./team.ts";

// Раунды чата: оркестр-модератор даёт слово ролям (до трёх одновременно), владелец вмешивается,
// сначала часть «что нужно», потом «как сделать», в конце — итог обсуждения.
// Тексты и итоги — в rounds-text.ts, ход модератора и ходы ролей — в rounds-step.ts.

export { CONTINUE_TEXT, ENTER_TEXT, MAX_ROLE_FAILURES, RESTART_TEXT, ROLE_FAILED_TEXT, SUMMARY_READY_TEXT, WAIT_OWNER_TEXT } from "./rounds-text.ts";
export { buildSummaryText, chatPart, ideaSummaryText, nextFileName, orchestraSpent, partSpent, phaseOfChat } from "./rounds-text.ts";

const MODERATOR = "orchestra";
/** Столько раундов подряд оркестр может не дать внятного решения, потом чат останавливается как сбойный. */
const MAX_MODERATOR_FAILURES = 2;

export interface RoundsDeps {
  db: DatabaseSync;
  bus: EventBus;
  engines: Record<string, EngineAdapter>;
  /** Папка планов: файлы раундов — в `<plansDir>/orchestra-<id>/build-<n>/` (рядом с team.json). */
  plansDir: string;
  logsDir?: string | undefined;
  maxTurns?: number | undefined;
  /** Чат дошёл до итога (статус `summary`): дальше — сборка итога в план. */
  onSummary?: ((orchestraId: number) => void) | undefined;
}

export interface OrchestraRunner {
  /** Новый оркестр: команда, затем (после одобрения или с автопилотом) раунды. */
  start(orchestraId: number): void;
  /** Запустить раунды, если оркестр идёт, команда одобрена и цикл ещё не работает; иначе — ничего. */
  kick(orchestraId: number): void;
  /** Сообщение владельца: ответ на блокирующий вопрос снимает паузу, иначе — разбудить цикл. */
  ownerMessage(orchestraId: number, message: OrchestraMessage): void;
  /** Прервать живые запуски оркестра и дождаться конца цикла. */
  stop(orchestraId: number): Promise<void>;
  /** После перезапуска сервиса: оркестры в `running` продолжаются. */
  resumeAll(): void;
  /** Тик: оркестры на паузе по лимиту движка, у которых время сброса прошло, продолжаются сами (не больше MAX_AUTO_RETRIES подряд). */
  retryLimitPaused(now?: Date): void;
  /** Кто сейчас пишет в чате оркестра: ключи ролей, `orchestrator` — во время хода модератора. */
  writing(orchestraId: number): string[];
  idle(): Promise<void>;
  stopAll(): Promise<void>;
}

interface Active {
  ctrl: AbortController;
  done: Promise<void>;
}

export function createOrchestraRunner(deps: RoundsDeps): OrchestraRunner {
  const { db, bus, engines, plansDir } = deps;
  const live = new Map<number, Active>();
  /** Просили запустить, пока цикл ещё жил: после его конца запускаем заново. */
  const again = new Set<number>();
  let closed = false;
  /** Кто пишет сейчас (в памяти): оркестр → ключи. */
  const typing = new Map<number, string[]>();

  function setWriting(o: Orchestra, build: OrchestraBuild, change: (list: string[]) => string[]): void {
    const before = typing.get(o.id) ?? [];
    const after = change([...before]);
    if (after.length === 0) typing.delete(o.id);
    else typing.set(o.id, after);
    if (after.length === before.length && after.every((k, i) => k === before[i])) return;
    bus.emit({ type: "orchestra.typing", project_id: o.project_id, orchestra_id: o.id, build: build.number, writing: after });
  }
  const startWriting = (o: Orchestra, build: OrchestraBuild, key: string) =>
    setWriting(o, build, (l) => (l.includes(key) ? l : [...l, key]));
  const stopWriting = (o: Orchestra, build: OrchestraBuild, key: string) =>
    setWriting(o, build, (l) => l.filter((k) => k !== key));

  const emitChanged = (o: Orchestra) => bus.emit({ type: "orchestra.changed", project_id: o.project_id, orchestra: o });

  function say(o: Orchestra, build: OrchestraBuild, text: string, round: number, runId: number | null = null): void {
    const m = insertOrchestraMessage(db, {
      build_id: build.id,
      author: "orchestrator",
      kind: "system",
      text,
      round,
      run_id: runId,
      created: nowSecond(),
    });
    bus.emit({ type: "orchestra.message", project_id: o.project_id, orchestra_id: o.id, build: build.number, message: m });
  }

  /** Меняет статус оркестра и его сборки вместе. */
  function setStatus(id: number, buildId: number, status: "running" | "paused" | "summary" | "failed", summary?: string): Orchestra {
    const at = nowSecond();
    if (status !== "failed") {
      updateOrchestraBuild(db, buildId, { status, ...(summary !== undefined ? { summary } : {}), updated: at });
    }
    const next = updateOrchestra(db, id, { status, updated: at });
    emitChanged(next);
    return next;
  }

  const statusOf = (id: number) => getOrchestra(db, id)?.status;

  // --- кто запускает

  function pickLead(projectId: number): ReplyEngine {
    let engine: string | undefined;
    for (const rule of [getProjectRouting(db, projectId).rules.hard, getRouting(db).rules.hard]) {
      if (rule && Object.hasOwn(engines, rule.engine)) {
        engine = rule.engine;
        break;
      }
    }
    if (engine === undefined) engine = Object.hasOwn(engines, "claude") ? "claude" : Object.keys(engines)[0];
    if (engine === undefined) throw new BoardError("bad_request", "В сервисе нет ни одного движка");
    const choice = chooseModel({
      task: { engine },
      runnerEngine: engine,
      base: "hard",
      level: "hard",
      project: getProjectRouting(db, projectId).rules,
      global: getRouting(db).rules,
    });
    if (choice.model && !getModelByKey(db, engineProvider(engine), choice.model)) {
      return { adapter: engines[engine]!, engine, agent: MODERATOR };
    }
    return { adapter: engines[engine]!, engine, ...(choice.model ? { model: choice.model } : {}), agent: MODERATOR };
  }

  function engineFor(role: OrchestraRole): ReplyEngine {
    const agent = role.agent_id === null ? undefined : getAgent(db, role.agent_id);
    if (!agent) throw new Error(`у роли ${role.key} нет агента`);
    const adapter = engines[agent.engine];
    if (!adapter) throw new Error(`движка ${agent.engine} нет в сервисе`);
    return { adapter, engine: agent.engine, ...(agent.model ? { model: agent.model } : {}), agent: agent.name, agent_id: agent.id };
  }

  const stepDeps: StepDeps = {
    db, bus, logsDir: deps.logsDir, maxTurns: deps.maxTurns, say, startWriting, stopWriting, engineFor, pickLead,
  };

  // --- цикл

  function finish(id: number, build: OrchestraBuild, round: number, reason: string | null): void {
    const o = getOrchestra(db, id);
    if (!o || o.status !== "running") return;
    const messages = listOrchestraMessages(db, build.id);
    const summary = o.kind === "idea"
      ? ideaSummaryText(o.goal, messages, reason, listOrchestraRoles(db, build.id))
      : buildSummaryText(o.goal, listOrchestraRoles(db, build.id), messages, reason);
    say(o, build, reason ? `${reason} — итог по тому, что есть.` : `${SUMMARY_READY_TEXT}.`, round);
    if (reason) say(o, build, `${SUMMARY_READY_TEXT}.`, round);
    setStatus(id, build.id, "summary", summary);
    try {
      if (o.kind !== "idea") deps.onSummary?.(id);
    } catch {
      /* сборка итога сама пишет о своих ошибках в чат */
    }
  }

  function failChat(id: number, build: OrchestraBuild, round: number, reason: string): void {
    const o = getOrchestra(db, id);
    if (!o || (o.status !== "running" && o.status !== "paused")) return;
    say(o, build, `Чат остановлен из-за ошибки: ${reason}`, round);
    setStatus(id, build.id, "failed");
  }

  async function runRounds(id: number, signal: AbortSignal): Promise<void> {
    const first = getOrchestra(db, id);
    const build = latestOrchestraBuild(db, id);
    if (!first || !build) return;
    const project = getProject(db, first.project_id);
    if (!project) throw new Error(`Проект ${first.project_id} не найден`);
    const { dir, kbDir } = await roundsDir(db, teamDir(plansDir, id, build.number), project.id);

    const history = listOrchestraMessages(db, build.id);
    let phase = first.kind === "idea" ? "need" as const : phaseOfChat(history);
    let round = history.reduce((max, m) => Math.max(max, m.round), 0);
    const base = chatPart(history).base;
    let handled = history.filter((m) => m.author !== "owner").reduce((max, m) => Math.max(max, m.id), 0);
    let failures = 0;
    const roleFailures = new Map<string, number>();
    const alive = () => !signal.aborted && statusOf(id) === "running";

    const replyDeps: ReplyDeps = {
      db,
      bus,
      ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}),
      project: { id: project.id, path: project.path, main_branch: project.main_branch },
      dir,
      ...(kbDir ? { kbDir } : {}),
      engineFor,
      signal,
      ...(deps.maxTurns !== undefined ? { maxTurns: deps.maxTurns } : {}),
    };

    while (alive()) {
      const o = getOrchestra(db, id)!;
      // потолки — на текущую часть обсуждения текущей сборки (новая сборка или «продолжить» считают заново)
      if (partSpent(db, chatPart(listOrchestraMessages(db, build.id)).messages) >= o.max_cost) {
        finish(id, build, round, `Достигнут потолок расхода (${o.max_cost} $)`);
        return;
      }
      if (round - base >= o.max_rounds) {
        finish(id, build, round, `Достигнут потолок раундов (${o.max_rounds})`);
        return;
      }
      round += 1;

      const roles = listOrchestraRoles(db, build.id);
      const phaseRoles = roles.filter((r) => r.phase === phase);
      const msgs = listOrchestraMessages(db, build.id);
      const startMax = msgs.reduce((max, m) => Math.max(max, m.id), 0);

      // слово владельца или первый круг идеи — без модератора
      const preset = presetSpeakers(stepDeps, { o, build, msgs, handled, phaseRoles, round });
      handled = startMax;

      let speakers: Speaker[] = [];
      let phaseDone: string | null = null;
      let moderatorRun: number | null = null;

      if (preset !== null) {
        speakers = preset;
      } else if (phaseRoles.length > 0) {
        const mod = await moderatorTurn(stepDeps, {
          o, build, project, round, base, phase, dir, kbDir, roles, phaseRoles, msgs, signal,
        });
        if (mod.stopped) return;
        moderatorRun = mod.moderatorRun;
        if (mod.problem !== null) {
          failures += 1;
          say(o, build, `Оркестр не смог назначить раунд ${round}: ${mod.problem}`, round, moderatorRun);
          if (failures >= MAX_MODERATOR_FAILURES) {
            failChat(id, build, round, `оркестр ${failures} раза подряд не назначил раунд`);
            return;
          }
          continue;
        }
        failures = 0;
        speakers = mod.speakers;
        phaseDone = mod.phaseDone;
      } else {
        phaseDone = "в части нет ролей";
      }

      if (phaseDone !== null) {
        const fresh = getOrchestra(db, id)!;
        say(fresh, build, `${PHASE_DONE[phase]} ${phaseDone}`, round, moderatorRun);
        if (phase === "need" && fresh.kind !== "idea") {
          phase = "build";
          const builders = roles.filter((r) => r.phase === "build");
          say(fresh, build, `${ENTER_TEXT} ${builders.map((r) => r.title).join(", ")}`, round);
          continue;
        }
        finish(id, build, round, null);
        return;
      }

      const results = await speakTurns(stepDeps, replyDeps, o, build, speakers, round);
      if (signal.aborted) return;

      // роль не отвечает: лимит движка или сбои подряд — пауза, владелец чинит и жмёт «Продолжить»
      const why: StuckInfo = { limit: false, other: false, until: null, unknownUntil: false };
      const stuck = stuckRoles(stepDeps, results, roleFailures, why);
      if (stuck.length > 0 && statusOf(id) === "running") {
        // пауза только из-за лимита движка и автоповторы не исчерпаны — пометка, когда продолжится само
        let auto = "";
        if (why.limit && !why.other && autoRetryCount(listOrchestraMessages(db, build.id)) < MAX_AUTO_RETRIES) {
          const fallback = new Date(Date.now() + LIMIT_RETRY_FALLBACK_MIN * 60_000);
          const at = why.until !== null && !why.unknownUntil ? why.until : fallback;
          auto = ` ${LIMIT_RETRY_MARK}${nowSecond(at)}.`;
        }
        say(getOrchestra(db, id)!, build, `${ROLE_FAILED_TEXT} ${stuck.join("; ")}. Устраните причину и нажмите «Продолжить».${auto}`, round);
        setStatus(id, build.id, "paused");
        return;
      }

      // блокирующий вопрос владельцу из этого раунда — пауза до ответа
      const asked = listOrchestraMessages(db, build.id).some(
        (m) => m.id > startMax && m.kind === "question" && m.blocking && m.to.includes("owner"),
      );
      if (asked && statusOf(id) === "running") {
        say(getOrchestra(db, id)!, build, WAIT_OWNER_TEXT, round);
        setStatus(id, build.id, "paused");
        return;
      }
      // Согласие со снимком до раунда: правки и вопросы этого раунда отменяют ACK.
      if (o.kind !== "idea" && alive() && sopAcked(stepDeps, o, build, phase, results, round)) {
        if (phase === "build") {
          finish(id, build, round, null);
          return;
        }
        phase = "build";
      }
    }
  }

  // --- запуск и управление

  function launch(id: number, fn: (signal: AbortSignal) => Promise<void>): void {
    if (closed) return;
    if (live.has(id)) {
      again.add(id);
      return;
    }
    const ctrl = new AbortController();
    const done = (async () => {
      await Promise.resolve();
      try {
        await fn(ctrl.signal);
      } catch (e) {
        const build = latestOrchestraBuild(db, id);
        if (build && !ctrl.signal.aborted) failChat(id, build, 0, errorText(e));
      } finally {
        live.delete(id);
        if (again.delete(id)) kick(id);
      }
    })();
    live.set(id, { ctrl, done });
  }

  function kick(id: number): void {
    const o = getOrchestra(db, id);
    if (closed || !o || o.status !== "running") return;
    const build = latestOrchestraBuild(db, id);
    if (!build || !isTeamApproved(db, build)) return;
    launch(id, (signal) => runRounds(id, signal));
  }

  function start(id: number): void {
    launch(id, async (signal) => {
      const o = getOrchestra(db, id);
      const build = latestOrchestraBuild(db, id);
      if (!o || !build) return;
      let ready = false;
      const res = await runTeam(
        {
          db,
          bus,
          ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}),
          plansDir,
          engines,
          lead: pickLead(o.project_id),
          signal,
          onTeamReady: () => {
            ready = true;
          },
        },
        { orchestra: o, build },
      );
      if (res.ok && ready) await runRounds(id, signal);
    });
  }

  function ownerMessage(id: number, message: OrchestraMessage): void {
    const o = getOrchestra(db, id);
    const build = latestOrchestraBuild(db, id);
    if (!o || !build) return;
    if (o.status === "paused" && message.reply_to !== null) {
      const q = getOrchestraMessage(db, message.reply_to);
      const lastSystem = [...listOrchestraMessages(db, build.id)].reverse().find((m) => m.kind === "system");
      const waiting = lastSystem?.text.startsWith(WAIT_OWNER_TEXT) === true;
      if (q && q.build_id === build.id && q.kind === "question" && q.blocking && q.to.includes("owner") && waiting) {
        setStatus(id, build.id, "running");
      }
    }
    // чат остановлен из-за ошибки: слово владельца возвращает его в работу (новый раунд), если команда уже одобрена
    if (o.status === "failed" && isTeamApproved(db, build) && listOrchestraRoles(db, build.id).length > 0) {
      const round = listOrchestraMessages(db, build.id).reduce((max, m) => Math.max(max, m.round), 0);
      say(o, build, "Чат возвращён в работу: пришло сообщение владельца.", round);
      setStatus(id, build.id, "running");
    }
    kick(id);
  }

  async function stop(id: number): Promise<void> {
    const a = live.get(id);
    if (!a) return;
    a.ctrl.abort();
    await a.done;
  }

  function resumeAll(): void {
    const rows = db.prepare("SELECT id FROM orchestras WHERE status = 'running' ORDER BY id").all();
    for (const row of rows) {
      const id = Number(row.id);
      const o = getOrchestra(db, id);
      const build = latestOrchestraBuild(db, id);
      if (!o || !build) continue;
      if (isTeamApproved(db, build)) {
        const round = listOrchestraMessages(db, build.id).reduce((max, m) => Math.max(max, m.round), 0);
        say(o, build, RESTART_TEXT, round);
        kick(id);
      } else if (listOrchestraRoles(db, build.id).length === 0) {
        start(id);
      }
    }
  }

  function retryLimitPaused(now: Date = new Date()): void {
    if (closed) return;
    const rows = db.prepare("SELECT id FROM orchestras WHERE status = 'paused' ORDER BY id").all();
    for (const row of rows) {
      const id = Number(row.id);
      const o = getOrchestra(db, id);
      const build = latestOrchestraBuild(db, id);
      if (!o || !build || o.status !== "paused" || live.has(id) || !isTeamApproved(db, build)) continue;
      const messages = listOrchestraMessages(db, build.id);
      const lastSystem = [...messages].reverse().find((m) => m.kind === "system");
      const at = lastSystem ? limitRetryAt(lastSystem.text) : null;
      if (!at || at > now || autoRetryCount(messages) >= MAX_AUTO_RETRIES) continue;
      const round = messages.reduce((max, m) => Math.max(max, m.round), 0);
      say(o, build, `${AUTO_RETRY_TEXT} (${autoRetryCount(messages) + 1} из ${MAX_AUTO_RETRIES}): лимит мог сброситься, чат продолжается.`, round);
      setStatus(id, build.id, "running");
      kick(id);
    }
  }

  const writing = (id: number): string[] => [...(typing.get(id) ?? [])];

  async function idle(): Promise<void> {
    while (live.size > 0) await Promise.all([...live.values()].map((a) => a.done));
  }

  /** Раз в минуту смотрим паузы по лимиту; таймер не держит процесс. */
  const retryTimer = setInterval(() => retryLimitPaused(), 60_000);
  retryTimer.unref();

  async function stopAll(): Promise<void> {
    closed = true;
    clearInterval(retryTimer);
    for (const a of live.values()) a.ctrl.abort();
    await idle();
  }

  return { start, kick, ownerMessage, stop, resumeAll, retryLimitPaused, writing, idle, stopAll };
}
