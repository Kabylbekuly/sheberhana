import { test } from "node:test";
import assert from "node:assert/strict";
import type { Project, Task } from "@sheberhana/shared";
import { parseTaskFile, taskFieldsFromFile } from "../src/core/taskfile.ts";
import { boardDigest, disjointBlock, epicBlock, leadPrompt, nextSprint, quickTaskPrompt, swarmBlock, taskTemplate, wideBlock } from "../src/planning/prompt.ts";

const task = (id: string, sprint: number, scope: string[] = []): Task =>
  ({ id, title: `Заголовок ${id}`, status: "todo", sprint, scope, depends_on: [] }) as unknown as Task;

const project = (over: Partial<Project> = {}): Project =>
  ({ name: "Демо", path: "/repo/demo", main_branch: "main", check: "npm test", conflict_zones: ["package-lock.json", "router.ts"], ...over }) as Project;

test("taskTemplate разбирается parseTaskFile", () => {
  const p = parseTaskFile(taskTemplate({ sprint: 4, check: "npm test" }));
  const f = taskFieldsFromFile(p.fields);
  assert.equal(f.id, "SPR-4-AREA-VERB_OBJECT");
  assert.ok(f.title);
  assert.equal(f.check, "npm test");
  assert.equal(f.complexity, "normal");
  assert.equal(f.priority, "P2");
  assert.match(p.body, /## Цель/);
  assert.match(p.body, /## Итог/);
});

test("boardDigest: порядок по ID, задача без scope, архивные", () => {
  const out = boardDigest([task("SPR-1-B-X", 1, ["a.ts", "b.ts"]), { ...task("SPR-1-A-Y", 1), status: "old" } as Task]);
  const lines = out.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^- SPR-1-A-Y · old · Заголовок SPR-1-A-Y · scope: —$/);
  assert.match(lines[1]!, /scope: a\.ts, b\.ts$/);
});

test("boardDigest: пустой список", () => {
  assert.match(boardDigest([]), /Задач в проекте пока нет\./);
});

test("nextSprint", () => {
  assert.equal(nextSprint([]), 1);
  assert.equal(nextSprint([{ sprint: 3 }, { sprint: 7 }, { sprint: 2 }]), 8);
});

test("leadPrompt: подстановки и ключевые слова", () => {
  const s = leadPrompt({ goal: "Сделать X", project: project(), planDir: "/plans/p1", sprint: 5 });
  for (const w of ["Сделать X", "/repo/demo", "Демо", "/plans/p1/BOARD.md", "SPR-5-", "SUMMARY.md", "QUESTIONS.md", "TEMPLATE.md", "complexity", "файлы проекта не меняешь", "npm test", "package-lock.json, router.ts"]) {
    assert.ok(s.includes(w), w);
  }
  assert.ok(!s.includes("<planDir>") && !s.includes("<goal>"));
});

test("leadPrompt: работа больше одной задачи — родитель и подзадачи, плоский список отклоняется", () => {
  const s = leadPrompt({ goal: "Сделать X", project: project(), planDir: "/plans/p1", sprint: 5 });
  assert.ok(s.includes(epicBlock()));
  for (const w of ["БОЛЬШАЯ ЗАДАЧА", "плоский список из нескольких задач без родителя сервис отклонит", "`parent: <ID родителя>`", "линзы, полная проверка и слияние в основную ветку — один раз, у родителя", "parent — только у подзадач"]) {
    assert.ok(s.includes(w), w);
  }
});

test("leadPrompt: база знаний — выгрузка, правила, папка предложений", () => {
  const base = { goal: "g", project: project(), planDir: "/plans/p1", sprint: 2 };
  const s = leadPrompt({ ...base, kb: { dir: "/plans/p1/knowledge", toc: "- [Требования](page-1.md)" }, kbOutDir: "/plans/p1/kb" });
  for (const w of [
    "БАЗА ЗНАНИЙ ПРОЕКТА",
    "/plans/p1/knowledge/INDEX.md",
    "только чтение",
    "- [Требования](page-1.md)",
    "«Требования» и «Решения»",
    "[[Заголовок страницы]]",
    "QUESTIONS.md",
    "/plans/p1/kb",
    "page-<id>.md",
    "без строки page",
  ]) {
    assert.ok(s.includes(w), w);
  }
  const empty = leadPrompt({ ...base, kb: null, kbOutDir: "/plans/p1/kb" });
  assert.match(empty, /БАЗА ЗНАНИЙ ПРОЕКТА пуста/);
  assert.ok(empty.includes("/plans/p1/kb/<имя>.md"));
  assert.ok(!empty.includes("knowledge"));

  // без kb — прежний текст, ни слова о базе знаний
  const old = leadPrompt(base);
  assert.ok(!old.includes("БАЗА ЗНАНИЙ"));
  assert.ok(!old.includes("\n\n\nПотом"));
  assert.match(old, /папку docs, если они есть, — там правила и уроки проекта\.\nПотом изучи/);
});

test("taskTemplate с parent: пустая строка parent, файл разбирается как главная задача", () => {
  const text = taskTemplate({ sprint: 4, check: "npm test", parent: true });
  const p = parseTaskFile(text);
  assert.equal(p.fields.parent, "");
  assert.ok(!taskTemplate({ sprint: 4, check: "npm test" }).includes("parent:"));
});

test("quickTaskPrompt: текст владельца, одна главная задача, подзадачи с parent, SUMMARY и QUESTIONS", () => {
  const s = quickTaskPrompt({ text: "Добавить тёмную тему.\nКнопка в шапке.", project: project(), planDir: "/plans/p7", sprint: 3 });
  for (const w of [
    "Добавить тёмную тему.\nКнопка в шапке.",
    "Ровно ОДНУ главную задачу",
    "2–8 подзадач",
    "parent: <ID главной задачи>",
    "смысл текста владельца не меняй",
    "просит одно — не добавляй другое",
    "/plans/p7/BOARD.md",
    "/plans/p7/TEMPLATE.md",
    "/plans/p7/SUMMARY.md",
    "/plans/p7/QUESTIONS.md",
    "что ты добавил и изменил по сравнению с текстом владельца",
    "SPR-3-",
    "критерии готовности",
    "scope",
    "complexity",
    "depends_on",
    "файлы проекта не меняешь",
    "package-lock.json, router.ts",
  ]) {
    assert.ok(s.includes(w), w);
  }
  assert.ok(!s.includes("ТВОЯ ИНСТРУКЦИЯ"));
  assert.ok(!s.includes("БАЗА ЗНАНИЙ"));

  const withRole = quickTaskPrompt({
    text: "t",
    project: project(),
    planDir: "/p",
    sprint: 1,
    instruction: "  Ты техлид.\n\nПиши коротко.  ",
    kb: null,
    kbOutDir: "/p/kb",
  });
  assert.match(withRole, /ТВОЯ ИНСТРУКЦИЯ:\nТы техлид\.\n\nПиши коротко\.\n/);
  assert.match(withRole, /БАЗА ЗНАНИЙ ПРОЕКТА пуста/);
});

test("правила параллельности: в задании lead, быстрой задачи и роя; append_only проекта перечислены", () => {
  const rules = [
    "задачи одного плана не должны пересекаться по scope, кроме путей append_only проекта",
    "новая миграция — новый файл в `app/server/src/db/migrations/` (см. README там), не правка migrations.ts",
    "новый маршрут API, инструмент MCP или страница сайта — новый файл в своей папке",
    "общую подготовку (схема, общий тип) — отдельной первой задачей, остальные зависят от неё",
  ];
  const ao = project({ append_only: ["app/shared/src/index.ts"] });
  const lead = leadPrompt({ goal: "g", project: ao, planDir: "/p", sprint: 1 });
  const quick = quickTaskPrompt({ text: "t", project: ao, planDir: "/p", sprint: 1 });
  const swarm = quickTaskPrompt({ text: "t", project: ao, planDir: "/p", sprint: 1, parallel: 3 });
  for (const s of [lead, quick, swarm, swarmBlock(3)]) {
    for (const r of rules) assert.ok(s.includes(r), r);
    assert.equal(s.split("ПАРАЛЛЕЛЬНОСТЬ:").length, 2, "блок один раз");
  }
  for (const s of [lead, quick, swarm]) assert.ok(s.includes("их дописывают параллельно: `app/shared/src/index.ts`"));
  assert.ok(leadPrompt({ goal: "g", project: project({ append_only: [] }), planDir: "/p", sprint: 1 }).includes("у проекта таких нет"));
  // задание оркестра зовёт swarmBlock без списка — без перечня путей
  assert.ok(!swarmBlock(3).includes("их дописывают"));
  assert.ok(disjointBlock().includes("параллельно"));
});

test("правило «вширь»: в задании lead и быстрой задачи без роя; текст роя не изменился", () => {
  const base = { project: project({ append_only: [] }), planDir: "/p", sprint: 1 };
  const quick = quickTaskPrompt({ ...base, text: "t" });
  const lead = leadPrompt({ ...base, goal: "g" });
  for (const s of [quick, lead]) {
    assert.ok(s.includes(wideBlock()));
    for (const w of [
      "ВШИРЬ",
      "первой — маленькая подзадача-контракт",
      "типы и схемы в shared, заглушки API",
      "сервер, сайт, тесты, документы — параллельно",
      "depends_on между частями — только когда без него никак",
      "цепочка длиннее «контракт → часть» — только с объяснением в заметке",
    ]) {
      assert.ok(s.includes(w), w);
    }
  }
  // рой: правила роя на месте, блок «вширь» не добавлен, swarmBlock прежний
  const swarm = quickTaskPrompt({ ...base, text: "t", parallel: 3 });
  assert.ok(swarm.includes(swarmBlock(3, [])));
  assert.ok(!swarm.includes("ВШИРЬ"));
  assert.ok(!swarmBlock(3).includes("ВШИРЬ"));
  assert.ok(swarm.includes("цепочек длиннее двух нет: контракт → часть, и всё"));
  assert.ok(!wideBlock().includes("ПАРАЛЛЕЛЬНОСТЬ:"));
});

test("leadPrompt: пустые check и conflict_zones", () => {
  const s = leadPrompt({ goal: "g", project: project({ check: "", conflict_zones: [] }), planDir: "/p", sprint: 1 });
  assert.match(s, /по умолчанию: не задана\./);
  assert.match(s, /не заданы — определи сам: файлы блокировок пакетов/);
});

test("правило SHARED-контракта и явной WEB → SERVER есть в обычном и быстром промпте", () => {
  const lead = leadPrompt({ goal: "g", project: project(), planDir: "/p", sprint: 1 });
  const quick = quickTaskPrompt({ text: "t", project: project(), planDir: "/p", sprint: 1 });
  for (const s of [lead, quick, wideBlock()]) {
    assert.match(s, /WEB или SERVER зависит от SHARED-подзадач своего эпика/);
    assert.match(s, /WEB зависит от SERVER явно/);
    assert.match(s, /автоматически такую связь сервис не добавляет/);
  }
});
