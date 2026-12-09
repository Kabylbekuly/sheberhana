import type { ChildProcess } from "node:child_process";
import { type Json, parseResult, sumTurnUsage } from "./claude-stream.ts";
import type { EngineDenial, EngineJob, LiveInput } from "./types.ts";

// Живой ввод claude (окно «Терминал», runner/live-session.ts): запрос и сообщения владельца — строками stream-json
// в stdin одного процесса; после каждого хода (строки result) сессия решает — следующее сообщение или конец ввода.

/**
 * После строки result ждём столько тишины, прежде чем считать процесс простаивающим, — сообщение владельца,
 * пришедшее под самый конец хода, начинает следующий ход сразу. Тесты подменяют.
 */
export const claudeLiveEnv = { settleMs: 1500 };

type Turn = ReturnType<typeof parseResult>;

/** Живой ввод задания: только исполнитель с правом записи, не ход чата, не линза и не ход без инструментов. */
export function liveOf(job: EngineJob, enabled: boolean): LiveInput | null {
  if (!enabled || !job.live || job.readOnly || job.textOnly || job.chatIsolation || job.role !== "worker") return null;
  return job.live;
}

/**
 * Аргументы живого режима из обычных: запрос уходит не аргументом `-p`, а первым сообщением в stdin, ввод и вывод —
 * stream-json. Остальное (права, --resume, модель) — как есть.
 */
export function claudeLiveArgs(args: string[]): { args: string[]; prompt: string } {
  const i = args.indexOf("-p");
  if (i < 0 || i + 1 >= args.length) return { args: [...args, "--input-format", "stream-json"], prompt: "" };
  const prompt = args[i + 1]!;
  return { args: [...args.slice(0, i + 1), ...args.slice(i + 2), "--input-format", "stream-json"], prompt };
}

/**
 * Строка сообщения пользователя для stdin (SDKUserMessage). Без priority сообщение посреди хода модель читает, как
 * только кончатся идущие вызовы инструментов; `now` прерывает ход — так работает «Остановить».
 */
export function claudeUserLine(text: string, now = false): string {
  const msg: Record<string, unknown> = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
  if (now) msg.priority = "now";
  return JSON.stringify(msg) + "\n";
}

/** Несколько ходов живой сессии → один итог: расход сложен (sumTurnUsage), отказы всех ходов вместе. */
function mergeTurns(turns: Turn[]): Turn {
  const denied: EngineDenial[] = turns.flatMap((t) => t.denied);
  const texts = turns.map((t) => t.denials).filter((x): x is string => x !== null);
  return { usage: sumTurnUsage(turns.map((t) => t.usage)), denials: texts.length > 0 ? texts.join("\n") : null, denied };
}

/**
 * stdin процесса в живом режиме: открыт, пока сессия не скажет «хватит» (idle → null) или процесс не вышел.
 * Без живого ввода (`live` null) — всё пустые вызовы, итог — разбор последней строки result, как раньше.
 */
export class ClaudeLiveStdin {
  private closed: boolean;
  private detach: (() => void) | null = null;
  private settle: NodeJS.Timeout | undefined;
  private idleAsked = false;
  private readonly turns: Turn[] = [];
  private readonly live: LiveInput | null;
  private readonly child: ChildProcess;
  /** Канал событий закрыт: дальше не пишем. */
  private readonly done: () => boolean;

  constructor(live: LiveInput | null, child: ChildProcess, prompt: string, done: () => boolean) {
    this.live = live;
    this.child = child;
    this.done = done;
    this.closed = live === null;
    if (!live || !child.stdin) return;
    child.stdin.on("error", () => {
      /* процесс не запустился или уже вышел */
    });
    this.write(claudeUserLine(prompt));
    this.detach = live.attach((text, o) => this.write(claudeUserLine(text, o?.now === true)));
  }

  private write(line: string): void {
    if (this.closed || !this.child.stdin) return;
    this.child.stdin.write(line);
  }

  /** Любая строка вывода: процесс снова работает (следующий ход, фоновая задача) — простой отменён. */
  activity(): void {
    if (this.settle === undefined) return;
    clearTimeout(this.settle);
    this.settle = undefined;
  }

  /** Строка result: ход кончился; после тишины `settleMs` следующее сообщение или конец ввода решает сессия. */
  result(r: Json): void {
    if (!this.live) return;
    this.turns.push(parseResult(r));
    this.settle = setTimeout(() => this.onIdle(), claudeLiveEnv.settleMs);
  }

  private onIdle(): void {
    this.settle = undefined;
    if (!this.live || this.idleAsked || this.closed || this.done()) return;
    this.idleAsked = true;
    this.live.idle().then(
      (next) => {
        this.idleAsked = false;
        if (this.closed || this.done()) return;
        if (next === null) this.close();
        else this.write(claudeUserLine(next));
      },
      () => {
        this.idleAsked = false;
        this.close();
      },
    );
  }

  /** Конец ввода: остановка, выход процесса или сессия больше ничего не ждёт. */
  close(): void {
    clearTimeout(this.settle);
    this.settle = undefined;
    if (this.closed) return;
    this.closed = true;
    this.detach?.();
    this.detach = null;
    this.child.stdin?.end();
  }

  /** Итог запуска: несколько ходов — сложенный расход, иначе — разбор последней строки result. */
  outcome(last: Json): Turn {
    return this.turns.length > 1 ? mergeTurns(this.turns) : parseResult(last);
  }
}
