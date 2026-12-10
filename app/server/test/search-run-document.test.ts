import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RUN_DOC_BODY_MAX_BYTES,
  buildRunDoc,
  buildTaskDoc,
  clipBody,
  parseRunLog,
  redact,
} from "../src/search/run-document.ts";

const WT = "/home/u/proj-wt/SPR-9-X-DO_IT";
const run = { id: 7, started: "2026-01-02 10:00:00", finished: "2026-01-02 10:05:00", status: "ok", task_id: "SPR-9-X-DO_IT" };
const task = { id: "SPR-9-X-DO_IT", title: "Сделать штуку" };

function log(lines: string[]): string {
  return lines.join("\n") + "\n";
}

test("parseRunLog: события, \\n в тексте, битые строки пропускаются", () => {
  const ev = parseRunLog(
    log([
      "2026-01-02 10:00:00 start worker a · b",
      "мусор без времени",
      "2026-01-02 10:00:01 text первая\\nвторая",
      "2026-13",
      "2026-01-02 10:00:02 step Edit: x.ts",
    ]),
  );
  assert.deepEqual(
    ev.map((e) => [e.type, e.text]),
    [
      ["start", "worker a · b"],
      ["text", "первая\nвторая"],
      ["step", "Edit: x.ts"],
    ],
  );
  assert.deepEqual(parseRunLog(""), []);
});

test("buildRunDoc: файлы уникальные, относительные, внешние пути отброшены", () => {
  const doc = buildRunDoc({
    run,
    task,
    logText: log([
      `2026-01-02 10:00:01 step Read: ${WT}/app/a.ts`,
      `2026-01-02 10:00:02 step Edit: ${WT}/app/a.ts`,
      `2026-01-02 10:00:03 step Write: ${WT}/app/b.ts`,
      "2026-01-02 10:00:04 step Read: /home/u/proj-wt/.tasks/SPR-9-X-DO_IT.md",
      "2026-01-02 10:00:05 step Edit: rel/c.ts",
      "2026-01-02 10:00:06 step Bash: ls -la",
    ]),
  });
  assert.deepEqual(doc.files, ["app/a.ts", "app/b.ts", "rel/c.ts"]);
  assert.equal(doc.title, "Сделать штуку");
  assert.equal(doc.at, "2026-01-02 10:05:00");
  assert.equal(doc.kind, "run");
});

test("buildRunDoc: файлов не больше 30", () => {
  const lines = Array.from({ length: 45 }, (_, i) => `2026-01-02 10:00:00 step Edit: ${WT}/f${i}.ts`);
  const doc = buildRunDoc({ run, task, logText: log(lines) });
  assert.equal(doc.files.length, 30);
  assert.equal(doc.files[29], "f29.ts");
});

test("buildRunDoc: тело — сообщения и заметки, без вывода инструментов; итог из end", () => {
  const doc = buildRunDoc({
    run,
    task,
    logText: log([
      "2026-01-02 10:00:01 text Начинаю разбор",
      "2026-01-02 10:00:02 step Bash: cat HUGE_TOOL_OUTPUT_MARKER",
      '2026-01-02 10:00:03 step Bash: /x/.tasks/sheber note SPR-9-X-DO_IT auto-1 "готов парсер"',
      "2026-01-02 10:00:04 end ok, код 0 · 3 шагов",
    ]),
  });
  assert.equal(doc.body, "Начинаю разбор\nзаметка: готов парсер");
  assert.ok(!doc.body.includes("HUGE_TOOL_OUTPUT_MARKER"));
  assert.equal(doc.outcome, "ok, код 0 · 3 шагов");
});

test("buildRunDoc: без end итог — статус запуска, без задачи — заголовок по номеру", () => {
  const doc = buildRunDoc({ run: { id: 3, started: "2026-01-01 00:00:00", status: "failed" }, task: null, logText: "" });
  assert.equal(doc.outcome, "failed");
  assert.equal(doc.title, "Запуск 3");
  assert.equal(doc.at, "2026-01-01 00:00:00");
  assert.equal(doc.body, "");
});

test("токен из журнала в документ не попадает (тело, заметка, итог)", () => {
  const doc = buildRunDoc({
    run,
    task,
    logText: log([
      "2026-01-02 10:00:01 text заголовок Authorization: Bearer abc.DEF-123_xyz конец",
      "2026-01-02 10:00:02 text ключ sk-ant-api03-SECRETSECRET1234 тут",
      "2026-01-02 10:00:03 text url?token=hunter2value&x=1",
      '2026-01-02 10:00:04 step Bash: sheber note SPR-9-X-DO_IT a "API_KEY=topsecretvalue"',
      "2026-01-02 10:00:05 end error: Bearer endsecret999",
    ]),
  });
  const all = JSON.stringify(doc);
  for (const s of ["abc.DEF-123_xyz", "SECRETSECRET1234", "hunter2value", "topsecretvalue", "endsecret999"]) {
    assert.ok(!all.includes(s), s);
  }
  assert.ok(doc.body.includes("[скрыто]"));
  assert.ok(doc.body.includes("конец"), "окружающий текст остаётся");
});

test("redact: обычные слова не трогает", () => {
  assert.equal(redact("токен и task-1 и skip"), "токен и task-1 и skip");
  assert.equal(redact("token=abc"), "token=[скрыто]");
});

test("тело не больше 64 КБ: берётся начало и конец", () => {
  const big = Array.from({ length: 5000 }, (_, i) => `2026-01-02 10:00:00 text строка-${i} ${"я".repeat(30)}`);
  const doc = buildRunDoc({ run, task, logText: log(big) });
  assert.ok(Buffer.byteLength(doc.body) <= RUN_DOC_BODY_MAX_BYTES);
  assert.ok(Buffer.byteLength(doc.body) > RUN_DOC_BODY_MAX_BYTES - 8);
  assert.ok(doc.body.startsWith("строка-0 "));
  assert.ok(doc.body.endsWith("я".repeat(30)) && doc.body.includes("строка-4999"));
  assert.ok(doc.body.includes("середина пропущена"));
  assert.ok(!doc.body.includes("�"));
  assert.equal(clipBody("коротко"), "коротко");
});

test("buildTaskDoc: цель, итог, scope как файлы", () => {
  const doc = buildTaskDoc({
    title: "Задача",
    scope: ["app/a.ts", " app/b.ts "],
    updated: "2026-02-03 04:05",
    body: "## Цель\nСделать X\n\n## Итог\n" + "и".repeat(400) + "\n\n## Журнал\n- запись\n",
  });
  assert.equal(doc.kind, "task");
  assert.deepEqual(doc.files, ["app/a.ts", "app/b.ts"]);
  assert.equal(doc.outcome.length, 301);
  assert.ok(doc.outcome.endsWith("…"));
  assert.ok(doc.body.startsWith("Сделать X\n\nИтог: иии"));
  assert.ok(!doc.body.includes("запись"));
  assert.equal(doc.at, "2026-02-03 04:05");
});

test("buildTaskDoc: без «Итога» итог пуст, scope «-» не файл, токен скрыт", () => {
  const doc = buildTaskDoc({
    title: "T",
    scope: ["-"],
    updated: "2026-02-03 04:05",
    body: "## Цель\nпароль password=hunter2xx\n\n## Итог\n<!-- пусто -->\n",
  });
  assert.equal(doc.outcome, "");
  assert.deepEqual(doc.files, []);
  assert.ok(!doc.body.includes("hunter2xx"));
  assert.ok(!doc.body.includes("Итог:"));
});
