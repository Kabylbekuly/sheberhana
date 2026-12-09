import { isHumanTask, isTrusted } from "@sheberhana/shared";
import type { LensKey, Task, TaskEvent, TaskPanelBlockers, TaskPanelChecks } from "@sheberhana/shared";
import { TRUSTED_NOTE } from "./board-done.ts";
import { isLanded, isMerged } from "./rules.ts";
import { UNVERIFIED, VERIFY_TAKE } from "./verify-agent.ts";

// Правая панель задачи: что мешает кнопкам решения и сводка проверок — из задачи, журнала и фактов о git.
// Чистые функции: маршрут (api/task-panel.ts) собирает факты, здесь — только решение.

export interface PanelFacts {
  github: boolean;
  mergeMode: "local" | "pr";
  mainBranch: string;
  branch: boolean;
  live: boolean;
  conflict: boolean | null;
}

/** Почему задача в этом статусе ещё не принимается (null — статус done). */
function notReady(task: Task): string | null {
  switch (task.status) {
    case "done":
      return null;
    case "work":
      return "агент ещё работает";
    case "review":
      return "задача на проверке";
    case "hold":
      return "задача на паузе";
    case "old":
      return "задача в архиве";
    default:
      return "задача ещё не сделана";
  }
}

/** Что мешает «Влить», «Создать PR», «Вернуть агенту», «Отложить»; null — можно нажимать. */
export function panelBlockers(task: Task, f: PanelFacts): TaskPanelBlockers {
  const human = isHumanTask(task) ? "задача для человека: её не вливают" : null;
  const merged = isMerged(task) ? "задача уже влита" : isLanded(task) ? `уже в ветке task/${task.parent_id}` : null;
  const status = notReady(task);
  const lenses = task.lenses_pending ? "линзы ещё смотрят изменения" : null;
  const live = f.live ? "идёт живая сессия агента" : null;
  const branch = f.branch ? null : `ветки task/${task.id} нет`;
  const conflict = f.conflict ? `ветка конфликтует с ${f.mainBranch}` : null;

  const merge = human ?? merged ?? status ?? lenses ?? live ?? branch ?? conflict;
  const prOpen = task.pr_number ? `PR #${task.pr_number} уже открыт` : null;
  const pr = human ?? merged ?? (f.github ? null : "у проекта нет GitHub (remote origin)") ?? prOpen ?? status ?? lenses ?? live ?? branch;
  const ret =
    human ??
    (isMerged(task) ? "влитую задачу вернуть нельзя" : null) ??
    (task.status === "work" ? "агент ещё работает — напишите ему в «Терминале»" : null) ??
    (task.status === "done" ? null : "вернуть можно только закрытую задачу");
  const hold =
    task.status === "hold"
      ? "задача уже на паузе"
      : task.status === "old"
        ? "задача в архиве"
        : (merged ?? null);
  return { merge, pr, return: ret, hold };
}

/** Сводка проверок задачи по журналу: check при закрытии, линзы, проверка другим агентом. */
export function panelChecks(
  task: Task,
  events: Pick<TaskEvent, "kind" | "text" | "who" | "time">[],
  rounds: { lenses: LensKey[]; findings: unknown[]; head: string; created: string }[],
): TaskPanelChecks {
  let lastDone: (typeof events)[number] | undefined;
  let lastFailed: (typeof events)[number] | undefined;
  for (const e of events) {
    if ((e.kind === "done" || e.kind === "to_review") && e.text.startsWith("готово")) lastDone = e;
    else if (e.kind === "check_failed") lastFailed = e;
  }
  let done_check: TaskPanelChecks["done_check"] = { state: "none" };
  if (lastFailed && (!lastDone || lastFailed.time > lastDone.time)) {
    done_check = { state: "failed", text: lastFailed.text, at: lastFailed.time };
  } else if (lastDone) {
    const t = lastDone.text;
    const state = t.startsWith(TRUSTED_NOTE) || t.includes("на доверии")
      ? "trusted"
      : t.includes("проверка check прошла")
        ? "passed"
        : t.includes("FORCE")
          ? "forced"
          : "none";
    done_check = { state, text: t, at: lastDone.time };
  }

  let verify: TaskPanelChecks["verify"] = task.verify_agent ? { state: "pending" } : { state: "off" };
  let started = false;
  for (const e of events) {
    if (e.kind === "to_review" && e.text.startsWith(VERIFY_TAKE)) {
      started = true;
      verify = { state: "pending", who: e.who, at: e.time };
    } else if (started && e.kind === "approve") {
      verify = { state: "approved", who: e.who, text: e.text, at: e.time };
    } else if (started && e.kind === "reject") {
      verify = { state: "rejected", who: e.who, text: e.text, at: e.time };
    } else if (e.kind === "note" && e.text.startsWith(UNVERIFIED)) {
      verify = { state: "unverified", text: e.text, at: e.time };
    }
  }

  return {
    trusted: isTrusted(task),
    done_check,
    lenses: {
      pending: task.lenses_pending === true,
      rounds: rounds.map((r) => ({ lenses: r.lenses, findings: r.findings.length, head: r.head, created: r.created })),
    },
    verify,
  };
}

/** Состояние проверки CI из gh (`statusCheckRollup`): success, failure, pending или neutral. */
export function ciState(c: { state?: string; status?: string; conclusion?: string }): "success" | "failure" | "pending" | "neutral" {
  const s = (c.conclusion || c.state || "").toUpperCase();
  if (s === "SUCCESS") return "success";
  if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(s)) return "failure";
  if (["NEUTRAL", "SKIPPED"].includes(s)) return "neutral";
  return "pending";
}
