import { createHash } from "node:crypto";
import type { AgentState, EngineEvent } from "@sheberhana/shared";
import type { ToolAnswer } from "../engines/types.ts";

// StuckDetector: следит за ходом запуска и ловит зацикливание — один и тот же провал команды
// или один и тот же вызов инструмента подряд без правок файлов. Сработал — запуск прерывается
// с причиной, задача уходит на паузу (дальше — эскалация модели или решение владельца).
//
// Ожидание — не цикл:
//  - движок сообщает ответы инструментов (claude, qwen) — повтором считается тот же вызов с тем же ответом:
//    тесты, давшие другой вывод, или файл вывода, который растёт, — уже не повтор. Та же ошибка — цикл с третьего
//    раза, тот же успешный ответ — с SUCCESS_LIMIT-го (ловить нестабильный тест прогоном того же теста — работа).
//    Ответ «команда ушла в фон» или «превысила время» — вызов не закончился, его перезапуск не в счёт;
//  - опрос фоновой команды (чтение её файла вывода, логи во временной папке, sleep, BashOutput) считается
//    отдельно и с порогом WAIT_LIMIT: долгое ожидание ограничивает сторож запуска (run-watchdog.ts), а не детектор.

/** Сигнал прерывания: что повторялось и сколько раз. */
export interface StuckSignal {
  /** watchdog — сторож запуска (run-watchdog.ts): предел времени или тишины. */
  kind: "failure" | "tool" | "watchdog";
  count: number;
  /** Повторявшийся вызов: команда или `инструмент: аргумент`. */
  what: string;
  /** Одна строка для журнала и причины паузы. */
  reason: string;
}

export interface StuckDetector {
  /** Событие потока движка; вернул сигнал — пора прерывать. */
  onEvent(ev: EngineEvent): StuckSignal | null;
  /** Ответ инструмента на вызов (EngineJob.onToolResult): с ним повтор — тот же вызов с тем же ответом. */
  onToolResult(answer: ToolAnswer): StuckSignal | null;
  /** Итог команды (проверки, теста): ненулевой выход с выводом; ноль сбрасывает счёт провалов. */
  onResult(command: string, exitCode: number | null, output: string): StuckSignal | null;
  /**
   * Состояние агента по hook движка. permission/question — ожидание владельца: вызовы не копятся, серии
   * сбрасываются при входе и выходе, чтобы не склеить вызовы до вопроса и после ответа. Остальное (working,
   * finished, null) — не ожидание. Повтор того же состояния ничего не меняет.
   */
  setAgentState(state: AgentState | null): void;
  /** Уже сработавший сигнал (первый). */
  readonly signal: StuckSignal | null;
}

/** Порог повторов для опроса фоновой команды: ожидание — не цикл, но бесконечный опрос — тоже не работа. */
export const WAIT_LIMIT = 30;
/** Порог одинаковых успешных ответов подряд (у ошибок — обычный порог, 3). */
export const SUCCESS_LIMIT = 5;

/** Инструменты, меняющие файлы: их вызов — «дифф изменился», счёт повторов начинается заново. */
const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|file_change|replace|write_file|edit_file|create_file)$/i;
/** Инструменты ожидания: вывод фоновой команды, ожидание условия. */
const WAIT_TOOLS = /^(bashoutput|taskoutput|agentoutputtool|monitor|sleep|wait)$/i;
/** Файл вывода фоновой команды или лог: …/tasks/<id>.output, *.log, всё во временной папке. */
const WAIT_FILE = /\.(output|log)(\s|$|["'|;)])|(^|[\s"'=])\/(private\/)?tmp\/|\/var\/folders\//;
/** Ответ «вызов не закончился»: команда ушла в фон или превысила время, прерван. */
const UNFINISHED = /^Command (running in background|was moved to the background)|\btimed out after\b|^\[Request interrupted/i;

/** Вызов — ожидание (опрос фоновой команды, сон, взгляд на процессы), а не работа. */
export function isWaitCall(tool: string, sig: string): boolean {
  if (WAIT_TOOLS.test(tool)) return true;
  const s = sig.trim();
  if (/^sleep\s+\d/.test(s) || /^(ps|pgrep|jobs|lsof)\b/.test(s)) return true;
  // команда чтения или путь шага чтения (Read …, read_file) — о файле вывода или логе во временной папке
  if (/^(tail|cat|head|wc|grep|sed|ls|stat|less)\b/.test(s) || s.startsWith("/")) return WAIT_FILE.test(s);
  return false;
}

/** Вывод без шума, который меняется от запуска к запуску: время, длительности, адреса. */
export function normalizeOutput(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?(\.\d+)?Z?/g, "<время>")
    .replace(/\b\d\d:\d\d:\d\d\b/g, "<время>")
    .replace(/\b\d+(\.\d+)?\s?(ms|s|с|мс|sec|seconds)\b/gi, "<длит>")
    .replace(/duration_ms\s*[:=]?\s*\d+(\.\d+)?/gi, "duration_ms <длит>")
    .replace(/0x[0-9a-f]+/gi, "<адрес>")
    .replace(/\s+/g, " ")
    .trim();
}

function short(s: string, n = 120): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Серия одинаковых вызовов подряд: сколько вызовов, последний ответ и сколько раз подряд он тот же. */
interface Series {
  key: string;
  what: string;
  wait: boolean;
  calls: number;
  answer: string;
  /** Последний ответ — ошибка. */
  failed: boolean;
  same: number;
}

const NO_SERIES: Series = { key: "", what: "", wait: false, calls: 0, answer: "", failed: false, same: 0 };

export function createStuckDetector(opts: { limit?: number } = {}): StuckDetector {
  const limit = Math.max(2, opts.limit ?? 3);
  let fired: StuckSignal | null = null;
  let lastFail = "";
  let fails = 0;
  let series: Series = { ...NO_SERIES };
  // движок сообщает ответы инструментов: повтор судится по ответу, а не по одному вызову
  let answers = false;

  // агент ждёт владельца (hook permission/question): повторы не копятся
  let hookWait = false;
  const resetSeries = () => {
    series = { ...NO_SERIES };
    lastFail = "";
    fails = 0;
  };

  const fire = (s: StuckSignal) => {
    fired ??= s;
    return fired;
  };
  const max = () => (series.wait ? Math.max(limit, WAIT_LIMIT) : limit);
  // с ответами: успешный повтор терпится дольше ошибочного
  const maxAnswered = () => (series.wait ? max() : series.failed ? limit : Math.max(limit, SUCCESS_LIMIT));
  const toolSignal = (count: number, how: string): StuckSignal =>
    fire({
      kind: "tool",
      count,
      what: series.what,
      reason: `зацикливание: ${count} раза подряд ${how} без правок файлов (${series.what})`,
    });

  return {
    get signal() {
      return fired;
    },
    setAgentState(state) {
      const next = state === "permission" || state === "question";
      if (next === hookWait) return;
      hookWait = next;
      resetSeries();
    },
    onEvent(ev) {
      if (fired) return fired;
      if (hookWait) return null;
      if (ev.type !== "step") return null;
      const tool = ev.tool ?? "";
      if (EDIT_TOOLS.test(tool)) {
        // правка файлов: прежние повторы и провалы уже не про тот же дифф
        series = { ...NO_SERIES };
        lastFail = "";
        fails = 0;
        return null;
      }
      const sig = (ev.key ?? ev.text).trim();
      const key = `${tool}\u0000${sig}`;
      if (key === series.key) series.calls++;
      else {
        const label = short(sig || ev.text);
        series = { ...NO_SERIES, key, what: tool ? `${tool}: ${label}` : label, wait: isWaitCall(tool, sig), calls: 1 };
      }
      if (answers || series.calls < max()) return null;
      return toolSignal(series.calls, "один и тот же вызов");
    },
    onToolResult(a) {
      if (fired) return fired;
      if (hookWait) return null;
      answers = true;
      if (`${a.tool}\u0000${a.key.trim()}` !== series.key) return null;
      if (UNFINISHED.test(a.text.trim())) {
        // вызов не закончился (фон, предел времени) — его перезапуск не повтор
        series.answer = "";
        series.same = 0;
        return null;
      }
      const answer = createHash("sha1").update(`${a.error ? 1 : 0}\u0000${normalizeOutput(a.text)}`).digest("hex");
      if (answer === series.answer) series.same++;
      else {
        series.answer = answer;
        series.same = 1;
      }
      series.failed = a.error;
      if (series.same < maxAnswered()) return null;
      return toolSignal(series.same, "один и тот же вызов с тем же ответом");
    },
    onResult(command, exitCode, output) {
      if (fired) return fired;
      if (hookWait) return null;
      if (exitCode === 0) {
        lastFail = "";
        fails = 0;
        return null;
      }
      const norm = normalizeOutput(output);
      const key = `${command.trim()}\u0000${exitCode ?? "—"}\u0000${norm}`;
      if (key === lastFail) fails++;
      else {
        lastFail = key;
        fails = 1;
      }
      if (fails < limit) return null;
      const tail = norm ? `: ${short(norm, 200)}` : "";
      return fire({
        kind: "failure",
        count: fails,
        what: command.trim(),
        reason: `зацикливание: ${fails} раза подряд одинаковый провал «${short(command, 80)}» (код ${exitCode ?? "—"})${tail}`,
      });
    },
  };
}
