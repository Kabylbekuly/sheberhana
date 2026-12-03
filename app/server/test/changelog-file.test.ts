import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { changelogDate, insertChangelogSection, releaseNumber, releaseTagName } from "../src/core/changelog-file.ts";

// Образец списка изменений: сам CHANGELOG.md в открытом репозитории не хранится.
const CHANGELOG_MD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/changelog-sample.md");

test("releaseNumber и releaseTagName: X.Y → X.Y.0 / vX.Y.0, X.Y.Z и прочее — как есть", () => {
  assert.equal(releaseNumber("0.3"), "0.3.0");
  assert.equal(releaseTagName("0.3"), "v0.3.0");
  assert.equal(releaseNumber("1.0"), "1.0.0");
  assert.equal(releaseTagName("1.0"), "v1.0.0");

  assert.equal(releaseNumber("0.3.1"), "0.3.1");
  assert.equal(releaseTagName("0.3.1"), "v0.3.1");
  assert.equal(releaseNumber("2.10.4"), "2.10.4");
  assert.equal(releaseTagName("2.10.4"), "v2.10.4");

  assert.equal(releaseNumber("0.3-rc1"), "0.3-rc1");
  assert.equal(releaseTagName("0.3-rc1"), "v0.3-rc1");
  assert.equal(releaseNumber("next"), "next");
  assert.equal(releaseTagName("next"), "vnext");
  assert.equal(releaseNumber("1"), "1");
  assert.equal(releaseTagName("1"), "v1");
});

test("changelogDate: YYYY-MM-DD с временем или без → ДД.ММ.ГГГГ, иной формат — как есть", () => {
  assert.equal(changelogDate("2026-12-01 10:00:00"), "01.12.2026");
  assert.equal(changelogDate("2026-11-30 23:59"), "30.11.2026");
  assert.equal(changelogDate("2026-01-09"), "09.01.2026");
  assert.equal(changelogDate("2026-05-07T08:15:00Z"), "07.05.2026");
  assert.equal(changelogDate(" 01.12.2026 "), "01.12.2026");
});

test("insertChangelogSection: пустой или отсутствующий файл получает шапку и раздел", () => {
  const section = "## 0.3.0 — 01.12.2026\n\n**Идея до релиза.**\n\n### Сервис\n\n- Новое (SPR-51-SERVER-A)\n";
  const expected = `# Список изменений\n\n${section}`;

  assert.equal(insertChangelogSection(null, section), expected);
  assert.equal(insertChangelogSection("", section), expected);
  assert.equal(insertChangelogSection("   \n\n  ", section), expected);
  assert.equal(insertChangelogSection(expected, section), expected, "повторная вставка идемпотентна");
});

test("insertChangelogSection: файл только с шапкой и файл без шапки", () => {
  const section = "## 0.3.0 — 01.12.2026\n\n**Идея до релиза.**\n\n";
  const headerOnly = "# Список изменений\n\nКраткое описание.\n\n\n";
  assert.equal(
    insertChangelogSection(headerOnly, section),
    "# Список изменений\n\nКраткое описание.\n\n## 0.3.0 — 01.12.2026\n\n**Идея до релиза.**\n",
  );

  const noHeader = "## 0.2.0 — 29.11.2026\n\nСтарое.\n";
  assert.equal(
    insertChangelogSection(noHeader, section),
    "## 0.3.0 — 01.12.2026\n\n**Идея до релиза.**\n\n## 0.2.0 — 29.11.2026\n\nСтарое.\n",
  );
});

test("insertChangelogSection: вставка в список изменений (образец test/fixtures) — между «Не выпущено» и 0.2.0, идемпотентна", () => {
  const current = fs.readFileSync(CHANGELOG_MD, "utf8");
  const section = "## 0.3.0 — 01.12.2026\n\n**Идея до релиза.** Полный цикл.\n\n### Сервис\n\n- Раздел (SPR-51-SERVER-CHANGELOG_SECTION)\n";

  const once = insertChangelogSection(current, section);
  // номера без дат: правка текста старых разделов не должна ломать тест
  const atUnreleased = once.indexOf("\n## Не выпущено");
  const at030 = once.indexOf("\n## 0.3.0 — 01.12.2026");
  const at020 = once.indexOf("\n## 0.2.0");
  const at010 = once.indexOf("\n## 0.1.0");

  assert.ok(atUnreleased > 0, "шапка сохранена");
  assert.ok(atUnreleased < at030, "0.3.0 после «Не выпущено»");
  assert.ok(at030 < at020, "0.3.0 перед 0.2.0");
  assert.ok(at020 < at010, "0.2.0 перед 0.1.0");
  assert.ok(once.endsWith("\n") && !once.endsWith("\n\n"), "в конце ровно один перевод строки");
  assert.ok(!once.includes("\n\n\n"), "между разделами не больше одной пустой строки");

  const twice = insertChangelogSection(once, section);
  assert.equal(twice, once, "повторная вставка ничего не меняет");
});

test("insertChangelogSection: раздел без заголовка «## » или с лишней строкой «## » внутри — отказ, файл не разбирается", () => {
  const existing = "# Список изменений\n\n## 0.2.0 — 29.11.2026\n\nВторая.\n";
  const reason = /должен начинаться заголовком «## » и не содержать других строк «## »/;
  assert.throws(() => insertChangelogSection(existing, "## 0.3.0 — 01.12.2026\n\nцель\n## 0.2.0 — хвост\n"), reason);
  assert.throws(() => insertChangelogSection(existing, "**Без заголовка.**\n"), reason);
  assert.throws(() => insertChangelogSection(null, "### 0.3.0\n"), reason);
  // «## » не в начале строки и «### » внутри раздела допустимы
  const ok = "## 0.3.0 — 01.12.2026\n\nцель ## не заголовок\n\n### Сервис\n";
  assert.equal(insertChangelogSection(insertChangelogSection(existing, ok), ok), insertChangelogSection(existing, ok));
});

test("insertChangelogSection: без блока «Не выпущено» встаёт сразу под шапку перед первым ##", () => {
  const existing = [
    "# Список изменений",
    "",
    "Описание файла.",
    "",
    "## 0.2.0 — 29.11.2026",
    "",
    "Вторая версия.",
    "",
    "## 0.1.0 — 28.11.2026",
    "",
    "Первая версия.",
    "",
  ].join("\n");
  const section = "## 0.3.0 — 01.12.2026\n\n**Третья.**\n";

  const out = insertChangelogSection(existing, section);
  assert.equal(
    out,
    [
      "# Список изменений",
      "",
      "Описание файла.",
      "",
      "## 0.3.0 — 01.12.2026",
      "",
      "**Третья.**",
      "",
      "## 0.2.0 — 29.11.2026",
      "",
      "Вторая версия.",
      "",
      "## 0.1.0 — 28.11.2026",
      "",
      "Первая версия.",
      "",
    ].join("\n"),
  );
  assert.equal(insertChangelogSection(out, section), out);
});

test("insertChangelogSection: раздел с тем же номером заменяется на месте (сохраняет порядок, меняет дату и тело)", () => {
  const existing = [
    "# Список изменений",
    "",
    "## Не выпущено",
    "",
    "В работе.",
    "",
    "## 0.3.0 — 01.12.2026",
    "",
    "Третья.",
    "",
    "## 0.2.0 — 29.11.2026",
    "",
    "Старая вторая.",
    "",
    "## 0.1.0 — 28.11.2026",
    "",
    "Первая.",
    "",
  ].join("\n");

  const updated020 = "## 0.2.0 — 30.11.2026\n\n**Обновлённая вторая.**\n";
  const out = insertChangelogSection(existing, updated020);
  assert.equal(
    out,
    [
      "# Список изменений",
      "",
      "## Не выпущено",
      "",
      "В работе.",
      "",
      "## 0.3.0 — 01.12.2026",
      "",
      "Третья.",
      "",
      "## 0.2.0 — 30.11.2026",
      "",
      "**Обновлённая вторая.**",
      "",
      "## 0.1.0 — 28.11.2026",
      "",
      "Первая.",
      "",
    ].join("\n"),
  );

  // заголовок без даты тоже совпадёт по номеру и заменит раздел на месте; CRLF и лишние переводы строк нормализуются
  const updated030 = "## 0.3.0\r\n\r\nНовая третья.\r\n\r\n";
  const out2 = insertChangelogSection(out.replace(/\n/g, "\r\n"), updated030);
  assert.ok(out2.indexOf("## Не выпущено") < out2.indexOf("## 0.3.0\n\nНовая третья."));
  assert.ok(out2.indexOf("## 0.3.0\n\nНовая третья.") < out2.indexOf("## 0.2.0 — 30.11.2026"));
  assert.ok(!out2.includes("\r"));
  assert.equal(insertChangelogSection(out2, updated030), out2);
});

test("insertChangelogSection: два раздела одного номера в файле — после вставки остаётся один на месте первого, повтор не меняет файл", () => {
  const existing = [
    "# Список изменений",
    "",
    "## Не выпущено",
    "",
    "В работе.",
    "",
    "## 0.3.0 — 01.12.2026",
    "",
    "Первая копия.",
    "",
    "## 0.2.0 — 29.11.2026",
    "",
    "Вторая.",
    "",
    "## 0.3.0 — 02.12.2026",
    "",
    "Вторая копия.",
    "",
  ].join("\n");
  const section = "## 0.3.0 — 03.12.2026\n\nНовая третья.\n";

  const out = insertChangelogSection(existing, section);
  assert.equal(
    out,
    [
      "# Список изменений",
      "",
      "## Не выпущено",
      "",
      "В работе.",
      "",
      "## 0.3.0 — 03.12.2026",
      "",
      "Новая третья.",
      "",
      "## 0.2.0 — 29.11.2026",
      "",
      "Вторая.",
      "",
    ].join("\n"),
  );
  assert.equal(out.match(/^## 0\.3\.0/gm)?.length, 1, "ровно один раздел 0.3.0");
  assert.equal(insertChangelogSection(out, section), out, "повторная вставка не меняет файл");
});
