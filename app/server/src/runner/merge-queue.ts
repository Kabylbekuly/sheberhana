import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDocArea, type MergeResult, type Project, type Task } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { LENSES_PENDING } from "../core/review.ts";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { getPage } from "../db/kb.ts";
import { getProject } from "../db/projects.ts";
import { applyTaskKbOut, branchChangedFiles, kbOutDir, upkeepNote } from "../kb/upkeep.ts";
import { getCheckSlots, setSetting } from "../db/settings.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { nowMinute } from "../core/time.ts";
import { git, sh } from "../git/exec.ts";
import { mergeTaskBranch } from "../git/merge.ts";
import { removeTaskWorktree, worktreeBase } from "../git/worktree.ts";
import { epicComplete, epicKids, epicParentOf, isEpicParent, isLanded, isMerged, unmergedAncestors } from "../core/rules.ts";
import { branchInMain, chainMergePlan, type ChainStack } from "./chain.ts";
import { bounceEpic, finishEpic, landInParent, parentBranch, startEpicCheck, syncEpicBranches } from "./epic.ts";
import { runCheck, type CheckResult } from "./check.ts";
import type { ConflictResolver } from "./rebase.ts";
import { keepAwake as sharedKeepAwake } from "./keep-awake.ts";
import type { KeepAwake } from "./keep-awake.ts";
import { createPrProcessor } from "./pr-loop.ts";
import { splitGrownFiles } from "./line-growth.ts";
import {
  SINCE_KEEP,
  failureSignature,
  fixTaskBody,
  flakyNote,
  folderNote,
  fullCheckPartCommand,
  getFullCheckEvery,
  getFullCheckParts,
  getFullCheckPauseMs,
  runFullCheckParts,
  hitsText,
  isTreeChecked,
  mainOverlap,
  mergeCheckNote,
  readJson,
  recheckNote,
  rememberCheckedTree,
  skipNote,
  treeOf,
  type FullCheckState,
} from "./merge-checked.ts";
import type { Github } from "../git/github.ts";

// Очередь слияния — аналог cmd_merge в kit/sheber: закрытые задачи вливаются строго по одной на проект.
// Вместо .mergelock — цепочка промисов: следующий вызов для проекта ждёт конца предыдущего.

export {
  flakyNote,
  folderNote,
  mergeCheckNote,
  DEFAULT_FULL_CHECK_EVERY,
  DEFAULT_FULL_CHECK_PARTS,
  FULL_CHECK_COMMAND,
  getFullCheckEvery,
  getFullCheckParts,
  getFullCheckPauseMs,
  treeOf,
  rememberCheckedTree,
  isTreeChecked,
  failureSignature,
} from "./merge-checked.ts";

export function createMergeQueue(deps: {
  db: DatabaseSync;
  board: Board;
  keepAwake?: KeepAwake;
  bus?: EventBus;
  /** Авторазрешение конфликтов: нет — конфликт сразу возвращает задачу, как раньше. */
  resolver?: ConflictResolver;
  github?: Github;
  /** Полный прогон на основной ветке проекта (в тестах — подмена); по умолчанию — отдельная рабочая копия, по частям. */
  fullCheck?: (project: Project) => Promise<CheckResult>;
  /** Проверка слитого дерева (в тестах — подмена); по умолчанию runCheck. */
  check?: typeof runCheck;
}) {
  const { db, board } = deps;
  const check = deps.check ?? runCheck;
  const awake = deps.keepAwake ?? sharedKeepAwake;
  const tails = new Map<number, Promise<unknown>>();
  let resolver: ConflictResolver | undefined = deps.resolver;
  const processPr = createPrProcessor({
    db, board,
    ...(deps.github ? { github: deps.github } : {}),
    afterMerged: async (project, task, changed) => {
      await upkeepKb(project.id, project.path, task, changed);
      countMerge(project, task);
    },
  });

  // Полные прогоны идут в фоне, не в очереди слияния: слияния они не блокируют; на проект — не больше одного.
  const background = new Set<Promise<void>>();
  const fullRunning = new Set<number>();
  const stateKey = (projectId: number) => `full_check:${projectId}`;
  const readState = (projectId: number): FullCheckState => readJson<FullCheckState>(db, stateKey(projectId), { count: 0, since: [] });
  const writeState = (projectId: number, s: FullCheckState) => setSetting(db, stateKey(projectId), JSON.stringify(s));

  async function defaultFullCheck(project: Project): Promise<CheckResult> {
    const dir = path.join(worktreeBase(project.path), ".fullcheck");
    const ref = `refs/heads/${project.main_branch}`;
    if (fs.existsSync(dir)) {
      await git(dir, ["reset", "--hard", "-q"]);
      const c = await git(dir, ["checkout", "-q", "--detach", ref]);
      if (c.code !== 0) return { ok: false, skipped: false, output: "не удалось обновить копию для полного прогона" };
    } else {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const a = await git(project.path, ["worktree", "add", "--detach", dir, ref]);
      if (a.code !== 0) return { ok: false, skipped: false, output: "не удалось создать копию для полного прогона" };
      if (project.setup.trim() !== "") await sh(dir, project.setup);
    }
    // по частям с паузами (merge-checked.ts); каждая часть ждёт слот полной проверки наравне с остальными.
    // Копия стоит на одном коммите все части. Без app/scripts/test-part.ts (чужой проект, старый main) — целиком.
    const parts = fs.existsSync(path.join(dir, "app", "scripts", "test-part.ts")) ? getFullCheckParts(db) : 1;
    return runFullCheckParts({
      parts,
      pauseMs: getFullCheckPauseMs(db),
      runPart: (k) => runCheck(dir, fullCheckPartCommand(k, parts), { kind: "full", lines: 60, limit: () => getCheckSlots(db, "full") }),
    });
  }

  // Слияние состоялось: счётчик проекта; на каждом N-м — полный прогон в фоне (0 — выключен).
  // С merge_check фоновый прогон не нужен: тесты и так идут на каждом слиянии.
  function countMerge(project: Project, task: Task): void {
    const s = readState(project.id);
    s.count += 1;
    s.since = [...s.since.filter((id) => id !== task.id), task.id].slice(-SINCE_KEEP);
    writeState(project.id, s);
    if ((project.merge_check ?? "").trim() !== "") return;
    const every = getFullCheckEvery(db);
    if (every === 0) return;
    if (s.count % every === 0) startFullCheck(project);
  }

  function startFullCheck(project: Project): void {
    if (fullRunning.has(project.id)) return;
    fullRunning.add(project.id);
    const job = (async () => {
      const snapshot = [...readState(project.id).since];
      try {
        const r = await (deps.fullCheck ?? defaultFullCheck)(project);
        onFullCheckDone(project, snapshot, r);
      } catch (e) {
        console.error(`полный прогон проекта ${project.id}: ${errText(e)}`);
      } finally {
        fullRunning.delete(project.id);
      }
    })();
    background.add(job);
    void job.finally(() => background.delete(job));
  }

  function onFullCheckDone(project: Project, snapshot: string[], r: CheckResult): void {
    const s = readState(project.id);
    if (r.ok) {
      // зелёный: прошлый список закрыт; слияния, пришедшие во время прогона, остаются в списке
      s.since = s.since.filter((id) => !snapshot.includes(id));
      delete s.failure;
      writeState(project.id, s);
      return;
    }
    const failed = r.failed ?? [];
    const sig = failureSignature(failed, r.output);
    const open = s.failure && s.failure.sig === sig ? getTask(db, project.id, s.failure.task) : undefined;
    const text = `полный прогон на ${project.main_branch} упал снова: ${failed.length ? failed.join("; ") : "имена тестов не выделены"}\nслияния с прошлого зелёного прогона: ${snapshot.join(", ") || "—"}`;
    if (open && open.status !== "old") {
      board.note(project.id, open.id, "sheber", text);
      return;
    }
    const sprints = listTasks(db, project.id).map((t) => t.sprint);
    const base = `SPR-${sprints.length ? Math.max(...sprints) : 1}-SERVER-FULL_CHECK_FIX_${nowMinute().replace(/[-: ]/g, "")}`;
    let id = base;
    for (let n = 2; getTask(db, project.id, id); n++) id = `${base}_${n}`;
    board.create(project.id, {
      id,
      title: "Починить: полный прогон упал",
      priority: "P1",
      body: fixTaskBody(failed, r.output, snapshot),
    });
    // пауза с вопросом — пункт в «Ждёт меня»: владелец решает, чинить сейчас или нет
    board.ask(project.id, id, { question: `Полный прогон на ${project.main_branch} упал (${failed.length || "?"} тест.) — чинить сейчас?`, options: ["Чинить", "Отложить"] });
    s.failure = { sig, task: id };
    writeState(project.id, s);
  }

  function enqueue<T>(projectId: number, job: () => Promise<T>): Promise<T> {
    const prev = tails.get(projectId) ?? Promise.resolve();
    // слияние (с проверкой) — работа: компьютер не засыпает, пока оно идёт
    const guarded = () => awake.during(job);
    const run = prev.then(guarded, guarded);
    const tail = run.catch(() => undefined);
    tails.set(projectId, tail);
    void tail.then(() => {
      if (tails.get(projectId) === tail) tails.delete(projectId);
    });
    return run;
  }

  function errText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  // База знаний после влития: правки из kb-out задачи и пометка «устарела»; сбой влитию не мешает.
  async function upkeepKb(projectId: number, repo: string, task: Task, changed: string[]): Promise<void> {
    try {
      const r = await applyTaskKbOut(db, {
        projectId,
        taskId: task.id,
        dir: kbOutDir(repo, task.id),
        changed,
        author: task.owner ?? "",
      });
      const text = upkeepNote(r, (pageId) => getPage(db, pageId)?.title ?? `страница ${pageId}`);
      if (text) board.note(projectId, task.id, "sheber", text);
      if (r.applied.length + r.proposed.length + r.stale.length > 0) {
        deps.bus?.emit({ type: "kb.changed", project_id: projectId, page_id: null });
      }
    } catch (e) {
      board.note(projectId, task.id, "sheber", `база знаний после влития не обновлена: ${errText(e)}`);
    }
  }

  // После слияния в main (под замком очереди): подтянуть main в ветки открытых эпиков; сбой слияние не ломает.
  async function syncEpics(project: Project): Promise<void> {
    try {
      await syncEpicBranches({ db, board, project });
    } catch (e) {
      console.error(`sheberhana: синхронизация веток эпиков проекта ${project.id}: ${errText(e)}`);
    }
  }

  // Одна задача. Исключение git не пробрасывается — это результат skipped.
  async function mergeTask(projectId: number, task: Task, automatic = false, signal?: AbortSignal): Promise<MergeResult> {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    if (project.merge_mode === "pr") return processPr(project, task, !automatic, signal);
    const id = task.id;
    const branch = project.main_branch;
    try {
      // что поменяла задача — до слияния: после него ветка удалена (для пометки «устарела» у страниц базы)
      const changed = await branchChangedFiles(project.path, branch, `task/${id}`);
      // merge_check проекта: тесты на слитом дереве каждой задачи; дерево, прошедшее только проверку закрытия, не в счёт
      const mergeCmd = (project.merge_check ?? "").trim();
      // проверка прошла после отдельного повтора упавших файлов (CheckResult.flaky): какие файлы (заметка после влития)
      let flaky: string[] | undefined;
      const attempt = () =>
        mergeTaskBranch({
          repo: project.path,
          id,
          title: task.title,
          setup: project.setup,
          mainBranch: branch,
          ...(project.push_after_merge ? { remote: "origin" } : {}),
          verify: async (dir) => {
            flaky = undefined;
            // задача без галочки «Тесты» (на доверии): очередь слияния тестов не гоняет
            if (task.strict_tests !== true || isDocArea(task.area)) return { ok: true, output: "" };
            // то же дерево уже проверено (при done или прошлым слиянием; с merge_check — только им) — тесты не запускаем
            const tree = await treeOf(dir);
            const tag = mergeCmd || undefined;
            if (isTreeChecked(db, projectId, tree, tag)) return { ok: true, output: "" };
            // main ушёл вперёд: без merge_check проверка при done на ветке задачи в счёт, если правки main её не задели
            let why = "merge_check проекта";
            if (!mergeCmd) {
              const o = await mainOverlap(dir, project.conflict_zones);
              if (!o) why = "правки main и задачи сравнить не удалось";
              else if (!isTreeChecked(db, projectId, o.taskTree)) why = "проверка при done на ветке задачи не записана";
              else if (o.hits.length > 0) why = hitsText(o.hits);
              else {
                board.note(projectId, id, "sheber", skipNote(o.mainFiles));
                return { ok: true, output: "" };
              }
            }
            const started = Date.now();
            // повтор — только внутри runCheck: упавшие файлы отдельно, затем проверка целиком один раз; typecheck не
            // повторяется. Своего повтора здесь нет, иначе отказ гонялся бы целиком ещё раз поверх уже сделанного.
            const r = await check(dir, mergeCmd || task.check, { lines: 40, limit: () => getCheckSlots(db, "full") });
            if (r.ok && r.flaky?.length) flaky = r.flaky;
            if (!r.skipped) board.note(projectId, id, "sheber", recheckNote(why, r.ok, Date.now() - started));
            if (r.ok) rememberCheckedTree(db, projectId, tree, tag);
            return { ok: r.ok, output: r.output, ...(r.failed ? { failed: r.failed } : {}) };
          },
        });
      let out = await attempt();
      // конфликт: короткий запуск агента в рабочей копии задачи; решил — сразу сливаем снова (задача первой в очереди)
      let unresolved = "";
      if (out.kind === "conflict" && resolver) {
        let r: Awaited<ReturnType<ConflictResolver>>;
        try {
          r = await resolver({ projectId, project, task });
        } catch (e) {
          r = { ok: false, reason: errText(e) };
        }
        if (r.ok) {
          board.note(projectId, id, "sheber", r.note);
          out = await attempt();
        } else {
          unresolved = r.reason;
        }
      }
      switch (out.kind) {
        case "merged":
        case "already":
          // папка проекта на другой ветке: её не трогали, влито в основную — пишем это в журнал задачи
          if (out.kind === "merged" && out.target && out.target.folder_branch !== out.target.branch) {
            board.note(projectId, id, "sheber", folderNote(out.target.folder_branch, out.target.branch));
          }
          if (flaky) board.note(projectId, id, "sheber", flakyNote(flaky));
          board.markMerged(projectId, id, out.sha, branch);
          await upkeepKb(projectId, project.path, task, changed);
          countMerge(project, task);
          if (out.kind === "merged") await syncEpics(project);
          await splitGrownFiles(db, board, project, task, changed);
          if (out.sync) {
            const s = out.sync;
            if (s.pulled) board.note(projectId, id, "sheber", `перед слиянием подтянуты новые коммиты из origin/${branch}`);
            board.note(projectId, id, "sheber", s.problem ? `не отправлено в origin: ${s.problem}` : `отправлено в origin/${branch}`);
          }
          return { id, result: "merged", sha: out.sha, message: out.kind === "merged" ? `влита в ${branch}` : `уже была в ${branch}` };
        case "no_branch":
          board.markMerged(projectId, id, "-", branch);
          return { id, result: "merged", sha: "-", message: "ветки нет — считается влитой" };
        case "conflict": {
          const reason = `конфликт с основной веткой (${out.detail})`;
          if (unresolved) board.note(projectId, id, "sheber", `конфликт агентом не решён: ${unresolved}`);
          board.bounce(projectId, id, reason, branch);
          return { id, result: "bounced", message: reason };
        }
        case "check_failed": {
          const reason = "после слияния с основной веткой проверка не проходит";
          board.bounce(projectId, id, reason, branch);
          // что именно упало — отдельной заметкой: текст события bounced разбирают сводки дня и «Ждёт меня»
          const detail = mergeCheckNote(out.output, out.failed, mergeCmd !== "");
          if (detail) board.note(projectId, id, "sheber", detail);
          return { id, result: "bounced", message: out.output ? `${reason}\n${out.output}` : reason };
        }
        case "ff_failed": {
          const text = `проверена, но основную ветку продвинуть не удалось: ${out.detail}; ветка task/${id} цела — повторите слияние`;
          board.note(projectId, id, "sheber", text);
          return { id, result: "skipped", message: text };
        }
      }
    } catch (e) {
      return { id, result: "skipped", message: errText(e) };
    }
  }

  // Режим цепочки: звено ждёт конца цепочки; конец — вливается вершина стопки, звенья с веткой внутри основной помечаются влитыми, остальные (исправленные после паузы) — обычным слиянием.
  async function mergeChained(projectId: number, task: Task, automatic = false, signal?: AbortSignal): Promise<MergeResult> {
    const all = listTasks(db, projectId);
    // большая задача: подзадача вливается в ветку родителя, родитель — в основную (runner/epic.ts)
    const parent = epicParentOf(task, all);
    if (parent) return landKid(projectId, task, parent, automatic, signal);
    if (isEpicParent(task, all)) return mergeEpic(projectId, task, automatic, signal);
    const plan = chainMergePlan(task, all);
    if (plan === null) return mergeTask(projectId, task, automatic, signal);
    if ("wait" in plan) return { id: task.id, result: "skipped", message: plan.wait };
    let last: MergeResult | undefined;
    for (const s of plan.stacks) {
      last = await mergeStack(projectId, s, automatic, signal);
      if (s.tip.id === task.id) return last;
      if (last.result !== "merged") {
        return { id: task.id, result: "skipped", message: `звено цепочки: вершина ${s.tip.id} не влита — ${last.message}` };
      }
    }
    const fresh = getTask(db, projectId, task.id);
    if (fresh?.merged) {
      return { id: task.id, result: "merged", sha: fresh.merged, message: `влита в составе цепочки (${plan.stacks.map((s) => s.tip.id).join(", ")})` };
    }
    return fresh?.status === "done" ? mergeTask(projectId, fresh, automatic, signal) : { id: task.id, result: "skipped", message: last?.message ?? "" };
  }

  async function mergeStack(projectId: number, stack: ChainStack, automatic: boolean, signal?: AbortSignal): Promise<MergeResult> {
    const project = getProject(db, projectId)!;
    const main = project.main_branch;
    // что поменяло каждое звено — до слияния (для пометки «устарела» у страниц базы)
    const changed = new Map<string, string[]>();
    for (const t of stack.below) changed.set(t.id, await branchChangedFiles(project.path, main, `task/${t.id}`).catch(() => []));
    const tip = getTask(db, projectId, stack.tip.id) ?? stack.tip;
    const r = await mergeTask(projectId, tip, automatic, signal);
    if (r.result !== "merged") return r;
    for (const link of stack.below) {
      const cur = getTask(db, projectId, link.id);
      if (!cur || cur.status !== "done" || isMerged(cur)) continue;
      if (await branchInMain(project.path, cur.id, main)) {
        board.markMerged(projectId, cur.id, r.sha ?? "-", main);
        board.note(projectId, cur.id, "sheber", `влита в составе цепочки вместе с ${tip.id}`);
        await removeTaskWorktree(project.path, cur.id, main).catch(() => undefined);
        await upkeepKb(projectId, project.path, cur, changed.get(cur.id) ?? []);
        countMerge(project, cur);
      } else {
        // звено исправлено после того, как над ним начали работу: его новые коммиты — обычным слиянием
        const m = await mergeTask(projectId, cur, automatic, signal);
        board.note(projectId, cur.id, "sheber", `после вершины цепочки ${tip.id} — отдельное слияние: ${m.result}`);
      }
    }
    return r;
  }

  // Подзадача большой задачи — в ветку родителя; последняя запускает проверку родителя, без линз — сразу слияние.
  async function landKid(projectId: number, task: Task, parent: Task, automatic: boolean, signal?: AbortSignal): Promise<MergeResult> {
    const project = getProject(db, projectId)!;
    // зависимость не в ветке родителя (сестра на паузе и т.п.) — рано: в ветку родителя уехали бы её недоделанные коммиты
    const what = unmergedAncestors(task, listTasks(db, projectId)).filter((a) => !(a.parent_id === parent.id && isLanded(a)));
    const list = what.map((a) => `${a.id} (${a.status})`).join(", ");
    if (list) return { id: task.id, result: "skipped", message: `${task.id} — ждёт звено ${list} — стартовала от его ветки` };
    const r = await landInParent({ db, board, project, task, parent });
    if (r.result !== "merged") return r;
    const step = startEpicCheck({ db, board, project, parentId: parent.id });
    if (step === "lenses") return { ...r, message: `${r.message}; все подзадачи ${parent.id} в её ветке — идут линзы большой задачи` };
    if (step === "wait") return r;
    const m = await mergeEpic(projectId, getTask(db, projectId, parent.id)!, automatic, signal);
    return { ...r, message: `${r.message}; большая задача ${parent.id}: ${m.message}` };
  }

  // Родитель большой задачи: ветка task/<родитель> вливается в основную одним слиянием с полной проверкой,
  // подзадачи из неё помечаются влитыми. Не прошло — исправлять возвращается последняя подзадача.
  async function mergeEpic(projectId: number, parent: Task, automatic: boolean, signal?: AbortSignal): Promise<MergeResult> {
    const project = getProject(db, projectId)!;
    const id = parent.id;
    const all = listTasks(db, projectId);
    if (!epicComplete(parent, all)) {
      const open = epicKids(parent, all).filter((k) => !isLanded(k) && !(k.status === "done" && isMerged(k)));
      return { id, result: "skipped", message: `${id} — большая задача: ждёт подзадачи ${open.map((k) => `${k.id} (${k.status})`).join(", ")}` };
    }
    let cur = parent;
    if (cur.status !== "done") {
      const step = startEpicCheck({ db, board, project, parentId: id });
      if (step !== "merge") return { id, result: "skipped", message: step === "lenses" ? LENSES_PENDING(id) : `${id} — большая задача в ${cur.status}` };
      cur = getTask(db, projectId, id)!;
    }
    if (cur.lenses_pending) return { id, result: "skipped", message: LENSES_PENDING(id) };
    const r = await mergeTask(projectId, cur, automatic, signal);
    if (r.result === "merged") {
      const kids = finishEpic({ db, board, project, parent: cur, sha: r.sha ?? "-" });
      for (const kid of kids) await upkeepKb(projectId, project.path, kid, []);
      return { ...r, message: `${r.message} одним слиянием вместе с подзадачами ${kids.map((k) => k.id).join(", ") || "—"}` };
    }
    if (r.result === "bounced") {
      const kid = bounceEpic({ db, board, project, parent: cur, reason: r.message });
      if (kid) board.note(projectId, id, "sheber", `исправлять возвращена подзадача ${kid}: ветка ${parentBranch(id)} цела`);
      return kid ? { ...r, message: `${r.message}
исправлять возвращена подзадача ${kid}` } : r;
    }
    return r;
  }

  function pending(projectId: number): Task[] {
    // задачи, по которым ещё идут линзы, ждут их итога
    return listTasks(db, projectId, { status: ["done"] })
      .filter((t) => !t.merged && !t.lenses_pending)
      .sort((a, b) => (a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  return {
    /** Дождаться фоновых полных прогонов (остановка сервиса, тесты). */
    async idle(): Promise<void> {
      while (background.size > 0) await Promise.all([...background]);
    },

    /** Включить авторазрешение конфликтов (пул подключает его со своими движками); undefined — выключить. */
    setResolver(fn: ConflictResolver | undefined): void {
      resolver = fn;
    },

    /**
     * Своя работа под замком очереди слияния проекта: ждёт идущие слияния, и слияния ждут её.
     * Нужна релизу — коммит CHANGELOG.md на основную ветку не должен пересечься со слиянием задачи.
     */
    exclusive<T>(projectId: number, job: () => Promise<T>): Promise<T> {
      return enqueue(projectId, job);
    },

    mergeAll(projectId: number, onlyId?: string): Promise<MergeResult[]> {
      return enqueue(projectId, async () => {
        if (!getProject(db, projectId)) throw new BoardError("not_found", `Проект ${projectId} не найден`);
        // список берётся уже внутри очереди: задачу, влитую предыдущим вызовом, второй раз не берём
        const out: MergeResult[] = [];
        for (const task of pending(projectId)) {
          if (onlyId !== undefined && task.id !== onlyId) continue;
          // звено могло влиться вместе с вершиной цепочки раньше в этом же проходе
          const fresh = getTask(db, projectId, task.id);
          if (!fresh || fresh.status !== "done" || fresh.merged) continue;
          out.push(await mergeChained(projectId, fresh));
        }
        return out;
      });
    },

    /** signal — отмена опроса PR (остановка сервиса); локальное слияние его не использует. */
    mergeOne(projectId: number, id: string, automatic = false, signal?: AbortSignal): Promise<MergeResult> {
      return enqueue(projectId, async () => {
        if (signal?.aborted) return { id, result: "skipped", message: "Опрос PR остановлен" };
        if (!getProject(db, projectId)) throw new BoardError("not_found", `Проект ${projectId} не найден`);
        const task = getTask(db, projectId, id);
        if (!task) throw new BoardError("not_found", `${id} не найдена`);
        if (task.status !== "done") return { id, result: "skipped", message: `${id} не в done/ — влить можно только закрытую задачу` };
        if (isLanded(task)) return { id, result: "skipped", message: `уже в ветке большой задачи task/${task.parent_id} — в основную уйдёт вместе с ней` };
        if (task.merged) return { id, result: "skipped", sha: task.merged, message: "уже влита" };
        if (task.lenses_pending) return { id, result: "skipped", message: LENSES_PENDING(id) };
        return mergeChained(projectId, task, automatic, signal);
      });
    },
  };
}

export type MergeQueue = ReturnType<typeof createMergeQueue>;
