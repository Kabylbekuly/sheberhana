import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { encodeAsk } from "../core/board-text.ts";
import type { EngineAdapter, EngineJob } from "./types.ts";

/**
 * Поддельный движок — двойник `engines/fake.sh` из tests/run.sh: поведение задаёт окончание ID задачи.
 * Ничего не тратит; на нём идут сценарии исполнителя, проверки, слияния и остановки.
 */

export interface FakeAdapterOptions {
  /** Пауза перед работой: два исполнителя успевают взять задачи от одного коммита. */
  delayMs?: number;
  /** Живой ввод (как claude `--input-format stream-json`): задачи …ASK и …TALK ждут сообщений в том же «процессе». */
  liveInput?: boolean;
  /** Продолжение сессии по id (как codex/qwen): задача …ASK без живого ввода продолжается resumePrompt. */
  resume?: boolean;
}

/** Сколько …TALK ждёт сообщения владельца. */
const TALK_WAIT_MS = 15_000;

const FAKE_USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 5,
  input: 100,
  output: 50,
  cache_read: 1000,
  cache_write: 200,
  cost_usd: 0.25,
  model: "fake-1",
};

const SLOW_LIMIT_MS = 30_000;

class Aborted extends Error {}

/** Завершение промиса или отмена — что раньше. */
function guard<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new Aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Пауза, которая при отмене снимает свой таймер (не держит процесс). */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function git(cwd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd }, (err) => resolve(!err));
  });
}

async function readFile(file: string | null): Promise<string> {
  if (!file) return "";
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return "";
  }
}

/** «Отчёт» как в fake.sh: «Итог» = «сделано», все критерии отмечены. */
async function report(file: string | null): Promise<void> {
  if (!file) return;
  try {
    const s = await fs.readFile(file, "utf8");
    const out = s.replace(/## Итог\n<!--[\s\S]*?-->/, "## Итог\nсделано").replaceAll("- [ ]", "- [x]");
    await fs.writeFile(file, out);
  } catch {
    /* как в fake.sh: ошибки не мешают */
  }
}

/** Методы session подделка зовёт «молча» — как `>/dev/null 2>&1` в fake.sh. */
async function quietly(p: () => Promise<unknown>): Promise<void> {
  try {
    await p();
  } catch {
    /* глотаем */
  }
}

/** Файл задачи поддельного плана: разбирается parseTaskFile. */
function fakePlanTask(letter: "A" | "B", dependsOn: string): string {
  const id = `SPR-900-FAKE-ADD_${letter}`;
  const file = `fake-${letter.toLowerCase()}.txt`;
  return [
    "---",
    `id: ${id}`,
    `title: Подделка: файл ${letter}`,
    "priority: P1",
    `scope: ${file}`,
    dependsOn ? `depends_on: ${dependsOn}` : "depends_on:",
    "check:",
    "complexity: easy",
    "---",
    "",
    `# ${id} — Подделка: файл ${letter}`,
    "",
    "## Цель",
    `Появится файл ${file}.`,
    "",
    "## Контекст",
    "Задача поддельного плана для тестов.",
    "",
    "## Что сделать",
    `- [ ] создать ${file}`,
    "",
    "## Критерии готовности",
    `- [ ] файл ${file} есть`,
    "",
    "## Как проверить",
    `Посмотреть, что ${file} есть.`,
    "",
    "## Итог",
    "<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->",
    "",
  ].join("\n");
}

/** Поддельный lead: «планирует» — пишет файлы в outDir; поведение по метке в prompt. */
async function* plan(job: EngineJob, outDir: string): AsyncGenerator<EngineEvent> {
  const { signal, prompt } = job;
  const g = <T>(p: Promise<T>) => guard(signal, p);
  const put = async function* (name: string, data: string): AsyncGenerator<EngineEvent> {
    const file = path.join(outDir, name);
    yield { type: "step", tool: "Write", text: file };
    await g(fs.mkdir(outDir, { recursive: true }).then(() => fs.writeFile(file, data)));
  };

  if (prompt.includes("FAKE_PLAN_CRASH")) {
    yield { type: "end", exit_code: 3, error: "движок упал" };
    return;
  }
  if (prompt.includes("FAKE_PLAN_SLOW")) {
    yield { type: "step", text: "жду остановки" };
    await g(sleep(SLOW_LIMIT_MS, signal));
    yield { type: "text", text: "не дождалась остановки" };
  } else if (prompt.includes("FAKE_PLAN_EMPTY")) {
    yield* put("SUMMARY.md", "Предложено задач: 0.\n");
  } else {
    yield* put("SPR-900-FAKE-ADD_A.md", fakePlanTask("A", ""));
    yield* put("SPR-900-FAKE-ADD_B.md", fakePlanTask("B", "SPR-900-FAKE-ADD_A"));
    yield* put("SUMMARY.md", "Предложено задач: 2.\n");
    yield* put("QUESTIONS.md", "Какой текст положить в fake-a.txt?\n");
    yield { type: "text", text: "план готов" };
  }
  yield FAKE_USAGE;
  yield { type: "end", exit_code: 0 };
}

async function* work(job: EngineJob, delayMs: number): AsyncGenerator<EngineEvent> {
  const { signal, session, cwd } = job;
  const id = job.taskId ?? "";
  const g = <T>(p: Promise<T>) => guard(signal, p);
  const step = (text: string, tool?: string): EngineEvent =>
    tool ? { type: "step", tool, text } : { type: "step", text };
  const runGit = async function* (...args: string[]): AsyncGenerator<EngineEvent, boolean> {
    yield step(`git ${args.join(" ")}`, "git");
    return await g(git(cwd, args));
  };
  const write = async function* (name: string, data: string, append = false): AsyncGenerator<EngineEvent> {
    yield step(`${append ? "дописать" : "записать"} ${name}`);
    const file = path.join(cwd, name);
    await g((append ? fs.appendFile(file, data) : fs.writeFile(file, data)).catch(() => undefined));
  };
  const doReport = async function* (): AsyncGenerator<EngineEvent> {
    yield step("отчёт в файле задачи");
    await g(report(job.taskFile));
  };
  const call = async function* (what: string, p: () => Promise<unknown>): AsyncGenerator<EngineEvent> {
    yield step(what, "sheber");
    await g(quietly(p));
  };

  if (job.role === "lead" && job.outDir) {
    yield* plan(job, job.outDir);
    return;
  }

  if (job.taskId === null) {
    yield FAKE_USAGE;
    yield { type: "end", exit_code: 0 };
    return;
  }

  await g(sleep(delayMs, signal));

  if (job.role === "reviewer") {
    if (id.endsWith("NODECIDE")) {
      yield { type: "text", text: "решения нет" };
    } else if (id.endsWith("REJECT")) {
      if ((await g(readFile(job.taskFile))).includes("ВОЗВРАЩЕНА С ПРОВЕРКИ")) {
        yield* call("approve", () => session.approve("исправлено"));
        yield { type: "text", text: "одобрено после исправления" };
      } else {
        yield* call("reject", () => session.reject("поправь"));
        yield { type: "text", text: "возвращено" };
      }
    } else {
      yield* call("approve", () => session.approve("годится"));
      yield { type: "text", text: "одобрено" };
    }
    yield FAKE_USAGE;
    yield { type: "end", exit_code: 0 };
    return;
  }

  if (id.endsWith("ASK") || id.endsWith("TALK")) {
    // живая сессия: вопрос владельцу (ASK) или сообщение владельца посреди работы (TALK); ответ — в файл answer.txt
    let got: string | null = null;
    if (job.resumeSessionId && job.resumePrompt) {
      yield { type: "text", text: `продолжаю сессию ${job.resumeSessionId}` };
      got = job.resumePrompt;
    } else {
      job.onSession?.(`fake-session-${id}`);
      if (id.endsWith("ASK")) {
        yield step(`ask ${id} "Какой цвет?" "синий" "красный"`, "sheber");
        await g(session.hold(encodeAsk({ question: "Какой цвет?", options: ["синий", "красный"] })));
        if (job.live) got = await g(job.live.idle());
      } else if (job.live) {
        // TALK: работаю, пока владелец не напишет в терминал (сообщение приходит «в stdin» через attach)
        let take: (t: string) => void = () => {};
        const said = new Promise<string>((r) => (take = r));
        const off = job.live.attach((t) => take(t));
        yield step("работаю, жду слова владельца");
        got = await g(Promise.race([said, new Promise<null>((r) => setTimeout(() => r(null), TALK_WAIT_MS).unref())]));
        off();
      }
    }
    if (got === null) {
      yield { type: "text", text: job.live ? "ответа не дождалась" : "жду ответа (процесс завершён)" };
    } else {
      yield* write("answer.txt", `${got}\n`);
      yield* runGit("add", "-A");
      yield* runGit("commit", "-q", "-m", `${id}: ответ`);
      yield* doReport();
      yield* call("done", () => session.done());
      yield { type: "text", text: "сделано по ответу" };
    }
  } else if (id.split("-")[2] === "V") {
    // свой файл: слияния не конфликтуют
    yield* write(`${id}.txt`, `${new Date().toISOString()}\n`, true);
    yield* runGit("add", "-A");
    yield* runGit("commit", "-q", "-m", id);
    yield* doReport();
    if (id.endsWith("OK")) yield* call("done без проверки", () => session.done({ review: false }));
    else yield* call("done", () => session.done());
    yield { type: "text", text: "сделано" };
  } else if (id.endsWith("QUIT")) {
    yield { type: "text", text: "бросила задачу" };
  } else if (id.endsWith("CRASH")) {
    yield { type: "end", exit_code: 3, error: "движок упал" };
    return;
  } else if (id.endsWith("NOREPORT")) {
    yield* write("n.txt", "x\n");
    yield* runGit("add", "-A");
    yield* runGit("commit", "-q", "-m", "n");
    yield* call("done", () => session.done());
    yield { type: "text", text: "сделано без отчёта" };
  } else if (id.endsWith("BAD")) {
    yield* write("shared.txt", "bad\n");
    yield* runGit("commit", "-q", "-a", "-m", "bad");
    yield* doReport();
    yield* call("done", () => session.done());
    yield { type: "text", text: "сделано (сломано)" };
  } else if (id.endsWith("SLOW")) {
    yield step("жду остановки");
    await g(sleep(SLOW_LIMIT_MS, signal));
    yield { type: "text", text: "не дождалась остановки" };
  } else if (id) {
    if ((await g(readFile(job.taskFile))).includes("СЛИЯНИЕ НЕ ПРОШЛО")) {
      const merged = yield* runGit("merge", "-q", "-X", "ours", job.mainBranch, "-m", "merge main");
      if (!merged) {
        yield FAKE_USAGE;
        yield { type: "end", exit_code: 1, error: "слияние не удалось" };
        return;
      }
    } else {
      yield* write("shared.txt", `${id}\n`);
      yield* runGit("commit", "-q", "-a", "-m", id);
    }
    yield* doReport();
    yield* call("done", () => session.done());
    yield { type: "text", text: "сделано" };
  } else {
    yield { type: "text", text: "нет задачи" };
  }
  yield FAKE_USAGE;
  yield { type: "end", exit_code: 0 };
}

export function createFakeAdapter({ delayMs = 50, liveInput = false, resume = false }: FakeAdapterOptions = {}): EngineAdapter {
  return {
    name: "fake",
    ...(liveInput ? { liveInput: true } : {}),
    ...(resume ? { resume: true } : {}),
    probe: () => Promise.resolve({ installed: true, version: "fake" }),
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      try {
        yield* work(job, delayMs);
      } catch (e) {
        if (e instanceof Aborted) yield { type: "end", exit_code: null, error: "остановлен" };
        else yield { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
