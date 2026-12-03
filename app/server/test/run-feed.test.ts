import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunFeedItemSchema, RunFeedSchema } from "@sheberhana/shared";
import { RUN_FEED_MAX_BYTES, RUN_FEED_MAX_ITEMS, parseRunFeed, readRunFeed, stepKind } from "../src/runner/run-feed.ts";

const AT = "2026-12-01 09:00:00";
const L = (sec: number, type: string, text: string) => `2026-12-01 10:00:${String(sec).padStart(2, "0")} ${type} ${text}`;

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-feed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("критерий: start, два text, три Read, Edit, Bash, end → start, think, read×3, edit, run, end", () => {
  const items = parseRunFeed(
    [
      L(0, "start", "worker dev-1 · SPR-1 · claude"),
      L(1, "text", "первая мысль"),
      L(2, "text", "вторая мысль"),
      L(3, "step", "Read: app/a.ts"),
      L(4, "step", "Read: app/b.ts"),
      L(5, "step", "Read: app/c.ts"),
      L(6, "step", "Edit: app/a.ts"),
      L(7, "step", "Bash: npm test"),
      L(8, "end", "ok, код 0 · $0.12"),
    ].join("\n"),
    AT,
  );
  for (const i of items) RunFeedItemSchema.parse(i);
  assert.deepEqual(items.map((i) => i.kind), ["start", "think", "read", "edit", "run", "end"]);
  const [start, think, read, edit, run, end] = items;
  assert.equal(start!.title, "начал: worker dev-1 · SPR-1 · claude");
  assert.deepEqual([think!.count, think!.text, think!.title, think!.at, think!.until], [2, "первая мысль\n\nвторая мысль", "подумал", "2026-12-01 10:00:01", "2026-12-01 10:00:02"]);
  assert.deepEqual([read!.count, read!.text, read!.title, read!.until, read!.tool], [3, "app/a.ts\napp/b.ts\napp/c.ts", "прочитал 3 файла", "2026-12-01 10:00:05", "Read"]);
  assert.deepEqual([edit!.count, edit!.title, edit!.until], [1, "изменил app/a.ts", undefined]);
  assert.ok(!("until" in edit!), "у неслитого пункта нет until");
  assert.deepEqual([run!.title, run!.text, run!.tool], ["запустил npm test", "npm test", "Bash"]);
  assert.deepEqual([end!.kind, end!.title], ["end", "итог: ok, код 0 · $0.12"]);
});

test("одинаковый путь, прочитанный дважды, — один файл в заголовке; 5 файлов — «файлов»", () => {
  const twice = parseRunFeed([L(1, "step", "Read: a.ts"), L(2, "step", "Read: a.ts")].join("\n"), AT);
  assert.deepEqual([twice.length, twice[0]!.count, twice[0]!.title], [1, 2, "прочитал a.ts"]);
  const five = parseRunFeed([1, 2, 3, 4, 5].map((n) => L(n, "step", `Read: f${n}.ts`)).join("\n"), AT);
  assert.equal(five[0]!.title, "прочитал 5 файлов");
});

test("run не сливается, разные виды подряд не сливаются, слияние только соседних", () => {
  const items = parseRunFeed(
    [L(1, "step", "Bash: npm test"), L(2, "step", "Bash: npm run typecheck"), L(3, "step", "Read: a.ts"), L(4, "text", "x"), L(5, "step", "Read: b.ts")].join("\n"),
    AT,
  );
  assert.deepEqual(items.map((i) => [i.kind, i.count]), [["run", 1], ["run", 1], ["read", 1], ["think", 1], ["read", 1]]);
});

test("поиск: Grep/Glob сливаются в «искал N раз», одиночный — «искал <образец>»", () => {
  const items = parseRunFeed([L(1, "step", "Grep: parseLog"), L(2, "step", "Glob: **/*.ts"), L(3, "step", "Bash: ls"), L(4, "step", "grep_search: foo")].join("\n"), AT);
  assert.deepEqual(items.map((i) => [i.kind, i.count, i.title]), [
    ["search", 2, "искал 2 раза"],
    ["run", 1, "запустил ls"],
    ["search", 1, "искал foo"],
  ]);
  assert.equal(items[0]!.text, "parseLog\n**/*.ts");
  const many = parseRunFeed([1, 2, 3, 4, 5].map((n) => L(n, "step", `Grep: q${n}`)).join("\n"), AT);
  assert.deepEqual(many.map((i) => [i.count, i.title]), [[5, "искал 5 раз"]]);
  const twentyOne = parseRunFeed(Array.from({ length: 21 }, (_, n) => L(n % 60, "step", `Grep: q${n}`)).join("\n"), AT);
  assert.equal(twentyOne[0]!.title, "искал 21 раз");
});

test("одиночный \\r внутри строки — пробел: заголовок и текст без \\r, строка из одного \\r пропускается", () => {
  const items = parseRunFeed([L(1, "step", "Bash: npm i 10%\r20%"), "\r", L(2, "room", "агент:\rготово")].join("\n"), AT);
  assert.deepEqual(items.map((i) => [i.kind, i.title, i.text]), [
    ["run", "запустил npm i 10% 20%", "npm i 10% 20%"],
    ["note", "агент: готово", "агент: готово"],
  ]);
  for (const i of items) RunFeedItemSchema.parse(i);
});

test("Codex: exec_command / shell — run, file_change — edit с путями без вида правки", () => {
  const items = parseRunFeed(
    [
      L(1, "step", "exec_command: npm test"),
      L(2, "step", "file_change: update a.ts"),
      L(3, "step", "file_change: add b.ts, delete c.ts"),
      L(4, "step", "shell: git status"),
      L(5, "step", "web_search: zod refine"),
      L(6, "step", "предупреждение: лимит близко"),
      L(7, "step", "mcp: sheberhana.tasks"),
    ].join("\n"),
    AT,
  );
  assert.deepEqual(items.map((i) => i.kind), ["run", "edit", "run", "search", "other", "other"]);
  assert.deepEqual([items[1]!.count, items[1]!.title, items[1]!.text], [2, "изменил 3 файла", "update a.ts\nadd b.ts\ndelete c.ts"]);
  assert.equal(items[4]!.tool, "предупреждение");
  assert.equal(items[4]!.title, "предупреждение: лимит близко");
});

test("Antigravity: init — other, run_command — run, view_file — read, write_to_file/replace_file_content — edit", () => {
  const items = parseRunFeed(
    [
      L(1, "step", "init: модель gemini-3"),
      L(2, "step", "run_command: npm test"),
      L(3, "step", "view_file: /w/a.ts"),
      L(4, "step", "write_to_file: /w/a.ts"),
      L(5, "step", "replace_file_content: /w/b.ts"),
      L(6, "step", "find_by_name: *.ts"),
    ].join("\n"),
    AT,
  );
  assert.deepEqual(items.map((i) => [i.kind, i.count]), [["other", 1], ["run", 1], ["read", 1], ["edit", 2], ["search", 1]]);
  assert.equal(items[3]!.title, "изменил 2 файла");
});

test("вопрос владельцу: AskUserQuestion, sheber ask и Bash с sheber ask — ask; прочие sheber — run; неизвестный инструмент — other", () => {
  assert.equal(stepKind("AskUserQuestion", "что делать?"), "ask");
  assert.equal(stepKind("request_user_input", ""), "ask");
  assert.equal(stepKind("sheber", "ask SPR-1 \"?\""), "ask");
  assert.equal(stepKind("Bash", "/x/.tasks/sheber ask SPR-1 \"вопрос\""), "ask");
  assert.equal(stepKind("exec_command", "sheber ask SPR-1 x"), "ask");
  assert.equal(stepKind("Bash", "/x/.tasks/sheber note SPR-1 a \"x\""), "run");
  assert.equal(stepKind("sheber", "done SPR-1"), "run");
  assert.equal(stepKind("Bash", "echo sheber asked"), "run");
  assert.equal(stepKind("TodoWrite", "x"), "other");
  assert.equal(stepKind(null, "что-то"), "other");
  const items = parseRunFeed(L(1, "step", "AskUserQuestion: что делать?"), AT);
  assert.deepEqual([items[0]!.kind, items[0]!.title, items[0]!.text], ["ask", "спросил владельца", "что делать?"]);
});

test("room — note; шаг без инструмента и неизвестный тип строки — other", () => {
  const items = parseRunFeed([L(1, "room", "тестировщик: проверил\\nвсё ок"), L(2, "step", "просто текст шага"), L(3, "weird", "x")].join("\n"), AT);
  assert.deepEqual(items.map((i) => [i.kind, i.title, i.tool]), [
    ["note", "тестировщик: проверил", undefined],
    ["other", "просто текст шага", undefined],
    ["other", "weird: x", "weird"],
  ]);
  assert.equal(items[0]!.text, "тестировщик: проверил\nвсё ок");
});

test("строки без времени: в начале — fallbackAt, дальше — время предыдущей строки; не сливаются", () => {
  const items = parseRunFeed(["старая строка", L(7, "text", "мысль"), "хвост\\nвторой", "ещё"].join("\r\n"), AT);
  assert.deepEqual(items.map((i) => [i.kind, i.at, i.text]), [
    ["other", AT, "старая строка"],
    ["think", "2026-12-01 10:00:07", "мысль"],
    ["other", "2026-12-01 10:00:07", "хвост\nвторой"],
    ["other", "2026-12-01 10:00:07", "ещё"],
  ]);
  assert.equal(items[2]!.title, "хвост");
});

test("пустой лог и пустые строки — пусто; заголовок одной строкой не длиннее 160; пустой текст — заголовок вида", () => {
  assert.deepEqual(parseRunFeed("", AT), []);
  assert.deepEqual(parseRunFeed("\n\n", AT), []);
  const long = "x".repeat(500);
  const items = parseRunFeed([L(1, "step", `Bash: ${long}\\nвторая`), L(2, "step", "Read: "), L(3, "end", "")].join("\n"), AT);
  for (const i of items) RunFeedItemSchema.parse(i);
  assert.equal(items[0]!.title.length, 160);
  assert.ok(items[0]!.title.endsWith("…"));
  assert.equal(items[0]!.text, `${long}\nвторая`);
  assert.equal(items[1]!.title, "прочитал");
  assert.equal(items[2]!.title, "итог");
});

test("readRunFeed: нет файла — пустая лента без обрезки", async (t) => {
  const dir = tmpDir(t);
  assert.deepEqual(await readRunFeed(path.join(dir, "nope.log"), 7, AT), { run_id: 7, items: [], truncated: false, bytes: 0 });
});

test("readRunFeed: файл больше предела байт — хвост без первой неполной строки, truncated", async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "run-1.log");
  const text = [L(1, "step", "Bash: первая"), L(2, "step", "Bash: вторая"), L(3, "step", "Bash: третья")].join("\n") + "\n";
  fs.writeFileSync(file, text);
  const bytes = Buffer.byteLength(text);
  const whole = await readRunFeed(file, 1, AT, { maxBytes: bytes });
  assert.deepEqual([whole.truncated, whole.items.length, whole.bytes], [false, 3, bytes]);
  // режем посреди первой строки: она отбрасывается целиком

  const tail = await readRunFeed(file, 1, AT, { maxBytes: bytes - 5 });
  assert.equal(tail.truncated, true);
  assert.equal(tail.bytes, bytes);
  assert.deepEqual(tail.items.map((i) => i.text), ["вторая", "третья"]);
  RunFeedSchema.parse(tail);
  // хвост из одного «\n» в конце: неполная строка до него отброшена — пусто
  const nlOnly = await readRunFeed(file, 1, AT, { maxBytes: 1 });
  assert.deepEqual([nlOnly.truncated, nlOnly.items], [true, []]);
  // хвост без единого перевода строки (файл без «\n» в конце) — вся строка неполная, пусто
  const noNl = path.join(dir, "run-1b.log");
  fs.writeFileSync(noNl, L(1, "step", "Bash: длинная команда без перевода строки"));
  const none = await readRunFeed(noNl, 1, AT, { maxBytes: 10 });
  assert.deepEqual([none.truncated, none.items], [true, []]);
});

test("readRunFeed: в обрезанном хвосте строки без времени получают время первой строки хвоста, а не старта", async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "run-4.log");
  const head = "x".repeat(50) + "\n";
  const tail = ["продолжение без времени", L(5, "step", "Bash: npm test")].join("\n") + "\n";
  fs.writeFileSync(file, head + tail);
  const feed = await readRunFeed(file, 4, AT, { maxBytes: Buffer.byteLength(tail) + 3 });
  assert.equal(feed.truncated, true);
  assert.deepEqual(feed.items.map((i) => [i.kind, i.text]), [["other", "продолжение без времени"], ["run", "npm test"]]);
  assert.equal(feed.items[0]!.at, feed.items[1]!.at);
  assert.notEqual(feed.items[0]!.at, AT);
  // без обрезки строка без времени в начале лога — время старта
  const whole = await readRunFeed(file, 4, AT);
  assert.equal(whole.truncated, false);
  assert.equal(whole.items[0]!.at, AT);
});

test("readRunFeed: ошибка открытия кроме ENOENT пробрасывается", async (t) => {
  const dir = tmpDir(t);
  const notDir = path.join(dir, "file");
  fs.writeFileSync(notDir, "x");
  await assert.rejects(readRunFeed(path.join(notDir, "run-1.log"), 1, AT), { code: "ENOTDIR" });
});

test("readRunFeed: пунктов больше предела — первые отбрасываются, truncated", async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "run-2.log");
  fs.writeFileSync(file, [1, 2, 3, 4, 5].map((n) => L(n, "step", `Bash: cmd${n}`)).join("\n"));
  const feed = await readRunFeed(file, 2, AT, { maxItems: 2 });
  assert.equal(feed.truncated, true);
  assert.deepEqual(feed.items.map((i) => i.text), ["cmd4", "cmd5"]);
  const exact = await readRunFeed(file, 2, AT, { maxItems: 5 });
  assert.equal(exact.truncated, false);
});

test("readRunFeed: настоящие пределы — лог больше 8 МБ даёт truncated и не больше 3000 пунктов", async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "run-3.log");
  const line = (n: number) => `2026-12-01 10:00:00 step Bash: npm test ${String(n).padStart(8, "0")} ${"x".repeat(40)}\n`;
  const per = Buffer.byteLength(line(0));
  const count = Math.ceil(RUN_FEED_MAX_BYTES / per) + 100;
  fs.writeFileSync(file, Array.from({ length: count }, (_, n) => line(n)).join(""));
  const feed = await readRunFeed(file, 3, AT);
  assert.equal(feed.truncated, true);
  assert.ok(feed.bytes > RUN_FEED_MAX_BYTES);
  assert.equal(feed.items.length, RUN_FEED_MAX_ITEMS);
  assert.equal(feed.items.at(-1)!.text, `npm test ${String(count - 1).padStart(8, "0")} ${"x".repeat(40)}`);
});
