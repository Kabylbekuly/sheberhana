import fs from "node:fs/promises";
import path from "node:path";
import { getTask, getTaskDetail, listEvents } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import { clip, confidentChoice, pct } from "../routing/jev.ts";
import type { JevClient } from "../routing/jev.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { runLogPath } from "./worker-execute.ts";
import type { Launch } from "./worker-execute.ts";

// Исполнитель вышел, не закрыв задачу: Jev по концу лога запуска решает, ждёт ли агент владельца или сломалось
// окружение. Тогда — пауза без повтора на другом движке и без счёта в неудачи модели (routing/escalate.ts).

/** Часть настроек исполнителя (WorkerOptions). */
export interface WorkerJev {
  /** Jev: разбор выхода без закрытия; нет — как раньше: повтор на другом движке, затем пауза. */
  jev?: JevClient | undefined;
}

/** Маркер в журнале: автоповтор после сбоя окружения уже был. */
export const ENV_RETRY_MARK = "автоповтор после сбоя окружения";
const ENV_WAIT_NOTE = "окружение ещё не восстановлено";

/** Сколько конца лога запуска видит Jev. */
const JEV_LOG_TAIL = 6000;
/** Ниже этой уверенности Jev не меняет поведение: повтор, как раньше. */
const JEV_EXIT_MIN_CONFIDENCE = 0.7;

const EXIT_CRITERIA: Record<string, string> = {
  needs_owner: "Агент остановился, потому что ждёт решения или ответа владельца: задал вопрос, просит выбрать вариант или подтвердить.",
  env_failure:
    "Работе мешает окружение, а не задача: не ставятся зависимости, нет доступа, сломан git, нет сети, не запускается сборка или тесты по причинам вне задачи.",
  forgot_to_close: "Работа по задаче выглядит сделанной, агент просто не закрыл задачу.",
  partial_progress: "Агент не доделал работу: остановился посреди задачи, не справился или ушёл не туда.",
};

/** Последняя реплика агента из лога запуска: строки `<время> text <текст>`. */
function lastAgentText(tail: string): string {
  const lines = tail.split("\n").filter((l) => / text /.test(l));
  const last = lines.at(-1);
  if (!last) return "";
  return last.slice(last.indexOf(" text ") + 6).replace(/\\n/g, " ").trim();
}

/**
 * Выход без закрытия глазами Jev. Агент ждёт владельца — пауза-вопрос с его последней репликой; сбой окружения — пауза
 * без фразы «не закрыв задачу» (её считает escalate.ts как неудачу модели). Иначе (не уверен, нет лога, нет ключа) — false.
 */
export async function pauseByJev(ctx: WorkerCtx, id: string, res: Launch): Promise<boolean> {
  const { db, board, pid, name, opts } = ctx;
  if (!opts.jev || !opts.logsDir) return false;
  let tail = "";
  try {
    const log = await fs.readFile(runLogPath(opts.logsDir, res.runId), "utf8");
    tail = log.slice(-JEV_LOG_TAIL);
  } catch {
    return false;
  }
  if (tail.trim() === "") return false;
  const task = getTaskDetail(db, pid, id);
  const answers = await opts.jev.ask(
    { task: { title: task?.title ?? id, body: clip(task?.body ?? "", 4000) }, exit_error: res.endError.slice(0, 500), run_log_tail: tail },
    {
      exit: {
        type: "choice",
        instructions: "ИИ-агент вышел, не закрыв задачу. По концу его лога определи почему.",
        criteria: EXIT_CRITERIA,
      },
    },
  );
  const c = confidentChoice(answers?.exit, JEV_EXIT_MIN_CONFIDENCE);
  const cur = getTask(db, pid, id);
  if (!c || cur?.status !== "work" || cur.owner !== name) return false;
  const how = `оценка Jev, уверенность ${pct(c.confidence)}`;
  if (c.choice === "needs_owner") {
    const said = lastAgentText(tail);
    board.note(pid, id, "sheber", `${name} вышел, не закрыв задачу: ждёт ответа владельца (${how})`);
    board.hold(pid, id, `агент ждёт решения владельца${said ? `: ${said.slice(0, 400)}` : ""}`, "agent");
    opts.log(`${id} → hold (ждёт владельца, ${how})`);
    return true;
  }
  if (c.choice === "env_failure") {
    const retried = listEvents(db, pid, id).some((e) => e.text.includes(ENV_RETRY_MARK));
    if (retried) {
      board.hold(pid, id, `сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (${how})`, "auto");
      opts.log(`${id} → hold (сбой окружения, ${how})`);
      return true;
    }
    board.note(pid, id, "sheber", `${ENV_RETRY_MARK}: ${name} вышел из-за окружения (${how})`);
    board.release(pid, id, `сбой окружения — один повтор после восстановления (${how})`);
    opts.log(`${id} → new (сбой окружения, один повтор, ${how})`);
    return true;
  }
  if (c.choice === "forgot_to_close") board.note(pid, id, "sheber", `${name} вышел, не закрыв задачу: работа выглядит сделанной (${how})`);
  return false;
}


/**
 * Проба перед стартом повторной задачи (в журнале есть маркер автоповтора): рабочая копия цела и зависимости на месте.
 * Только читает. Не прошла — задача возвращается в new с заметкой, исполнитель берёт следующую; true = не стартовать.
 */
export async function envStillBroken(ctx: WorkerCtx, id: string, wt: string): Promise<boolean> {
  const { db, board, pid, opts } = ctx;
  if (!listEvents(db, pid, id).some((e) => e.text.includes(ENV_RETRY_MARK))) return false;
  let ok = (await git(wt, ["rev-parse", "--is-inside-work-tree"])).code === 0;
  if (ok) {
    const hasApp = await fs.access(path.join(wt, "app", "package.json")).then(() => true, () => false);
    if (hasApp) ok = await fs.access(path.join(wt, "app", "node_modules")).then(() => true, () => false);
  }
  if (ok) return false;
  // заметка один раз на задачу: исполнитель берёт её снова на каждом круге, журнал не засоряем
  if (!listEvents(db, pid, id).some((e) => e.text.startsWith(`${ENV_WAIT_NOTE}:`))) board.note(pid, id, "sheber", `${ENV_WAIT_NOTE}: задача остаётся в new`);
  board.release(pid, id, ENV_WAIT_NOTE);
  opts.log(`${id}: ${ENV_WAIT_NOTE}`);
  await new Promise((r) => setTimeout(r, opts.pollMs));
  return true;
}
