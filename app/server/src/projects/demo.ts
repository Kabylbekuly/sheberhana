// Пробный проект первого запуска: маленький репозиторий без зависимостей (`~/sheberhana-demo`) и одна лёгкая задача,
// на которой новичок за несколько минут видит весь путь «задача → агент → проверка → влито», не рискуя своим проектом.
// Проверка проекта — `node --test`, слияние — само (auto_merge), второй модели нет: исполнитель один.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import type { CreateTask, DemoProjectResult, Project, Task } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowMinute } from "../core/time.ts";
import { getProjectByPath, insertProject } from "../db/projects.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { gitOk } from "../git/exec.ts";
import { ensureStarterPages } from "../kb/starter.ts";

export type DemoLang = "ru" | "en";

/** Пробная задача демо-проекта. */
export const DEMO_TASK_ID = "SPR-1-DEMO-TITLE_CASE";

/** Папка демо-проекта по умолчанию: в домашней, рядом с проектами человека, а не в папке данных сервиса. */
export function demoBase(userHome = os.homedir()): string {
  return path.join(userHome, "sheberhana-demo");
}

/** Файлы репозитория: функция и тест к ней, без зависимостей — проверка идёт сразу, без npm install. */
export const DEMO_FILES: Record<string, string> = {
  "package.json": `${JSON.stringify(
    { name: "hello-sheberhana", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } },
    null,
    2,
  )}\n`,
  "README.md": `# hello-sheberhana

A tiny practice project for [Sheberhana](https://github.com/Kabylbekuly/sheberhana): text helpers in \`src/text.js\`
and their tests in \`test/\`. Run the tests with \`node --test\`.

Sheberhana created it for the first task: an agent works in its own branch, the check runs, and the result is merged
into \`main\`. Delete this folder whenever you like.
`,
  "src/text.js": `/** Text helpers for the Sheberhana demo project. */

/** "  Hello,   world " → "Hello, world": trims the ends and collapses runs of whitespace. */
export function squish(s) {
  return s.trim().replace(/\\s+/g, " ");
}
`,
  "test/text.test.js": `import { test } from "node:test";
import assert from "node:assert/strict";
import { squish } from "../src/text.js";

test("squish trims and collapses whitespace", () => {
  assert.equal(squish("  Hello,   world "), "Hello, world");
  assert.equal(squish(""), "");
});
`,
};

/**
 * Пробная задача. Заголовки разделов — по-русски и в английском тексте: тело из файла задачи читается со строки
 * ровно «## Цель» (core/taskfile.ts), закрытие проверяет «Критерии готовности» и «Итог» (core/review.ts, reportOk).
 */
export function demoTask(lang: DemoLang): CreateTask {
  const common = { id: DEMO_TASK_ID, priority: "P2" as const, complexity: "easy" as const, scope: ["src/text.js", "test/text.test.js"] };
  if (lang === "en") {
    return {
      ...common,
      title: "Add titleCase() to src/text.js with a test",
      body: `## Цель
Goal: add \`titleCase(s)\` to \`src/text.js\`: every word starts with a capital letter, the rest of the word is lower
case, spaces stay as they are. For example, \`titleCase("hello wORLD")\` returns \`"Hello World"\`.

This is a practice task: it shows the whole path in Sheberhana — an agent does it in its own branch, the project
check (\`node --test\`) passes, and the change is merged into \`main\`. The section headings stay in Russian for now:
the board reads them when the agent closes the task.

## Критерии готовности (Done when)
- [ ] \`titleCase\` is exported from \`src/text.js\`; \`squish\` is unchanged
- [ ] \`test/text.test.js\` tests \`titleCase\`, including an empty string
- [ ] \`node --test\` passes

## Итог (Summary)
<!-- The agent fills this in when closing the task: what was done and in which files. -->
`,
    };
  }
  return {
    ...common,
    title: "Добавить функцию titleCase в src/text.js и тест к ней",
    body: `## Цель
В \`src/text.js\` нужна функция \`titleCase(s)\`: каждое слово начинается с заглавной буквы, остальные буквы слова —
строчные, пробелы остаются как были. Например, \`titleCase("hello wORLD")\` возвращает \`"Hello World"\`.

Это пробная задача: на ней виден весь путь в Sheberhana — агент делает её в своей ветке, проверка проекта
(\`node --test\`) проходит, и изменения вливаются в \`main\`.

## Критерии готовности
- [ ] \`titleCase\` экспортируется из \`src/text.js\`, \`squish\` не меняется
- [ ] в \`test/text.test.js\` есть тест на \`titleCase\`, в том числе на пустую строку
- [ ] \`node --test\` проходит

## Итог
<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы. -->
`,
  };
}

function demoProjectData(lang: DemoLang, dir: string) {
  const en = lang === "en";
  return CreateProjectSchema.parse({
    name: en ? "Demo: hello-sheberhana" : "Демо: hello-sheberhana",
    path: dir,
    check: "node --test",
    // Агент сам гоняет тесты до done и отмечает критерий «node --test проходит» по их выводу: в демо виден честный
    // прогон. Без разрешённой команды он отметил бы критерий, положившись на проверку в done (worker-context.ts).
    commands: ["node --test"],
    review: false,
    auto_merge: true,
    merge_mode: "local",
    description: en
      ? "A tiny practice project: text helpers and their tests, no dependencies."
      : "Маленький учебный проект: функции для текста и тесты к ним, без зависимостей.",
    goal: en
      ? "Show the whole path on a safe example: task → agent → check → merged into main."
      : "Показать весь путь на безопасном примере: задача → агент → проверка → влито в main.",
    stack: ["JavaScript", "Node.js"],
    max_runners: 1,
  });
}

/** Папка репозитория: первая из `base`, `base-2`, … — подключённая (её проект) или свободная. */
export function demoTarget(db: DatabaseSync, base: string): { dir: string; project?: Project } {
  for (let n = 1; n <= 20; n++) {
    const dir = n === 1 ? base : `${base}-${n}`;
    if (!fs.existsSync(dir)) return { dir };
    const project = getProjectByPath(db, fs.realpathSync(dir));
    if (project) return { dir, project };
  }
  throw new BoardError("conflict", `папки ${base} … ${base}-20 заняты: уберите лишние и повторите`);
}

/** Создать репозиторий в несуществующей папке; не вышло — папка убирается, чтобы повтор начинался с чистого. */
export async function createDemoRepo(dir: string): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const [file, text] of Object.entries(DEMO_FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    const g = (...args: string[]) => gitOk(dir, args);
    await g("init", "-q", "-b", "main");
    // своя подпись и без подписи gpg: коммиты агентов в учебном репозитории не зависят от настроек git человека
    await g("config", "user.name", "Sheberhana demo");
    await g("config", "user.email", "demo@sheberhana.invalid");
    await g("config", "commit.gpgsign", "false");
    await g("add", "-A");
    await g("commit", "-q", "-m", "Demo project: text helpers and tests");
    return fs.realpathSync(dir);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new BoardError("conflict", `не удалось создать демо-репозиторий в ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface DemoDeps {
  db: DatabaseSync;
  board: { create(projectId: number, data: CreateTask): Task };
  autoStart: { startTask(projectId: number, id: string): { runner: string } };
  engines: Record<string, EngineAdapter>;
  /** Папка демо-проекта; по умолчанию ~/sheberhana-demo. */
  base?: string;
}

/** Почему агент пробной задачи не запустится; null — можно запускать. */
async function claudeMissing(engines: Record<string, EngineAdapter>): Promise<string | null> {
  const claude = engines.claude;
  if (!claude) return "движка claude нет в сервисе";
  if (!claude.probe) return null;
  const p = await claude.probe();
  return p.installed ? null : (p.message ?? "claude не установлен");
}

/**
 * Демо-проект: уже подключён — вернуть его; иначе создать репозиторий, подключить проект, завести пробную задачу и
 * запустить на неё исполнителя. Запустить нельзя (нет claude, машина занята) — задача остаётся в очереди, причина — в warning.
 */
export async function openDemoProject(deps: DemoDeps, lang: DemoLang): Promise<DemoProjectResult> {
  const { db } = deps;
  const target = demoTarget(db, deps.base ?? demoBase());
  if (target.project) return { project: target.project, task_id: DEMO_TASK_ID, created: false };
  const dir = await createDemoRepo(target.dir);
  const project = insertProject(db, demoProjectData(lang, dir), nowMinute());
  ensureStarterPages(db, project.id, { name: KB_OWNER, kind: "owner" });
  deps.board.create(project.id, demoTask(lang));
  const result: DemoProjectResult = { project, task_id: DEMO_TASK_ID, created: true };
  const missing = await claudeMissing(deps.engines);
  if (missing) {
    result.warning = `агент не запущен — ${missing}. Поставьте Claude Code и войдите в него, затем нажмите «Запустить» у задачи`;
    return result;
  }
  try {
    result.runner = deps.autoStart.startTask(project.id, DEMO_TASK_ID).runner;
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    result.warning = err.message;
  }
  return result;
}
