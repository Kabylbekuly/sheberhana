import type { DatabaseSync } from "node:sqlite";
import type { MergeResult, Project, Task } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import type { Board } from "../core/board.ts";
import { lensesFor } from "../core/lenses.ts";
import { LANDED_MARK, chainComplexity, chainStrictSecurity, epicComplete, epicKids, isEpicParent, isLanded } from "../core/rules.ts";
import { getCheckSlots } from "../db/settings.ts";
import { listTasks, updateTask } from "../db/tasks.ts";
import { mergeTaskBranch } from "../git/merge.ts";
import { dropTaskWorktree, ensureBranch, worktreeBase } from "../git/worktree.ts";
import { ensureRepairTask } from "../core/board-merge.ts";
import { git, sh } from "../git/exec.ts";
import fs from "node:fs";
import path from "node:path";
import { runCheck } from "./check.ts";

// Большая задача в режиме цепочки (chain_mode): родитель и подзадачи — одна единица работы.
// - подзадача стартует от ветки task/<родитель> (chain.ts → chainStartBranch; первая создаёт её от основной);
// - закрытая подзадача проходит только check_fast и вливается в ветку родителя (landInParent), не в основную;
//   в merged у неё метка LANDED_MARK — правила взятия (core/rules.ts) считают её «под» сёстрами, но не влитой;
// - все подзадачи в ветке родителя — родитель сам уходит в проверку (startEpicCheck): линзы на дифф
//   main...task/<родитель> (их замечания раздаются подзадачам — core/lenses.ts), полная check и одно слияние
//   в основную (merge-queue → finishEpic). Слияние не прошло — подзадача возвращается (bounceEpic).

export function parentBranch(parentId: string): string {
  return `task/${parentId}`;
}

/** Последняя по времени подзадача (при равенстве — по ID): ей уходит то, что не разложилось по scope. */
export function lastKid(kids: Task[]): Task | undefined {
  return [...kids].sort((a, b) => (a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).at(-1);
}

/** Хвост вывода проверки для журнала. */
function tail(output: string, lines = 15): string {
  return output.split("\n").filter((l) => l.trim() !== "").slice(-lines).join("\n");
}

/**
 * Быстрая проверка на чистой ветке эпика (временная копия без ветки подзадачи). null — проверять нечем (fast пуст)
 * или копию не удалось подготовить: тогда подзадачу возвращаем как раньше.
 */
async function checkCleanBranch(db: DatabaseSync, project: Project, into: string, fast: string): Promise<{ ok: boolean; output: string } | null> {
  if (fast === "") return null;
  const dir = path.join(worktreeBase(project.path), ".clean");
  try {
    if (fs.existsSync(dir)) await git(project.path, ["worktree", "remove", "--force", dir]);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const r = await git(project.path, ["worktree", "add", "--detach", dir, `refs/heads/${into}`]);
    if (r.code !== 0 || !fs.existsSync(dir)) return null;
    if (project.setup && project.setup.trim() !== "") await sh(dir, project.setup);
    const c = await runCheck(dir, fast, { kind: "fast", lines: 40, limit: () => getCheckSlots(db, "fast") });
    return { ok: c.ok, output: c.output };
  } catch {
    return null;
  } finally {
    await git(project.path, ["worktree", "remove", "--force", dir]).catch(() => undefined);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    await git(project.path, ["worktree", "prune"]).catch(() => undefined);
  }
}

/**
 * Влить закрытую подзадачу в ветку родителя. На сведённом дереве — только быстрая проверка (check_fast проекта,
 * {main} — ветка родителя; не задана — без проверки: полная пройдёт у родителя). Конфликт или сбой проверки —
 * возврат подзадаче, как при влитии в основную ветку.
 */
export async function landInParent(o: { db: DatabaseSync; board: Board; project: Project; task: Task; parent: Task }): Promise<MergeResult> {
  const { db, board, project, task, parent } = o;
  const pid = project.id;
  const id = task.id;
  const into = parentBranch(parent.id);
  if (!(await ensureBranch(project.path, into, project.main_branch))) {
    return { id, result: "skipped", message: `ветку большой задачи ${into} не удалось создать от ${project.main_branch}` };
  }
  // копия линз родителя стоит на его ветке: после сдвига ссылки её файлы устарели бы — убираем, ветка остаётся
  await dropTaskWorktree(project.path, parent.id);
  const fast = (project.check_fast ?? "").trim().replaceAll("{main}", into);
  try {
    const out = await mergeTaskBranch({
      repo: project.path,
      id,
      title: task.title,
      setup: project.setup,
      mainBranch: into,
      verify: async (dir) => {
        if (fast === "") return { ok: true, output: "" };
        const r = await runCheck(dir, fast, { kind: "fast", lines: 40, limit: () => getCheckSlots(db, "fast") });
        return { ok: r.ok, output: r.output, ...(r.failed ? { failed: r.failed } : {}) };
      },
    });
    switch (out.kind) {
      case "merged":
      case "already":
      case "no_branch": {
        const sha = out.kind === "no_branch" ? "-" : out.sha;
        updateTask(db, pid, id, { merged: LANDED_MARK + sha });
        const how = out.kind === "no_branch" ? "ветки нет — считается влитой" : `коммит ${sha}`;
        board.note(pid, id, "sheber", `влита в ветку большой задачи ${into} (${how}) — в ${project.main_branch} уйдёт вместе с ${parent.id} одним слиянием`);
        return { id, result: "merged", sha, message: `влита в ${into}` };
      }
      case "conflict": {
        const reason = `конфликт с веткой большой задачи ${into} (${out.detail})`;
        board.bounce(pid, id, reason, into);
        return { id, result: "bounced", message: reason };
      }
      case "check_failed": {
        const reason = `после слияния с веткой большой задачи ${into} быстрая проверка не проходит`;
        const detail0 = [out.failed?.length ? `упали: ${out.failed.join("; ")}` : "", tail(out.output)].filter((s) => s !== "").join("\n");
        // красная и чистая ветка эпика — подзадача не виновата: одна задача-починка на эпик, возврата нет
        const clean = await checkCleanBranch(db, project, into, fast);
        if (clean && !clean.ok) {
          const { task: repair, created } = ensureRepairTask(db, board, pid, parent, into, tail(clean.output, 40));
          const text = `быстрая проверка падает и на чистой ветке ${into} — не из-за этой подзадачи; ${created ? "заведена" : "уже есть"} задача-починка ${repair.id}, подзадача остаётся в done и вольётся после неё`;
          board.note(pid, id, "sheber", detail0 ? `${text}\n${detail0}` : text);
          if (created) board.note(pid, parent.id, "sheber", `проверка в ветке ${into} красная и без подзадач: заведена ${repair.id}`);
          return { id, result: "skipped", message: text };
        }
        board.bounce(pid, id, reason, into);
        const detail = detail0;
        if (detail) board.note(pid, id, "sheber", `быстрая проверка в ветке ${into} не прошла — ${detail}`);
        return { id, result: "bounced", message: out.output ? `${reason}\n${out.output}` : reason };
      }
      case "ff_failed": {
        const text = `проверена, но ветку ${into} продвинуть не удалось: ${out.detail}; ветка task/${id} цела — повторите слияние`;
        board.note(pid, id, "sheber", text);
        return { id, result: "skipped", message: text };
      }
    }
  } catch (e) {
    return { id, result: "skipped", message: e instanceof Error ? e.message : String(e) };
  }
}

/** Что дальше с большой задачей: wait — не все подзадачи в её ветке; lenses — идут линзы; merge — можно вливать. */
export type EpicStep = "wait" | "lenses" | "merge";

/**
 * Все подзадачи в ветке родителя — родитель сам уходит в проверку: done, линзы (если доходят по сложности
 * подзадач) на общий дифф, потом полная проверка и слияние. Родитель на паузе владельца — ждёт его.
 * Все подзадачи уже в основной ветке (влиты до режима) — родитель закрывается сам, как у роя.
 */
export function startEpicCheck(o: { db: DatabaseSync; board: Board; project: Project; parentId: string }): EpicStep {
  const { db, board, project, parentId } = o;
  const pid = project.id;
  const all = listTasks(db, pid);
  const parent = all.find((t) => t.id === parentId);
  if (!parent || !isEpicParent(parent, all) || !epicComplete(parent, all)) return "wait";
  if (parent.status === "done") return parent.lenses_pending ? "lenses" : "merge";
  if (parent.status !== "new") return "wait";
  if (!epicKids(parent, all).some(isLanded)) {
    try {
      board.closeParent(pid, parentId, "закрыта сама: все подзадачи уже влиты в основную ветку");
    } catch (e) {
      if (!(e instanceof BoardError)) throw e;
    }
    return "wait";
  }
  const lenses = lensesFor(project, { complexity: chainComplexity(parent, all), strict_security: chainStrictSecurity(parent, all) });
  updateTask(db, pid, parentId, { status: "done", owner: "", reviewer: "", lenses_pending: lenses.length > 0 });
  const what = lenses.length > 0 ? `линзы ${lenses.join(", ")} на общий дифф ${project.main_branch}...${parentBranch(parentId)}, затем ` : "";
  board.note(pid, parentId, "sheber", `все подзадачи в ветке ${parentBranch(parentId)} — проверка большой задачи: ${what}полная проверка и одно слияние в ${project.main_branch}`);
  return lenses.length > 0 ? "lenses" : "merge";
}

/** Родитель влит: подзадачи из его ветки помечаются влитыми тем же коммитом. Возвращает помеченные. */
export function finishEpic(o: { db: DatabaseSync; board: Board; project: Project; parent: Task; sha: string }): Task[] {
  const { db, board, project, parent, sha } = o;
  const out: Task[] = [];
  for (const kid of epicKids(parent, listTasks(db, project.id)).filter(isLanded)) {
    out.push(board.markMerged(project.id, kid.id, sha, project.main_branch));
    board.note(project.id, kid.id, "sheber", `влита в составе большой задачи ${parent.id}`);
  }
  return out;
}

/**
 * Слияние родителя не прошло (конфликт с основной, полная проверка): своей работы у родителя нет — исправлять
 * будет последняя подзадача; её снимают с ветки родителя и возвращают в new. Возвращает её ID или null.
 */
export function bounceEpic(o: { db: DatabaseSync; board: Board; project: Project; parent: Task; reason: string }): string | null {
  const { db, board, project, parent, reason } = o;
  const kid = lastKid(epicKids(parent, listTasks(db, project.id)).filter(isLanded));
  if (!kid) return null;
  updateTask(db, project.id, kid.id, { merged: "" });
  board.bounce(project.id, kid.id, `слияние большой задачи ${parent.id} в ${project.main_branch} не прошло: ${reason.split("\n")[0]}`, project.main_branch);
  return kid.id;
}
