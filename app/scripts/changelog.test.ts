import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { insertSection, parseArgs, parseLog, parseSubject, renderSection } from "./changelog.ts";

const LOG = [
  "aaa\t2026-11-28\tMerge task/SPR-32-WEB-ADD_TASK_PANEL: Доска: панель задачи",
  "bbb\t2026-11-28\tMerge task/SPR-32-SERVER-ADD_QUESTION_OPTIONS: Сервис: вопрос с вариантами",
  "ccc\t2026-11-27\tДокументы: дорожная карта",
  "ddd\t2026-11-27\tMerge task/SPR-31-DOCS-ADD_REPORT: Отчёт за день",
  "eee\t2026-11-26\tMerge task/SPR-30-CORE-FIX_X: Ядро: исправление",
  "",
].join("\n");

test("слияние задачи: ID, область, спринт, заголовок", () => {
  assert.deepEqual(parseSubject("Merge task/SPR-32-WEB-ADD_TASK_PANEL: Доска: панель"), {
    id: "SPR-32-WEB-ADD_TASK_PANEL",
    area: "WEB",
    sprint: 32,
    title: "Доска: панель",
    group: "Сайт",
  });
});

test("прямой коммит — «Прочее» с темой коммита", () => {
  const e = parseSubject("Документы: дорожная карта");
  assert.equal(e.group, "Прочее");
  assert.equal(e.id, "");
  assert.equal(e.title, "Документы: дорожная карта");
});

test("parseLog пропускает пустые строки", () => {
  assert.equal(parseLog(LOG).length, 5);
});

test("группировка по областям и строки списка", () => {
  const md = renderSection(parseLog(LOG), "0.1.0", "2026-11-30");
  assert.equal(
    md,
    [
      "## 0.1.0 — 2026-11-30",
      "",
      "### Сервис",
      "",
      "- Сервис: вопрос с вариантами (SPR-32-SERVER-ADD_QUESTION_OPTIONS)",
      "- Ядро: исправление (SPR-30-CORE-FIX_X)",
      "",
      "### Сайт",
      "",
      "- Доска: панель задачи (SPR-32-WEB-ADD_TASK_PANEL)",
      "",
      "### Документы",
      "",
      "- Отчёт за день (SPR-31-DOCS-ADD_REPORT)",
      "",
      "### Прочее",
      "",
      "- Документы: дорожная карта",
      "",
    ].join("\n"),
  );
});

test("без версии — «Не выпущено», пустые подразделы не печатаются", () => {
  const md = renderSection(parseLog("a\t2026-11-28\tMerge task/SPR-1-WEB-X: Один"));
  assert.match(md, /^## Не выпущено\n/);
  assert.doesNotMatch(md, /Сервис|Прочее/);
});

test("--write: раздел встаёт под шапку, файл создаётся с шапкой по умолчанию", () => {
  const created = insertSection(null, "## 0.1.0 — 2026-11-30\n\n### Сайт\n\n- А (X)\n");
  assert.match(created, /^# Список изменений\n\n## 0\.1\.0 — 2026-11-30\n/);
  const next = insertSection("# Шапка\n\nтекст\n\n## 0.0.9 — 2026-11-01\n\n- старое\n", "## 0.1.0\n\n- новое\n");
  assert.equal(next, "# Шапка\n\nтекст\n\n## 0.1.0\n\n- новое\n\n## 0.0.9 — 2026-11-01\n\n- старое\n");
});

test("повторный --write той же версии заменяет раздел, остальные не трогает", () => {
  const first = insertSection("# Шапка\n\n## 0.0.9\n\n- старое\n", "## 0.1.0 — в работе\n\n- первое\n");
  const second = insertSection(first, "## 0.1.0 — 2026-12-01\n\n- второе\n");
  assert.equal(second, "# Шапка\n\n## 0.1.0 — 2026-12-01\n\n- второе\n\n## 0.0.9\n\n- старое\n");
  assert.equal(insertSection(second, "## 0.1.0 — 2026-12-01\n\n- второе\n"), second);
});

test("«Не выпущено» тоже заменяется", () => {
  const a = insertSection("# Ш\n", "## Не выпущено\n\n- а\n");
  assert.equal(insertSection(a, "## Не выпущено\n\n- б\n"), "# Ш\n\n## Не выпущено\n\n- б\n");
});

test("аргументы: проверка значений", () => {
  assert.deepEqual(parseArgs(["--since", "v0", "--version", "0.1.0", "--date", "2026-11-30", "--write"]), {
    since: "v0",
    version: "0.1.0",
    date: "2026-11-30",
    write: true,
  });
  assert.equal(typeof parseArgs([]), "string");
  assert.equal(typeof parseArgs(["--since", "a", "--version", "1"]), "string");
  assert.equal(typeof parseArgs(["--since"]), "string");
});

for (const withOther of [false, true]) {
  test(`CLI: заданная история ${withOther ? "с «Прочее»" : "без «Прочее»"}`, (t) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "sheberhana-changelog-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    // CLI ищет Git относительно самого скрипта, а не рабочего каталога.
    const scripts = path.join(root, "app", "scripts");
    mkdirSync(scripts, { recursive: true });
    const script = path.join(scripts, "changelog.ts");
    copyFileSync(fileURLToPath(new URL("./changelog.ts", import.meta.url)), script);
    const git = (...args: string[]) => {
      const r = spawnSync("git", [
        "-c", "user.name=Changelog Test", "-c", "user.email=changelog@example.test",
        "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args,
      ], { cwd: root, encoding: "utf8" });
      assert.equal(r.status, 0, r.error?.message ?? r.stderr);
      return r.stdout.trim();
    };
    git("init", "--initial-branch=main");
    git("commit", "--allow-empty", "-m", "Начальная точка — не входит в список");
    const since = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "Merge task/SPR-1-SERVER-X: Сервис для теста");
    git("commit", "--allow-empty", "-m", "Merge task/SPR-1-WEB-X: Сайт для теста");
    if (withOther) git("commit", "--allow-empty", "-m", "Прямой коммит для теста");

    const r = spawnSync(process.execPath, [script, "--since", since], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.error?.message ?? r.stderr);
    assert.equal(r.stdout, [
      "## Не выпущено", "", "### Сервис", "",
      "- Сервис для теста (SPR-1-SERVER-X)", "", "### Сайт", "",
      "- Сайт для теста (SPR-1-WEB-X)",
      ...(withOther ? ["", "### Прочее", "", "- Прямой коммит для теста"] : []),
      "",
    ].join("\n"));
  });
}
