/**
 * Демо-движок: ведёт себя как Claude Code на выдуманном проекте, но никуда не ходит и ничего не тратит.
 * Исполнитель читает файлы, правит свой файл из scope, гоняет «тесты», коммитит и закрывает задачу;
 * проверяющий одобряет; ход чата отвечает заготовленным текстом. Нужен только для снимка живого демо.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import type { EngineAdapter, EngineJob } from "../../server/src/engines/types.ts";

export interface DemoEngineOptions {
  /** Пауза между шагами, мс: на доске видно, как задача идёт. */
  stepMs?: number;
  /** Ответ хода чата по тексту задания (последнее сообщение владельца — в конце prompt). */
  chatReply(prompt: string): string;
  /** Что исполнитель дописывает в файл задачи: по ID задачи. */
  patch(taskId: string): { file: string; text: string } | undefined;
  /** Задачи, на которых исполнитель встаёт на паузу с вопросом владельцу. */
  question(taskId: string): string | undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function git(cwd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => execFile("git", args, { cwd }, (err) => resolve(!err)));
}

/** Размер запуска «как у настоящего»: от сложности задачи и роли. */
function usage(job: EngineJob, seed: number): Extract<EngineEvent, { type: "usage" }> {
  const k = job.role === "reviewer" ? 0.3 : job.taskId === null ? 0.15 : 1;
  const input = Math.round((2200 + (seed % 7) * 900) * k);
  const output = Math.round((1400 + (seed % 5) * 650) * k);
  const cacheRead = Math.round((48_000 + (seed % 9) * 11_000) * k);
  const cacheWrite = Math.round((9_000 + (seed % 4) * 3_000) * k);
  const model = job.model ?? (job.role === "reviewer" ? "claude-haiku-5-5" : "claude-sonnet-5-5");
  const price = model.includes("opus") ? 3 : model.includes("haiku") ? 0.35 : 1;
  const cost = Math.round(((input * 3 + output * 15 + cacheRead * 0.3 + cacheWrite * 3.75) / 1_000_000) * price * 10_000) / 10_000;
  return {
    type: "usage",
    status: "ok",
    turns: Math.round((14 + (seed % 11)) * k) || 1,
    input,
    output,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    cost_usd: cost,
    model,
  };
}

const hash = (s: string) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);

async function report(file: string | null, summary: string): Promise<void> {
  if (!file) return;
  try {
    const s = await fs.readFile(file, "utf8");
    const out = s.replace(/## Итог\n<!--[\s\S]*?-->/, `## Итог\n${summary}`).replaceAll("- [ ]", "- [x]");
    await fs.writeFile(file, out);
  } catch {
    /* файла задачи нет — отчёт не пишется */
  }
}

export function createDemoEngine(opts: DemoEngineOptions): EngineAdapter {
  const stepMs = opts.stepMs ?? 400;
  return {
    name: "claude",
    resume: true,
    chatIsolation: true,
    async probe() {
      return { installed: true, version: "2.1.0 (Claude Code)" };
    },
    boardHelp: () => "Доска — командой `sheber` рядом с файлом задачи.",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      const seed = hash(`${job.taskId ?? job.prompt.slice(-200)}:${job.role}`);
      const step = async (tool: string, text: string): Promise<EngineEvent> => {
        await sleep(stepMs);
        return { type: "step", tool, text };
      };

      // ход чата и прочие запуски без задачи — текст ответа
      if (job.taskId === null) {
        yield await step("Read", "README.md");
        yield await step("Grep", "TODO");
        yield { type: "text", text: opts.chatReply(job.prompt) };
        yield usage(job, seed);
        yield { type: "end", exit_code: 0 };
        return;
      }

      const id = job.taskId;
      if (job.role === "reviewer") {
        yield await step("Bash", `git diff ${job.mainBranch}...HEAD --stat`);
        yield await step("Read", opts.patch(id)?.file ?? "README.md");
        if (!job.readOnly) await job.session.approve("Изменения в пределах scope, тесты есть, замечаний нет.");
        yield { type: "text", text: "Проверил дифф: правка небольшая, тест покрывает новый случай. Одобряю." };
        yield usage(job, seed);
        yield { type: "end", exit_code: 0 };
        return;
      }

      const p = opts.patch(id);
      yield await step("Read", job.taskFile ? path.basename(job.taskFile) : "задача");
      yield await step("Glob", "src/**/*.ts");
      if (p) yield await step("Read", p.file);
      yield { type: "text", text: "Понял задачу: правка в одном модуле и тест на новый случай." };

      const q = opts.question(id);
      if (q) {
        yield await step("sheber", `hold ${id}`);
        await job.session.hold(q);
        yield { type: "text", text: "Нужен ответ владельца — задача на паузе." };
        yield usage(job, seed);
        yield { type: "end", exit_code: 0 };
        return;
      }

      if (p) {
        yield await step("Edit", p.file);
        const file = path.join(job.cwd, p.file);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.appendFile(file, p.text);
      }
      yield await step("Bash", "npm test");
      yield { type: "text", text: "Тесты прошли: 42 из 42." };
      yield await step("Bash", "git add -A && git commit");
      await git(job.cwd, ["add", "-A"]);
      await git(job.cwd, ["commit", "-q", "-m", `${id}: ${p ? p.file : "правка"}`]);
      await report(job.taskFile, `Сделано: правка в ${p?.file ?? "проекте"}, тест на новый случай. Тесты проходят.`);
      yield await step("sheber", `done ${id}`);
      await job.session.done();
      yield { type: "text", text: "Готово, задача закрыта." };
      yield usage(job, seed);
      yield { type: "end", exit_code: 0 };
    },
  };
}
