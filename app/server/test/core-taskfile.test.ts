import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task, TaskEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { lessonsForScope, recordLesson } from "../src/kb/lessons.ts";
import { DEFAULT_BODY, dodMissing, withDod, parseTaskFile, renderTaskFile, taskFieldsFromFile } from "../src/core/taskfile.ts";
import { reportOk } from "../src/core/review.ts";

function task(over: Partial<Task> = {}): Task {
  return {
    id: "SPR-3-SERVER-A",
    project_id: 1,
    title: "Заголовок",
    sprint: 3,
    area: "SERVER",
    priority: "P1",
    status: "work",
    branch: "task/SPR-3-SERVER-A",
    scope: ["a/b.ts", "c/d.ts"],
    depends_on: ["SPR-3-SHARED-X"],
    check: "npm test && npm run typecheck",
    cost: 1.5,
    tokens: 1234,
    returns: 1,
    max_turns: 40,
    engine: "claude",
    model: "sonnet",
    owner: "dev-3",
    hold_reason: "",
    merged: "abc123",
    reviewer: "rev-1",
    created: "2026-11-24 23:33",
    updated: "2026-11-25 00:30",
    ...over,
  };
}

function ev(time: string, who: string, text: string, id = 1): TaskEvent {
  return { id, task_id: "SPR-3-SERVER-A", time, who, text };
}

const events = [ev("2026-11-24 23:33", "lead", "создана"), ev("2026-11-25 00:30", "dev-3", "a · b · c", 2)];

test("English and mixed task files retain their body and pass completion review", () => {
  for (const criteria of ["Done when", "Acceptance criteria", "Definition of done", "Критерии готовности"]) {
    for (const summary of ["Summary", "Result"]) {
      const body = `## gOaL\nShip it.\n\n## ${criteria}\n- [x] tested\n\n## ${summary}\nShipped.`;
      const parsed = parseTaskFile(renderTaskFile(task(), body, events));
      assert.equal(parsed.body, body);
      assert.equal(reportOk(parsed.body), true);
      assert.deepEqual(dodMissing(parsed.body, ["tested", "missing"]), ["missing"]);
      assert.equal(parsed.events.length, events.length);
    }
  }
});

test("DoD uses English aliases, keeps existing sections and inserts before either result alias", () => {
  for (const heading of ["DONE WHEN", "acceptance criteria", "Definition of done"]) {
    const body = `## Goal\nShip.\n\n## ${heading}\n- [x] existing\n- [ ]\n\n## Summary\nDone.`;
    const updated = withDod(body, ["existing", "new"]);
    assert.equal(updated, body.replace("- [ ]\n", "- [ ] new\n"));
    assert.equal(withDod(updated, ["existing", "new"]), updated);
    assert.deepEqual(dodMissing(updated, ["existing", "new"]), ["new"]);
  }
  for (const summary of ["Summary", "RESULT"]) {
    assert.equal(withDod(`## Goal\nShip.\n\n## ${summary}\nDone.`, ["tested"]),
      `## Goal\nShip.\n\n## Done when\n- [ ] tested\n\n## ${summary}\nDone.`);
  }
  assert.equal(withDod("## Goal\nShip.", ["tested"]), "## Goal\nShip.\n\n## Done when\n- [ ] tested");
  assert.equal(withDod("## ЦЕЛЬ\nЦ.\n\n## ИТОГ\nДа.", ["тест"]),
    "## ЦЕЛЬ\nЦ.\n\n## Критерии готовности\n- [ ] тест\n\n## ИТОГ\nДа.");
});

test("круг: render → parse возвращает body, события и поля", () => {
  const t = task();
  const p = parseTaskFile(renderTaskFile(t, DEFAULT_BODY, events));
  assert.equal(p.body, DEFAULT_BODY);
  assert.deepEqual(p.events, events.map(({ time, who, text }) => ({ time, who, text })));
  assert.equal(p.fields.id, t.id);
  assert.equal(p.fields.scope, "a/b.ts, c/d.ts");
  assert.equal(p.fields.cost, "1.50");
  assert.equal(p.fields.owner, "dev-3");
  assert.equal(p.fields.hold_reason, "");
  assert.deepEqual(taskFieldsFromFile(p.fields), {
    id: t.id,
    title: t.title,
    sprint: 3,
    area: "SERVER",
    priority: "P1",
    status: "work",
    branch: t.branch,
    scope: t.scope,
    depends_on: t.depends_on,
    check: t.check,
    engine: "claude",
    model: "sonnet",
    owner: "dev-3",
    created: t.created,
    updated: t.updated,
    cost: 1.5,
    tokens: 1234,
    merged: "abc123",
    reviewer: "rev-1",
    returns: 1,
    max_turns: 40,
  });
});

const LEGACY = `---
id: SPR-1-WEB-X
title: Что-то: с двоеточием
sprint: 1
area: WEB
priority: P2
status: done
owner: dev-1
branch: task/SPR-1-WEB-X
scope: web/a.ts, web/b.ts
depends_on:
check: true
engine: claude
model: opus
hold_reason:
created: 2026-11-01 10:00
updated: 2026-11-02 11:00
cost: 0.42
tokens: 5000
merged: deadbeef
---

# SPR-1-WEB-X — Что-то: с двоеточием

## Цель
Цель.

## Итог
Сделано.

## Журнал
- 2026-11-01 10:00 · lead · создана
- 2026-11-02 11:00 · dev-1 · шаг · с точкой · внутри
`;

test("файл прежнего формата разбирается", () => {
  const p = parseTaskFile(LEGACY);
  assert.equal(p.fields.title, "Что-то: с двоеточием");
  assert.equal(p.fields.cost, "0.42");
  assert.equal(p.fields.merged, "deadbeef");
  assert.equal(p.body, "## Цель\nЦель.\n\n## Итог\nСделано.");
  assert.deepEqual(p.events, [
    { time: "2026-11-01 10:00", who: "lead", text: "создана" },
    { time: "2026-11-02 11:00", who: "dev-1", text: "шаг · с точкой · внутри" },
  ]);
  const f = taskFieldsFromFile(p.fields);
  assert.equal(f.cost, 0.42);
  assert.equal(f.tokens, 5000);
  assert.deepEqual(f.depends_on, []);
  assert.deepEqual(f.scope, ["web/a.ts", "web/b.ts"]);
});

test("правка Итога и отметок меняет только body", () => {
  const text = renderTaskFile(task(), DEFAULT_BODY, events);
  const edited = text
    .replace("## Критерии готовности\n- [ ]", "## Критерии готовности\n- [x]")
    .replace(/(## Итог\n)<!--.*-->/, "$1Сделано.");
  assert.notEqual(edited, text);
  const a = parseTaskFile(text);
  const b = parseTaskFile(edited);
  assert.notEqual(b.body, a.body);
  assert.match(b.body, /- \[x\]/);
  assert.match(b.body, /Сделано\./);
  assert.deepEqual(b.fields, a.fields);
  assert.deepEqual(b.events, a.events);
});

test("файл подзадачи называет родителя, файл родителя — список подзадач со статусами", () => {
  const child = renderTaskFile(task({ parent_id: "SPR-3-SERVER-P" }), DEFAULT_BODY, [], {
    parent: { id: "SPR-3-SERVER-P", title: "Большая" },
  });
  assert.match(child, /^parent_id: SPR-3-SERVER-P$/m);
  assert.match(child, /^Подзадача: SPR-3-SERVER-P — Большая$/m);
  const parent = renderTaskFile(task(), DEFAULT_BODY, [], {
    children: [
      { id: "SPR-3-SERVER-C1", title: "Первая", status: "done" },
      { id: "SPR-3-SERVER-C2", title: "Вторая", status: "new" },
    ],
  });
  assert.match(parent, /^## Подзадачи\n- SPR-3-SERVER-C1 — Первая \(done\)\n- SPR-3-SERVER-C2 — Вторая \(new\)$/m);
  assert.ok(parseTaskFile(parent).body.startsWith("## Цель"));
  assert.equal(renderTaskFile(task(), DEFAULT_BODY, []), renderTaskFile(task(), DEFAULT_BODY, [], {}));
});

test("пустой owner выводится как «owner:»", () => {
  const t = task({ owner: undefined, cost: 0, tokens: 0, returns: 0, max_turns: undefined, merged: undefined, reviewer: undefined });
  const text = renderTaskFile(t, DEFAULT_BODY, []);
  assert.ok(text.split("\n").includes("owner:"));
  assert.ok(!/^(cost|tokens|merged|reviewer|returns|max_turns):/m.test(text));
});

// Образец файла новой задачи, зафиксированный с вывода прежнего `sheber new` (kit/sheber): формат шапки и разделов не меняется.
const NEW_TASK_SAMPLE = `---
id: SPR-3-SERVER-ZZ
title: Заголовок
sprint: 3
area: SERVER
priority: P2
status: new
owner:
branch: task/SPR-3-SERVER-ZZ
scope:
depends_on:
check:
engine:
model:
hold_reason:
created: X
updated: X
---

# SPR-3-SERVER-ZZ — Заголовок

## Цель
<!-- Одно-два предложения: что изменится для пользователя и зачем. -->

## Контекст
<!-- Где это в коде, ссылки на макеты/экраны/эндпоинты, что уже известно. -->

## Что сделать
- [ ]

## Критерии готовности
- [ ]

## Как проверить
<!-- Автоматическая проверка — в поле check наверху: одна строка команд, sheber done запускает её сам.
     Здесь — то, что командой не проверить: ручные шаги, что посмотреть глазами. -->

## Итог
<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->

## Журнал
`;

test("файл новой задачи совпадает с зафиксированным образцом", () => {
  const t = task({
    id: "SPR-3-SERVER-ZZ",
    branch: "task/SPR-3-SERVER-ZZ",
    priority: "P2",
    status: "new",
    owner: undefined,
    scope: [],
    depends_on: [],
    check: "",
    engine: "",
    model: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    max_turns: undefined,
    merged: undefined,
    reviewer: undefined,
  });
  const norm = (s: string) => s.replace(/^(created|updated): .*$/gm, "$1: X").split("\n");
  const realLines = norm(NEW_TASK_SAMPLE);
  const mine = norm(renderTaskFile(t, DEFAULT_BODY, []));
  const end = realLines.indexOf("## Журнал");
  assert.deepEqual(mine.slice(0, end + 1), realLines.slice(0, end + 1));
});

test("complexity: без поля шапка не меняется; с полем — строка после max_turns", () => {
  const without = renderTaskFile(task({ max_turns: undefined }), DEFAULT_BODY, events);
  assert.ok(!/^complexity:/m.test(without));
  const withIt = renderTaskFile(task({ max_turns: 40, complexity: "hard" }), DEFAULT_BODY, events);
  const head = withIt.split("\n");
  const i = head.indexOf("max_turns: 40");
  assert.equal(head[i + 1], "complexity: hard");
  assert.equal(head[i + 2], "---");
});

test("complexity: разбор только допустимых значений", () => {
  assert.equal(taskFieldsFromFile({ complexity: "hard" }).complexity, "hard");
  assert.equal(taskFieldsFromFile({ complexity: "  easy  " }).complexity, "easy");
  assert.ok(!("complexity" in taskFieldsFromFile({ complexity: "" })));
  assert.ok(!("complexity" in taskFieldsFromFile({ complexity: "   " })));
  assert.ok(!("complexity" in taskFieldsFromFile({ complexity: "огромная" })));
  assert.ok(!("complexity" in taskFieldsFromFile({})));
});

test("complexity: круг «выгрузил → разобрал» сохраняет сложность", () => {
  const p = parseTaskFile(renderTaskFile(task({ complexity: "normal" }), DEFAULT_BODY, events));
  assert.equal(p.fields.complexity, "normal");
  assert.equal(taskFieldsFromFile(p.fields).complexity, "normal");
});

test("многострочная запись журнала: продолжения с отступом, разбор не ломается", () => {
  const multi = ev("2026-11-26 21:00", "owner", "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь\n- a.ts:3 — нет проверки\n## Журнал", 3);
  const file = renderTaskFile(task(), DEFAULT_BODY, [...events, multi, ev("2026-11-26 21:01", "sheber", "после", 4)]);
  assert.ok(
    file.includes(
      "- 2026-11-26 21:00 · owner · ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь\n  - a.ts:3 — нет проверки\n  ## Журнал\n- 2026-11-26 21:01 · sheber · после\n",
    ),
    file,
  );
  const parsed = parseTaskFile(file);
  assert.equal(parsed.body, DEFAULT_BODY);
  assert.deepEqual(
    parsed.events.map((e) => e.text),
    ["создана", "a · b · c", "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь", "после"],
  );
});

test("«Итог» после «Журнала» попадает в тело, reportOk его видит, события не задеты", () => {
  const file =
    "---\nid: X-1\n---\n\n# X-1\n\n## Цель\nц\n\n## Критерии готовности\n- [x] а\n\n## Журнал\n- 2026-11-29 12:00 · lead · создана\n- 2026-11-29 12:01 · sheber · взята\n\n## Итог\nСделано всё.\n";
  const p = parseTaskFile(file);
  assert.ok(p.body.endsWith("## Итог\nСделано всё."), p.body);
  assert.ok(p.body.includes("## Критерии готовности\n- [x] а"));
  assert.equal(reportOk(p.body), true);
  assert.deepEqual(p.events.map((e) => e.text), ["создана", "взята"]);
});

test("без разделов после журнала тело не меняется", () => {
  const p = parseTaskFile(renderTaskFile(task(), DEFAULT_BODY, events));
  assert.equal(p.body, DEFAULT_BODY);
});

test("задание: уроки с пересекающимся scope — раздел «Уроки по этим файлам» до «Цели», с непересекающимся — нет; в тело не попадают", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-29 10:00").id;
  recordLesson(db, pid, { text: "Миграции — только в конец", masks: ["a/**"], task: "SPR-1-SERVER-X" });
  recordLesson(db, pid, { text: "", masks: [], task: "SPR-2-SERVER-Y", same: 1 });

  const near = task({ scope: ["a/b.ts"] });
  const withLessons = renderTaskFile(near, DEFAULT_BODY, events, { lessons: lessonsForScope(db, pid, near.scope) });
  assert.ok(withLessons.includes("## Уроки по этим файлам\n"));
  assert.ok(withLessons.includes("- Миграции — только в конец (a/**; повторов: 2)"));
  assert.ok(withLessons.indexOf("## Уроки по этим файлам") < withLessons.indexOf("## Цель"));
  assert.equal(parseTaskFile(withLessons).body, DEFAULT_BODY, "уроки не оседают в описании задачи");

  const far = task({ scope: ["web/x.tsx"] });
  const without = renderTaskFile(far, DEFAULT_BODY, events, { lessons: lessonsForScope(db, pid, far.scope) });
  assert.ok(!without.includes("Уроки по этим файлам"));
  assert.equal(without, renderTaskFile(far, DEFAULT_BODY, events), "без уроков — файл как раньше");
});
