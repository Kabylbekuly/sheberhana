import type { DatabaseSync } from "node:sqlite";
import { clip, confidentYes, pct } from "../routing/jev.ts";
import type { JevClient, JevQuestion } from "../routing/jev.ts";
import { engineProvider } from "@sheberhana/shared";
import type { EngineEvent, LensFinding, LensKey, Project, Task } from "@sheberhana/shared";
import type { Board } from "./board.ts";
import type { EventBus } from "./bus.ts";
import { priceUsage, usageLine } from "./budget.ts";
import { nowSecond } from "./time.ts";
import { getModelByKey } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import { chainComplexity, chainStrictSecurity, epicKids, findingOwner, isEpicParent, isLanded } from "./rules.ts";
import { anchored, diffAnchors, fileDiff, findingLines, isBlocking, lensPrompt, lensesFor, parseFindings } from "./lenses-text.ts";
import type { LensPromptMemory } from "./lenses-text.ts";
import { applyBoundaries, deltaHunks, guardFindings, knownLimits, limitRefs, mapLine, outOfScope, refMatches } from "./lens-memory.ts";
import type { DeltaHunks, EarlierFinding } from "./lens-memory.ts";
import { insertLensRound, listLensRounds } from "../db/lens-rounds.ts";
import type { LensRound } from "../db/lens-rounds.ts";
import { effectiveRouting, getProjectRouting, getRouting } from "../db/routing.ts";
import { finishRun, insertRun, insertUsage } from "../db/runs.ts";
import { getTask, getTaskDetail, listLensesPending, listTasks, updateTask } from "../db/tasks.ts";
import type { EngineAdapter, EngineJob, EngineSession } from "../engines/types.ts";
import { git } from "../git/exec.ts";
import { ensureReviewWorktree, taskFilePath } from "../git/worktree.ts";
import { chooseModel, choiceLine } from "../routing/choose.ts";
import type { ModelChoice } from "../routing/choose.ts";

// «Охотники за багами»: перед проверкой или слиянием сложной задачи — 2–3 дешёвых проверяющих только на чтение,
// у каждого своя узкая линза. Пишут только то, что могут доказать строкой диффа.

// Задание линзы, разбор находок и якоря диффа — в lenses-text.ts; здесь раннер. Экспорты сохранены реэкспортом.
export { LENS_INSTRUCTIONS, LENS_LABEL, isBlocking, lensesFor, chainLensesFor, lensPrompt, parseFindings } from "./lenses-text.ts";
export { diffAnchors, anchored, findingComment, findingLines, lensReturnSection, fileDiff, withLensSummary } from "./lenses-text.ts";
export type { DiffAnchors } from "./lenses-text.ts";

// ---------- раннер ----------

export interface LensRunnerDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: Record<string, EngineAdapter>;
  log?: (line: string) => void;
  /** Jev: понижает до minor находки, которые не похожи на настоящий дефект этого изменения; нет — как раньше. */
  jev?: JevClient | undefined;
}

/** Jev понижает находку, только если уверен в «нет» хотя бы на столько. */
const JEV_FINDING_MIN_CONFIDENCE = 0.8;
/** Сколько диффа файла находки видит Jev. */
const JEV_FILE_DIFF_MAX = 4000;

export interface LensRunOptions {
  /** Движок исполнителя: модель линзы — по правилу easy, иначе модель этого движка по умолчанию. */
  engine: string;
  signal: AbortSignal;
}

export interface LensRunResult {
  /** Линзы остановлены: задача осталась с флагом, их перезапустят. */
  stopped: boolean;
  findings: LensFinding[];
}

/** Ответ на любую команду доски: линза только читает. */
const READ_ONLY: EngineSession = (() => {
  const no = async () => ({ ok: false, message: "линза только читает: команд доски у неё нет, ответ — JSON-массивом находок" });
  return { note: no, hold: no, done: no, approve: no, reject: no };
})();

/** Модель линзы: правило сложности easy (проекта, затем общее), если его движок есть; иначе — chooseModel на движке исполнителя. */
export function lensChoice(db: DatabaseSync, projectId: number, engine: string, engines: Record<string, unknown>): ModelChoice {
  const global = getRouting(db);
  const own = getProjectRouting(db, projectId);
  const eff = effectiveRouting(global, own);
  const { rule, from } = eff.rules.easy;
  if (rule && Object.hasOwn(engines, rule.engine)) {
    const source = from === "project" ? "project_rule" : "global_rule";
    return { engine: rule.engine, model: rule.model, source, level: "easy", reason: `линза: правило «лёгкая» → ${rule.model}` };
  }
  return chooseModel({ task: {}, runnerEngine: engine, base: "easy", level: "easy", project: own.rules, global: global.rules });
}

export function createLensRunner(deps: LensRunnerDeps) {
  const { db, board, bus, engines } = deps;
  const running = new Map<string, Promise<LensRunResult>>();
  const key = (pid: number, id: string) => `${pid}\u0000${id}`;
  const log = deps.log ?? (() => {});

  async function one(
    pid: number,
    task: Task,
    lens: LensKey,
    cwd: string,
    project: Project,
    choice: ModelChoice,
    signal: AbortSignal,
    seen: { memory: LensPromptMemory | null; limits: string | null; outside: string | null },
  ): Promise<{ lens: LensKey; findings: LensFinding[] | null; why?: string; stopped?: boolean }> {
    const adapter = engines[choice.engine];
    if (!adapter) return { lens, findings: null, why: `нет движка ${choice.engine}` };
    const id = task.id;
    const taskFile = taskFilePath(project.path, id);
    const job: EngineJob = {
      role: "reviewer",
      readOnly: true,
      agent: `lens-${lens}`,
      taskId: id,
      taskFile,
      cwd,
      prompt: lensPrompt({ lens, taskId: id, taskFile, cwd, mainBranch: project.main_branch, memory: seen.memory, limits: seen.limits, outside: seen.outside }),
      maxTurns: 30,
      mainBranch: project.main_branch,
      allowedCommands: [],
      session: READ_ONLY,
      signal,
    };
    if (choice.model) job.model = choice.model;
    const run = insertRun(db, {
      project_id: pid,
      task_id: id,
      agent: `lens-${lens}`,
      role: "reviewer",
      engine: choice.engine,
      ...(choice.model ? { model: choice.model } : {}),
      started: nowSecond(),
      ...(choice.level ? { complexity: choice.level } : {}),
      model_source: choice.source,
      model_reason: choice.reason,
    });
    bus.emit({ type: "run.started", run });
    const t0 = Date.now();
    const texts: string[] = [];
    let usage: Extract<EngineEvent, { type: "usage" }> | null = null;
    let exit: number | null = null;
    let endError = "";
    let ended = false;
    try {
      for await (const ev of adapter.run(job)) {
        bus.emit({ type: "run.event", run_id: run.id, project_id: pid, task_id: id, event: ev });
        if (ev.type === "text") texts.push(ev.text);
        else if (ev.type === "usage") usage = ev;
        else if (ev.type === "end") {
          exit = ev.exit_code;
          endError = ev.error ?? "";
          ended = true;
          break;
        }
      }
    } catch (e) {
      endError = e instanceof Error ? e.message : String(e);
      exit = 1;
    }
    if (!ended && exit === null) exit = signal.aborted ? null : 1;
    const seconds = Math.max(0, Math.round((Date.now() - t0) / 1000));
    let saved = null;
    if (usage) {
      const priced = priceUsage(usage, getModelByKey(db, engineProvider(choice.engine), usage.model));
      const { type: _t, ...fields } = usage;
      saved = { run_id: run.id, ...fields, cost_usd: priced.cost_usd, cost_source: priced.cost_source };
      insertUsage(db, saved);
      const t = getTask(db, pid, id);
      if (t) {
        const cost = Math.round((t.cost + priced.cost_usd) * 100) / 100;
        const tokens = t.tokens + usage.input + usage.output + usage.cache_read + usage.cache_write;
        bus.emit({ type: "task.changed", project_id: pid, task: updateTask(db, pid, id, { cost, tokens }) });
        const shown = { ...saved, cost_usd: Math.round(saved.cost_usd * 10000) / 10000 };
        board.note(pid, id, `lens-${lens}`, `расход линзы ${lens}: ${usageLine(choice.engine, shown, seconds)}`, "usage");
      }
    }
    const status = signal.aborted ? "stopped" : usage ? usage.status : "error";
    const done = finishRun(db, run.id, { finished: nowSecond(), status, exit_code: exit, seconds });
    bus.emit({ type: "run.finished", run: done, usage: saved });
    if (signal.aborted) return { lens, findings: null, stopped: true };
    const findings = parseFindings(lens, texts);
    if (findings === null) {
      const why = exit !== 0 ? `движок ${choice.engine} завершился с кодом ${exit ?? "—"}${endError ? `: ${endError.slice(0, 200)}` : ""}` : "ответ не JSON-массив находок";
      return { lens, findings: null, why };
    }
    return { lens, findings };
  }

  async function runNow(pid: number, id: string, o: LensRunOptions): Promise<LensRunResult> {
    const task = getTask(db, pid, id);
    const project = getProject(db, pid);
    if (!task || !project || !task.lenses_pending) return { stopped: false, findings: [] };
    // флаг уже стоит: решение «запускать» принято при закрытии; у конца цепочки сложность — по всей стопке
    const tasks = listTasks(db, pid);
    const lenses = lensesFor(project, { complexity: chainComplexity(task, tasks), strict_security: chainStrictSecurity(task, tasks), area: task.area });
    const notes: string[] = [];
    let all: LensFinding[] = [];
    let patch: string | null = null;
    let head: string | null = null;
    let limits: string | null = null;
    let outside: string | null = null;
    let answered: LensKey[] = [];
    if (lenses.length > 0) {
      let cwd: string | null = null;
      try {
        cwd = await ensureReviewWorktree(project.path, id);
      } catch (e) {
        notes.push(`линзы не запущены: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (cwd) {
        const choice = lensChoice(db, pid, o.engine, engines);
        board.note(pid, id, "sheber", `линзы ${lenses.join(", ")} — ${choiceLine(choice)}`);
        log(`${id}: линзы ${lenses.join(", ")}`);
        // память: прошлые круги этой задачи, что изменилось с них и раздел «Известные пределы»
        head = await headOf(project.path, id);
        const rounds = head ? listLensRounds(db, pid, id) : [];
        const deltas = deltaCache(project.path, head);
        const mem = await lensMemory(rounds, lenses, deltas);
        const taskBody = getTaskDetail(db, pid, id)?.body ?? "";
        limits = knownLimits(taskBody);
        outside = outOfScope(taskBody);
        for (const l of lenses) {
          if (rounds.some((r) => r.lenses.includes(l)) && !mem.memory.has(l)) {
            notes.push(`линза ${l}: коммит прошлого круга недоступен — смотрит весь дифф как на первом круге`);
          }
        }
        const results = await Promise.all(
          lenses.map((l) => one(pid, task, l, cwd!, project, choice, o.signal, { memory: mem.memory.get(l) ?? null, limits, outside })),
        );
        if (o.signal.aborted || results.some((r) => r.stopped)) return { stopped: true, findings: [] };
        answered = results.filter((r) => r.findings !== null).map((r) => r.lens);
        patch = await diffOf(project.path, project.main_branch, head ?? `task/${id}`);
        const anchors = patch === null ? null : diffAnchors(patch);
        for (const r of results) {
          if (r.findings === null) {
            notes.push(`линза ${r.lens} не дала результата: ${r.why ?? "нет ответа"}`);
            continue;
          }
          const kept = anchors ? r.findings.filter((f) => anchored(f, anchors)) : r.findings;
          const dropped = r.findings.length - kept.length;
          if (dropped > 0) notes.push(`линза ${r.lens}: отброшено находок без привязки к строке диффа — ${dropped}`);
          all = all.concat(kept);
        }
        // границы задачи работают на любом круге: major, названный «путь:строка» в пределах или «Вне задачи», не возвращает задачу
        const b = applyBoundaries(all, { limits, outside });
        all = b.findings;
        if (b.excluded.length > 0) {
          const title = `замечания о границах задачи («Известные пределы», «Вне задачи») не возвращают её — понижены до minor: ${b.excluded.length}`;
          notes.push([title, ...b.excluded.map((e) => `${e.source}: ${findingLines([e.finding])[0] ?? ""} (было ${e.finding.severity})`)].join("\n"));
        }
        if (mem.delta.size > 0) {
          const g = guardFindings(all, { delta: mem.delta, earlier: await earlierFindings(rounds, limits, deltas) });
          all = g.findings;
          if (g.seen.length > 0) {
            const title = `повторный круг: замечания на строках, которые прошлый круг уже видел, понижены до minor — ${g.seen.length}`;
            notes.push([title, ...findingLines(g.seen)].join("\n"));
          }
          if (g.limited.length > 0) {
            const title = `повтор замечаний, объяснённых в «Известных пределах», понижен до minor — ${g.limited.length}`;
            notes.push([title, ...findingLines(g.limited)].join("\n"));
          }
        }
      }
      all = await triage(task, all, patch ?? "", notes, limits);
      if (head && answered.length > 0) {
        insertLensRound(db, { project_id: pid, task_id: id, head, lenses: answered, findings: all, created: nowSecond() });
      }
    } else {
      notes.push("линзы для задачи выключены в проекте — пропущены");
    }
    // большая задача: своей работы у родителя нет — замечания уходят подзадачам
    if (isEpicParent(task, listTasks(db, pid))) epicLensesDone(pid, task, all, notes, project.main_branch);
    else board.lensesDone(pid, id, { findings: all, notes });
    return { stopped: false, findings: all };
  }

  /**
   * Итог линз большой задачи (дифф main...task/<родитель>). Замечаний строже minor нет — как у обычной задачи:
   * флаг снят, родитель идёт на слияние. Есть — каждое замечание уходит подзадаче, в scope которой его путь
   * (не нашлась — последней); подзадача с замечанием строже minor снимается с ветки родителя и возвращается
   * (как при возврате линзами: раздел в теле, счёт возвратов), родитель — в new до её исправления.
   */
  function epicLensesDone(pid: number, parent: Task, findings: LensFinding[], notes: string[], main: string): void {
    const landed = epicKids(parent, listTasks(db, pid)).filter(isLanded);
    if (!findings.some(isBlocking) || landed.length === 0) {
      board.lensesDone(pid, parent.id, { findings, notes });
      return;
    }
    const last = [...landed].sort((a, b) => (a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : a.id < b.id ? -1 : 1)).at(-1)!;
    const byKid = new Map<string, LensFinding[]>();
    for (const f of findings) {
      const kid = findingOwner(f.path, landed) ?? last;
      byKid.set(kid.id, [...(byKid.get(kid.id) ?? []), f]);
    }
    const returned: string[] = [];
    const branch = `task/${parent.id}`;
    for (const [kid, list] of byKid) {
      if (!list.some(isBlocking)) continue;
      // снять с ветки родителя: метку влития убрать, флаг линз — чтобы lensesDone вернул подзадачу
      updateTask(db, pid, kid, { merged: "", lenses_pending: true });
      board.lensesDone(pid, kid, { findings: list, notes: [`замечания линз большой задачи ${parent.id} (дифф ${main}...${branch}) по путям этой подзадачи`] });
      returned.push(`${kid} (${list.length})`);
    }
    const t = updateTask(db, pid, parent.id, { status: "new", owner: "", lenses_pending: false, lens_findings: findings });
    for (const n of notes) board.note(pid, t.id, "lenses", n);
    const head = `линзы большой задачи: замечания строже minor (${findings.filter(isBlocking).length}) розданы подзадачам — ${returned.join(", ")}; после исправления они снова вольются в ${branch}, и линзы посмотрят общий дифф ещё раз`;
    board.note(pid, t.id, "lenses", [head, ...findingLines(findings)].join("\n"));
  }

  // Блокирующие находки глазами Jev: «это настоящий дефект, внесённый этим изменением?» Уверенное «нет» — понижение до minor
  // (задача не возвращается исполнителю, находка остаётся видна). Нет ключа или сбой — находки как есть.
  async function triage(task: Task, findings: LensFinding[], patch: string, notes: string[], limits: string | null): Promise<LensFinding[]> {
    const blocking = findings.map((f, i) => ({ f, i })).filter(({ f }) => isBlocking(f));
    if (!deps.jev || blocking.length === 0) return findings;
    const questions: Record<string, JevQuestion> = {};
    const known = limits ? { known_limits: clip(limits, JEV_FILE_DIFF_MAX) } : {};
    const state: Record<string, unknown> = { task: { title: task.title, ...known }, findings: {} as Record<string, unknown> };
    for (const { f, i } of blocking) {
      (state.findings as Record<string, unknown>)[`f${i}`] = {
        lens: f.lens,
        path: f.path,
        line: f.line,
        severity: f.severity,
        text: f.text,
        file_diff: clip(fileDiff(patch, f.path), JEV_FILE_DIFF_MAX),
      };
      questions[`f${i}`] = {
        type: "noul",
        instructions: `Находка f${i} — настоящий дефект, внесённый этим изменением (видно в file_diff), который надо исправить до слияния?`,
        criteria: {
          true: "Да: реальная ошибка, уязвимость или пропущенный тест в изменённом коде.",
          false: "Нет: придирка, ложная тревога, проблема не из этого изменения, уже обработана или названа в known_limits задачи как сознательный предел.",
        },
      };
    }
    const answers = await deps.jev.ask(state, questions);
    if (!answers) return findings;
    const out = [...findings];
    for (const { f, i } of blocking) {
      const a = answers[`f${i}`];
      if (confidentYes(a, JEV_FINDING_MIN_CONFIDENCE) !== false || a?.type !== "noul") continue;
      out[i] = { ...f, severity: "minor" };
      notes.push(`Jev понизил до minor (${f.lens}, ${f.path}:${f.line}, было ${f.severity}): не похоже на дефект этого изменения, уверенность ${pct(1 - a.noul)}`);
    }
    return out;
  }

  /** Коммит ветки задачи, который сейчас смотрят линзы; ветки нет — null (тогда без памяти кругов). */
  async function headOf(repo: string, id: string): Promise<string | null> {
    try {
      const r = await git(repo, ["rev-parse", "--verify", "--quiet", `task/${id}^{commit}`]);
      const sha = r.stdout.trim();
      return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  /** Изменения от коммита прошлого круга до нынешнего (git diff -U0) с кэшем по коммиту; коммита нет — null. */
  function deltaCache(repo: string, head: string | null): (from: string) => Promise<DeltaHunks | null> {
    const cache = new Map<string, Promise<DeltaHunks | null>>();
    return (from) => {
      if (!head) return Promise.resolve(null);
      let p = cache.get(from);
      if (!p) {
        p = git(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", from, head]).then(
          (r) => (r.code === 0 ? deltaHunks(r.stdout) : null),
          () => null,
        );
        cache.set(from, p);
      }
      return p;
    };
  }

  /** У каждой линзы — свой прошлый круг (тот, где она ответила): что изменилось с него и её прежние замечания. */
  async function lensMemory(rounds: LensRound[], lenses: LensKey[], deltas: (from: string) => Promise<DeltaHunks | null>) {
    const delta = new Map<LensKey, DeltaHunks>();
    const memory = new Map<LensKey, LensPromptMemory>();
    for (const l of lenses) {
      const mine = rounds.filter((r) => r.lenses.includes(l));
      const prev = mine.at(-1);
      if (!prev) continue;
      const d = await deltas(prev.head);
      if (!d) continue; // коммита прошлого круга больше нет — смотреть как в первый раз
      delta.set(l, d);
      memory.set(l, { round: mine.length + 1, head: prev.head, earlier: mine.flatMap((r) => r.findings.filter((f) => f.lens === l)) });
    }
    return { delta, memory };
  }

  /** Прежние блокирующие замечания всех кругов: где их строка сейчас и названы ли они в «Известных пределах». */
  async function earlierFindings(rounds: LensRound[], limits: string | null, deltas: (from: string) => Promise<DeltaHunks | null>): Promise<EarlierFinding[]> {
    const refs = limits ? limitRefs(limits) : [];
    const out: EarlierFinding[] = [];
    for (const r of rounds) {
      const blocking = r.findings.filter(isBlocking);
      if (blocking.length === 0) continue;
      const d = await deltas(r.head);
      for (const f of blocking) {
        out.push({ finding: f, line: d ? mapLine(d.get(f.path), f.line) : null, limit: refs.some((ref) => refMatches(ref, f)) });
      }
    }
    return out;
  }

  async function diffOf(repo: string, main: string, ref: string): Promise<string | null> {
    try {
      const r = await git(repo, ["diff", "--no-color", "--no-ext-diff", `${main}...${ref}`]);
      return r.code === 0 ? r.stdout : null;
    } catch {
      return null;
    }
  }

  function run(pid: number, id: string, o: LensRunOptions): Promise<LensRunResult> {
    const k = key(pid, id);
    const cur = running.get(k);
    if (cur) return cur;
    const p = runNow(pid, id, o).finally(() => running.delete(k));
    running.set(k, p);
    return p;
  }

  return {
    /** Линзы задачи с флагом lenses_pending; уже идут — тот же промис. */
    run,
    /** Идут ли сейчас линзы по задаче в этом процессе. */
    isRunning(pid: number, id: string): boolean {
      return running.has(key(pid, id));
    },
    /**
     * Сиротские задачи с флагом (сервис перезапущен или исполнитель остановлен посреди линз): запустить линзы заново.
     * skip — задачи, которые сейчас ведёт живой исполнитель; after — вызывается по каждой завершённой.
     */
    resume(o: LensRunOptions & { projectId?: number; skip?: (pid: number, id: string) => boolean; after?: (pid: number, id: string) => void }): string[] {
      const started: string[] = [];
      for (const t of listLensesPending(db)) {
        if (o.projectId !== undefined && t.project_id !== o.projectId) continue;
        if (running.has(key(t.project_id, t.id)) || o.skip?.(t.project_id, t.id)) continue;
        started.push(t.id);
        void run(t.project_id, t.id, o).then(
          (r) => {
            if (!r.stopped) o.after?.(t.project_id, t.id);
          },
          (e) => log(`${t.id}: линзы упали: ${e instanceof Error ? e.message : String(e)}`),
        );
      }
      return started;
    },
  };
}

export type LensRunner = ReturnType<typeof createLensRunner>;
