import type { EngineEvent } from "@sheberhana/shared";

// StuckDetector: следит за ходом запуска и ловит зацикливание — один и тот же провал команды
// или один и тот же вызов инструмента подряд без правок файлов. Сработал — запуск прерывается
// с причиной, задача уходит на паузу (дальше — эскалация модели или решение владельца).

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
  /** Итог команды (проверки, теста): ненулевой выход с выводом; ноль сбрасывает счёт провалов. */
  onResult(command: string, exitCode: number | null, output: string): StuckSignal | null;
  /** Уже сработавший сигнал (первый). */
  readonly signal: StuckSignal | null;
}

/** Инструменты, меняющие файлы: их вызов — «дифф изменился», счёт повторов начинается заново. */
const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|file_change|replace|write_file|edit_file|create_file)$/i;

/** Вывод без шума, который меняется от запуска к запуску: время, длительности, адреса. */
export function normalizeOutput(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?(\.\d+)?Z?/g, "<время>")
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

export function createStuckDetector(opts: { limit?: number } = {}): StuckDetector {
  const limit = Math.max(2, opts.limit ?? 3);
  let fired: StuckSignal | null = null;
  let lastFail = "";
  let fails = 0;
  let lastTool = "";
  let tools = 0;

  const fire = (s: StuckSignal) => {
    fired ??= s;
    return fired;
  };

  return {
    get signal() {
      return fired;
    },
    onEvent(ev) {
      if (fired) return fired;
      if (ev.type !== "step") return null;
      const tool = ev.tool ?? "";
      if (EDIT_TOOLS.test(tool)) {
        // правка файлов: прежние повторы и провалы уже не про тот же дифф
        lastTool = "";
        tools = 0;
        lastFail = "";
        fails = 0;
        return null;
      }
      const sig = (ev.key ?? ev.text).trim();
      const key = `${tool}\u0000${sig}`;
      if (key === lastTool) tools++;
      else {
        lastTool = key;
        tools = 1;
      }
      if (tools < limit) return null;
      const label = short(sig || ev.text);
      const what = tool ? `${tool}: ${label}` : label;
      return fire({
        kind: "tool",
        count: tools,
        what,
        reason: `зацикливание: ${tools} раза подряд один и тот же вызов без правок файлов (${what})`,
      });
    },
    onResult(command, exitCode, output) {
      if (fired) return fired;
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
