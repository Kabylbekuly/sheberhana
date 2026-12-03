import fs from "node:fs/promises";
import { getTask, getTaskDetail } from "../db/tasks.ts";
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
    board.hold(pid, id, `сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (${how})`, "auto");
    opts.log(`${id} → hold (сбой окружения, ${how})`);
    return true;
  }
  if (c.choice === "forgot_to_close") board.note(pid, id, "sheber", `${name} вышел, не закрыв задачу: работа выглядит сделанной (${how})`);
  return false;
}

