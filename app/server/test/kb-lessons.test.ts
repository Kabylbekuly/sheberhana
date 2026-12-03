import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listRuns } from "../src/db/runs.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import {
  LESSONS_TITLE,
  LESSON_WHO,
  findLessonsPage,
  learnFromReturn,
  lessonsForScope,
  listLessons,
  maskMatches,
  parseLessonAnswer,
  parseLessons,
  pendingReturn,
  recordLesson,
} from "../src/kb/lessons.ts";

const T0 = "2026-11-29 10:00";
const ID = "SPR-1-SERVER-MIGRATE";
const ID2 = "SPR-2-SERVER-MIGRATE_AGAIN";

/** Движок-двойник: отдаёт заданный ответ и расход, запоминает задания. */
function scripted(answers: string[]): EngineAdapter & { jobs: EngineJob[] } {
  const jobs: EngineJob[] = [];
  return {
    name: "scripted",
    jobs,
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      yield { type: "text", text: answers.shift() ?? "" };
      yield { type: "usage", status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "claude-haiku-5-5" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/nonexistent/sheber-lessons", check: "" }), T0).id;
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus, now: () => T0 });
  const returned = async (id: string, why: string) => {
    board.create(pid, CreateTaskSchema.parse({ id, title: "Миграция", scope: ["app/server/src/db/migrations.ts"] }));
    board.take(pid, id, "dev-1");
    board.update(pid, id, { body: "## Цель\nx\n\n## Критерии готовности\n- [x] да\n\n## Итог\nСделано." });
    await board.done(pid, id, { review: true, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) } });
    board.reviewTake(pid, "rev-1", { id });
    board.reject(pid, id, "rev-1", why);
  };
  const job = (id: string) => ({ projectId: pid, taskId: id, repo: "/nonexistent/sheber-lessons", mainBranch: "main", cwd: "/tmp", signal: new AbortController().signal });
  return { db, pid, bus, board, seen, returned, job };
}

test("маски: файл, папка, * и **; соседние имена не совпадают", () => {
  assert.ok(maskMatches("app/server/src/db/migrations.ts", "app/server/src/db/migrations.ts"));
  assert.ok(maskMatches("app/server/src/db", "app/server/src/db/migrations.ts"));
  assert.ok(maskMatches("app/server/src/db/migrations.ts", "app/server/src/db"));
  assert.ok(maskMatches("app/server/test/*.test.ts", "app/server/test/db-kb.test.ts"));
  assert.ok(maskMatches("app/**/migrations.ts", "app/server/src/db/migrations.ts"));
  assert.ok(maskMatches("app/server/src/db/**", "app/server/src/db/kb.ts"));
  assert.ok(maskMatches("app/server/src/db/*.ts", "app/server"), "scope — папка, в которой маска");
  assert.ok(!maskMatches("app/server/src/db/migrations.ts", "app/server/src/db/migrations.tsx"));
  assert.ok(!maskMatches("app/server/test/*.test.ts", "app/server/test/sub/a.test.ts"));
  assert.ok(!maskMatches("app/web/**", "app/server/src/db/kb.ts"));
});

test("ответ модели: урок, повтор, «нечего», мусор", () => {
  assert.deepEqual(parseLessonAnswer('Готово:\n```json\n{"lesson": "Урок", "paths": ["a.ts"], "same": null}\n```'), {
    skip: false,
    text: "Урок",
    masks: ["a.ts"],
    same: null,
  });
  assert.deepEqual(parseLessonAnswer('{"lesson": "", "paths": [], "same": 2}'), { skip: false, text: "", masks: [], same: 2 });
  assert.deepEqual(parseLessonAnswer('{"lesson": null}'), { skip: true });
  assert.equal(parseLessonAnswer("не знаю"), null);
  assert.equal(parseLessonAnswer('{"lesson": "без путей"}'), null);
});

test("запись: первая — создаёт «Уроки», повтор — счётчик, неверный номер повтора — новая строка", () => {
  const s = setup();
  assert.deepEqual(listLessons(s.db, s.pid), []);
  const a = recordLesson(s.db, s.pid, { text: "Миграции — в конец · не правь выпущенные", masks: ["./app/db/", "app/db"], task: ID });
  assert.equal(a.repeated, false);
  assert.deepEqual(a.lesson, { text: "Миграции — в конец — не правь выпущенные", masks: ["app/db"], task: ID, count: 1 });
  const page = findLessonsPage(s.db, s.pid)!;
  assert.equal(page.title, LESSONS_TITLE);
  assert.ok(page.body.includes(`[[${ID}]]`));
  const b = recordLesson(s.db, s.pid, { text: "", masks: [], task: ID2, same: 1 });
  assert.equal(b.repeated, true);
  assert.equal(b.lesson.count, 2);
  assert.equal(b.lesson.task, ID, "ссылка — на задачу, где урок записан впервые");
  recordLesson(s.db, s.pid, { text: "Другой урок", masks: ["web"], task: ID2, same: 7 });
  assert.deepEqual(
    parseLessons(findLessonsPage(s.db, s.pid)!.body).map((l) => [l.text, l.count]),
    [
      ["Миграции — в конец — не правь выпущенные", 2],
      ["Другой урок", 1],
    ],
  );
  assert.throws(() => recordLesson(s.db, s.pid, { text: "  ", masks: ["a"], task: ID }));
});

test("уроки для scope: только пересекающиеся, частые первыми, не больше предела; пустой scope — ничего", () => {
  const s = setup();
  recordLesson(s.db, s.pid, { text: "редкий", masks: ["app/server/src/db"], task: ID });
  recordLesson(s.db, s.pid, { text: "частый", masks: ["app/server/**/*.ts"], task: ID });
  recordLesson(s.db, s.pid, { text: "сайт", masks: ["app/web"], task: ID });
  recordLesson(s.db, s.pid, { text: "", masks: [], task: ID2, same: 2 });
  const got = lessonsForScope(s.db, s.pid, ["app/server/src/db/kb.ts"]);
  assert.deepEqual(got.map((l) => l.text), ["частый", "редкий"]);
  assert.deepEqual(lessonsForScope(s.db, s.pid, ["app/server/src/db/kb.ts"], 1).map((l) => l.text), ["частый"]);
  assert.deepEqual(lessonsForScope(s.db, s.pid, []), []);
  assert.deepEqual(lessonsForScope(s.db, s.pid, ["docs/README.md"]), []);
});

test("возврат → урок на странице «Уроки» с масками и ссылкой; повтор другой задачи → счётчик; расход — как запуск задачи", async () => {
  const s = setup();
  await s.returned(ID, "миграцию вставили в середину списка");
  assert.ok(pendingReturn(getTaskDetail(s.db, s.pid, ID)!.events));
  const eng = scripted([
    '{"lesson": "Миграции добавляются только в конец migrations.ts", "paths": ["app/server/src/db/migrations.ts"], "same": null}',
    '{"lesson": "", "paths": [], "same": 1}',
  ]);
  const deps = { db: s.db, board: s.board, bus: s.bus, engines: { claude: eng } };

  assert.equal(await learnFromReturn(deps, s.job(ID)), "written");
  const page = findLessonsPage(s.db, s.pid)!;
  assert.equal(
    page.body.trim(),
    `- Миграции добавляются только в конец migrations.ts · пути: \`app/server/src/db/migrations.ts\` · [[${ID}]] · повторов: 1`,
  );
  const prompt = eng.jobs[0]!.prompt;
  assert.ok(prompt.includes("миграцию вставили в середину списка"), "причина возврата в задании");
  assert.ok(prompt.includes("app/server/src/db/migrations.ts"), "scope в задании");
  assert.equal(eng.jobs[0]!.model, "claude-haiku-5-5", "модель — по правилу «лёгкая»");
  assert.equal(eng.jobs[0]!.role, "lead");

  const runs = listRuns(s.db, { projectId: s.pid }).filter((r) => r.agent === LESSON_WHO);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.task_id, ID, "запуск урока — в расходе задачи");
  assert.equal(getTask(s.db, s.pid, ID)!.cost, 0.01);
  assert.ok(s.seen.some((e) => e.type === "kb.changed"));

  // возврат разобран: повторный вызов модель не зовёт
  assert.equal(await learnFromReturn(deps, s.job(ID)), "none");
  assert.equal(eng.jobs.length, 1);

  await s.returned(ID2, "опять миграция не в конце");
  assert.equal(await learnFromReturn(deps, s.job(ID2)), "repeated");
  assert.ok(eng.jobs[1]!.prompt.includes("1. Миграции добавляются только в конец"), "список уроков страницы — модели для сравнения");
  const lessons = listLessons(s.db, s.pid);
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0]!.count, 2);
});

test("без модели: поддельный движок или нет движка правила — урок не пишется, ошибки нет", async () => {
  const s = setup();
  await s.returned(ID, "нет теста");
  const base = { db: s.db, board: s.board, bus: s.bus };
  assert.equal(await learnFromReturn({ ...base, engines: { fake: createFakeAdapter() } }, s.job(ID)), "no_model");
  assert.equal(await learnFromReturn({ ...base, engines: { claude: createFakeAdapter() } }, s.job(ID)), "no_model");
  assert.equal(findLessonsPage(s.db, s.pid), undefined);
  assert.ok(pendingReturn(getTaskDetail(s.db, s.pid, ID)!.events), "возврат остаётся неразобранным");
});

test("ответ не JSON — заметка, страница не создаётся, возврат разобран; задачи без возврата — none", async () => {
  const s = setup();
  s.board.create(s.pid, CreateTaskSchema.parse({ id: ID2, title: "Без возврата" }));
  const eng = scripted(["не знаю"]);
  const deps = { db: s.db, board: s.board, bus: s.bus, engines: { claude: eng } };
  assert.equal(await learnFromReturn(deps, s.job(ID2)), "none");
  await s.returned(ID, "плохо");
  assert.equal(await learnFromReturn(deps, s.job(ID)), "failed");
  assert.equal(findLessonsPage(s.db, s.pid), undefined);
  assert.equal(pendingReturn(getTaskDetail(s.db, s.pid, ID)!.events), null);
  assert.ok(getTaskDetail(s.db, s.pid, ID)!.events.some((e) => e.who === LESSON_WHO && e.text.startsWith("урок не записан")));
});
