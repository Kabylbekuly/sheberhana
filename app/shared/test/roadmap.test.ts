import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateRoadmapItemSchema,
  ImportedRoadmapVersionSchema,
  RoadmapKeySchema,
  UpdateRoadmapItemSchema,
  parseRoadmapMarkdown,
} from "../src/index.ts";

test("parseRoadmapMarkdown: заголовок уровня 4 и глубже закрывает «Готово, когда» версии", () => {
  const md = ["### v0.1 «Опора»", "- Готово, когда: первый", "#### Заметки", "- Готово, когда: чужой"].join("\n");
  assert.deepEqual(parseRoadmapMarkdown(md), [{ key: "0.1", title: "Опора", goal: "", done_when: ["первый"] }]);
});

test("ImportedRoadmapVersionSchema: длинный пункт «Готово, когда», длинная тема, лишние пункты — отказ", () => {
  const ok = { key: "0.1", title: "Опора", goal: "", done_when: ["пункт"] };
  assert.ok(ImportedRoadmapVersionSchema.safeParse(ok).success);
  assert.ok(!ImportedRoadmapVersionSchema.safeParse({ ...ok, done_when: ["я".repeat(1001)] }).success);
  assert.ok(!ImportedRoadmapVersionSchema.safeParse({ ...ok, title: "т".repeat(201) }).success);
  assert.ok(!ImportedRoadmapVersionSchema.safeParse({ ...ok, done_when: Array.from({ length: 51 }, (_, i) => `п${i}`) }).success);
});

test("parseRoadmapMarkdown: заголовки версий, многострочное «Готово, когда», конец раздела", () => {
  const md = [
    "# План",
    "### Доработки",
    "- Готово, когда: не версия — пропускается",
    "### v0.1 «Опора» — закрыть спринт и завести версии",
    "",
    "- Доработки: что-то",
    "- Готово, когда: `GET /api/health` отдаёт `0.1.0`; задача ушла",
    "  на Claude; расход больше нуля.",
    "- Оценка: одна сессия.",
    "### v1.0 «Устойчивая»",
    "- Готово, когда: всё проходит",
    "### Сводка",
    "- Готово, когда: не относится к v1.0",
    "### v0.1 «Повтор» — дубль ключа",
  ].join("\n");
  assert.deepEqual(parseRoadmapMarkdown(md), [
    {
      key: "0.1",
      title: "Опора",
      goal: "закрыть спринт и завести версии",
      done_when: ["`GET /api/health` отдаёт `0.1.0`", "задача ушла на Claude", "расход больше нуля"],
    },
    { key: "1.0", title: "Устойчивая", goal: "", done_when: ["всё проходит"] },
  ]);
});

test("parseRoadmapMarkdown: пустой текст — пустой список; CRLF читается", () => {
  assert.deepEqual(parseRoadmapMarkdown(""), []);
  assert.deepEqual(parseRoadmapMarkdown("### v2 «Два» — d\r\n- Готово, когда: a; b\r\n"), [
    { key: "2", title: "Два", goal: "d", done_when: ["a", "b"] },
  ]);
});

test("схемы: ключ версии годится для тега, версия без ключа и веха без версии — ошибки", () => {
  assert.equal(RoadmapKeySchema.safeParse("0.6").success, true);
  assert.equal(RoadmapKeySchema.safeParse("-x").success, false);
  assert.equal(RoadmapKeySchema.safeParse("0.6 beta").success, false);
  assert.equal(CreateRoadmapItemSchema.safeParse({ kind: "version", title: "t" }).success, false);
  assert.equal(CreateRoadmapItemSchema.safeParse({ kind: "milestone", title: "t" }).success, false);
  assert.equal(CreateRoadmapItemSchema.safeParse({ kind: "milestone", title: "t", parent_id: 1 }).success, true);
  assert.equal(CreateRoadmapItemSchema.safeParse({ kind: "version", key: "1", title: "t", parent_id: 1 }).success, false);
});

test("схемы: ключ, который git не примет тегом, отклоняется сразу; PATCH не принимает tag, position, changelog", () => {
  for (const bad of ["0..6", "0.6.", "0.6.lock"]) assert.equal(RoadmapKeySchema.safeParse(bad).success, false, bad);
  assert.equal(RoadmapKeySchema.safeParse("0.6-rc1").success, true);
  assert.equal(RoadmapKeySchema.safeParse("").success, true, "у вехи ключа нет");
  for (const field of ["tag", "position", "changelog", "released_at"]) {
    assert.equal(UpdateRoadmapItemSchema.safeParse({ [field]: "x" }).success, false, field);
  }
  assert.equal(UpdateRoadmapItemSchema.safeParse({ title: "t" }).success, true);
});

test("parseRoadmapMarkdown: длинные пробелы в заголовке разбираются за линейное время, хвостовые пробелы отрезаются", () => {
  const pad = " ".repeat(200_000);
  const lines = [
    `### v0.1 «Опора» — цель${pad}`,
    `### v0.2 «Два»${pad}x${pad}`,
    `### v0.3 «Три» —${pad}`,
    `### v0.4 «Четыре» — a${pad}b${pad}`,
  ];
  const started = Date.now();
  const out = parseRoadmapMarkdown(lines.join("\n"));
  const ms = Date.now() - started;
  assert.ok(ms < 2000, `разбор занял ${ms} мс`);
  assert.deepEqual(
    out.map((v) => [v.key, v.title, v.goal.replace(/\s+/g, " ")]),
    [
      ["0.1", "Опора", "цель"],
      ["0.4", "Четыре", "a b"],
    ],
  );
});
