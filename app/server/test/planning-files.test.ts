import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateTaskSchema } from "@sheberhana/shared";
import { RESERVED_FILES, parsePlanTask, readPlanDir } from "../src/planning/files.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "sheberhana-plan-"));
}

const BODY = `## Цель
Сделать хорошо.

## Критерии готовности
- [ ] работает`;

function file(head: Record<string, string>, body = BODY): string {
  const lines = Object.entries(head).map(([k, v]) => (v === "" ? `${k}:` : `${k}: ${v}`));
  return ["---", ...lines, "---", "", "# заголовок", "", body, "", "## Журнал", "- 2026-11-25 10:00 · lead · создана", ""].join("\n");
}

const GOOD = file({
  id: "SPR-1-SERVER-GOOD",
  title: "Хорошая задача",
  priority: "P1",
  status: "work",
  owner: "dev-9",
  branch: "task/other",
  created: "2026-01-01 00:00",
  scope: "app/a.ts, app/b/*",
  depends_on: "SPR-1-SERVER-BASE",
  check: "npm test",
  engine: "claude",
  model: "sonnet",
  complexity: "hard",
  max_turns: "50",
});

test("parsePlanTask: верный файл → данные черновика, лишние поля игнорируются", () => {
  const res = parsePlanTask("SPR-1-SERVER-GOOD.md", GOOD);
  assert.ok("data" in res);
  assert.deepEqual(res.data, {
    id: "SPR-1-SERVER-GOOD",
    title: "Хорошая задача",
    priority: "P1",
    draft: true,
    scope: ["app/a.ts", "app/b/*"],
    depends_on: ["SPR-1-SERVER-BASE"],
    body: BODY,
    check: "npm test",
    engine: "claude",
    model: "sonnet",
    complexity: "hard",
    max_turns: 50,
  });
  assert.ok(CreateTaskSchema.safeParse(res.data).success);
});

test("parsePlanTask: необязательные поля не появляются, priority по умолчанию P2, id из имени файла", () => {
  const res = parsePlanTask("SPR-2-WEB-MIN.md", file({ title: "Минимум", complexity: "чудо", scope: "" }));
  assert.ok("data" in res);
  assert.deepEqual(res.data, {
    id: "SPR-2-WEB-MIN",
    title: "Минимум",
    priority: "P2",
    draft: true,
    scope: [],
    depends_on: [],
    body: BODY,
  });
});

test("parsePlanTask: ошибки", () => {
  const err = (name: string, text: string): string => {
    const r = parsePlanTask(name, text);
    assert.ok("error" in r, `ожидалась ошибка для ${name}`);
    return r.error;
  };
  assert.match(err("SPR-1-A-X.md", BODY), /шапк/);
  assert.match(err("SPR-1-A-X.md", "---\ntitle: x\n" + BODY), /шапк/);
  assert.match(err("bad.md", file({ title: "x" })), /неверный ID «bad»/);
  assert.match(err("x.md", file({ id: "spr-1-a", title: "x" })), /неверный ID/);
  assert.match(err("SPR-1-A-X.md", file({ title: "  " })), /title/);
  assert.match(err("SPR-1-A-X.md", file({ title: "x", priority: "P9" })), /priority «P9»/);
  assert.match(err("SPR-1-A-X.md", file({ title: "x" }, "## Описание\nтекст")), /## Цель/);
});

test("parsePlanTask: parent подзадачи → parent_id; пустой parent — главная задача", () => {
  const sub = parsePlanTask("SPR-2-WEB-PART.md", file({ title: "Часть", parent: " SPR-2-WEB-MAIN " }));
  assert.ok("data" in sub);
  assert.equal(sub.data.parent_id, "SPR-2-WEB-MAIN");
  assert.ok(CreateTaskSchema.safeParse(sub.data).success);
  const alias = parsePlanTask("SPR-2-WEB-PART.md", file({ title: "Часть", parent_id: "SPR-2-WEB-MAIN" }));
  assert.ok("data" in alias);
  assert.equal(alias.data.parent_id, "SPR-2-WEB-MAIN");
  const main = parsePlanTask("SPR-2-WEB-MAIN.md", file({ title: "Главная", parent: "" }));
  assert.ok("data" in main);
  assert.ok(!("parent_id" in main.data));

  const bad = parsePlanTask("SPR-2-WEB-PART.md", file({ title: "Часть", parent: "главная" }));
  assert.ok("error" in bad);
  assert.match(bad.error, /неверный parent «главная»/);
  const self = parsePlanTask("SPR-2-WEB-PART.md", file({ title: "Часть", parent: "SPR-2-WEB-PART" }));
  assert.ok("error" in self);
  assert.match(self.error, /parent указывает на саму задачу/);
});

test("readPlanDir: разбирает папку, кривые файлы — в errors", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "SPR-1-SERVER-GOOD.md"), GOOD);
  writeFileSync(join(dir, "SPR-1-SERVER-B.md"), file({ title: "Б" }));
  writeFileSync(join(dir, "a-noheader.md"), "просто текст");
  writeFileSync(join(dir, "bad-id.md"), file({ title: "плохой" }));
  writeFileSync(join(dir, "c-nogoal.md"), file({ id: "SPR-1-SERVER-C", title: "c" }, "текст"));
  writeFileSync(join(dir, "z-dup.md"), file({ id: "SPR-1-SERVER-GOOD", title: "дубль" }));
  writeFileSync(join(dir, "big.md"), file({ id: "SPR-1-SERVER-BIG", title: "big" }) + "x".repeat(1024 * 1024 + 1));
  writeFileSync(join(dir, "notes.txt"), "посторонний");
  writeFileSync(join(dir, "SUMMARY.md"), "итог lead");
  writeFileSync(join(dir, "QUESTIONS.md"), "вопрос?");
  writeFileSync(join(dir, "BOARD.md"), "доска");
  writeFileSync(join(dir, "TEMPLATE.md"), file({ id: "SPR-1-SERVER-TPL", title: "шаблон" }));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "SPR-1-SERVER-DEEP.md"), file({ title: "глубоко" }));

  const res = await readPlanDir(dir);
  assert.deepEqual(res.tasks.map((t) => [t.file, t.data.id]), [
    ["SPR-1-SERVER-B.md", "SPR-1-SERVER-B"],
    ["SPR-1-SERVER-GOOD.md", "SPR-1-SERVER-GOOD"],
  ]);
  assert.deepEqual(res.errors.map((e) => e.file), ["a-noheader.md", "bad-id.md", "big.md", "c-nogoal.md", "z-dup.md"]);
  for (const e of res.errors) assert.ok(e.text.length > 0);
  assert.match(res.errors.find((e) => e.file === "big.md")!.text, /1 МБ/);
  assert.match(res.errors.find((e) => e.file === "z-dup.md")!.text, /SPR-1-SERVER-GOOD.*SPR-1-SERVER-GOOD\.md/);
  assert.equal(res.summary, "итог lead");
  assert.equal(res.questions, "вопрос?");
  assert.deepEqual(RESERVED_FILES, ["SUMMARY.md", "QUESTIONS.md", "BOARD.md", "TEMPLATE.md"]);
});

test("readPlanDir: без SUMMARY/QUESTIONS — пустые строки", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "SPR-1-SERVER-B.md"), file({ title: "Б" }));
  const res = await readPlanDir(dir);
  assert.equal(res.tasks.length, 1);
  assert.equal(res.summary, "");
  assert.equal(res.questions, "");
});

test("readPlanDir: нет папки — всё пусто без исключения", async () => {
  const res = await readPlanDir(join(tmp(), "нет-такой"));
  assert.deepEqual(res, { tasks: [], errors: [], summary: "", questions: "" });
});
