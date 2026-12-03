import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateWorkDocSchema,
  DOC_ANCHOR_KEY_MAX,
  DocAnchorKeySchema,
  DocChooseRequestSchema,
  DocChooseResultSchema,
  DocLinkSchema,
  DocMarginSchema,
  DocSuggestRequestSchema,
  DocSuggestResultSchema,
  DocVariantSchema,
  SaveWorkDocSchema,
  WORK_DOC_BEFORE_MAX,
  WORK_DOC_DRAFT_OVER,
  WORK_DOC_EXCERPT_MAX,
  WORK_DOC_VARIANTS_MAX,
  WORK_DOC_VIEW,
  WorkDocListItemSchema,
  WorkDocSchema,
  docAnchor,
  parseDocAnchors,
  parsePendingAnchorKey,
  pendingAnchorKey,
  stripDocAnchors,
} from "../src/index.ts";

// Контракт рабочего документа (SPR-54-SERVER-WORK_DOC_CONTRACT).

test("константы контракта", () => {
  assert.equal(WORK_DOC_VIEW, "doc");
  assert.equal(WORK_DOC_DRAFT_OVER, 3);
  assert.equal(WORK_DOC_VARIANTS_MAX, 3);
  assert.equal(DOC_ANCHOR_KEY_MAX, 120);
});

test("docAnchor и ключи связей", () => {
  assert.equal(docAnchor("SPR-1-WEB-A"), "<!--sheber:SPR-1-WEB-A-->");
  assert.equal(docAnchor("link-7"), "<!--sheber:link-7-->");
  assert.throws(() => docAnchor("a b"));
  assert.throws(() => docAnchor("x-->y"));
  assert.throws(() => docAnchor(""));
  assert.equal(pendingAnchorKey(12), "link-12");
  assert.equal(parsePendingAnchorKey("link-12"), 12);
  assert.equal(parsePendingAnchorKey(pendingAnchorKey(7)), 7);
  assert.equal(parsePendingAnchorKey("link-0"), null);
  assert.equal(parsePendingAnchorKey("link-012"), null);
  assert.equal(parsePendingAnchorKey("link-"), null);
  assert.equal(parsePendingAnchorKey("SPR-1-WEB-A"), null);
  assert.equal(parsePendingAnchorKey("link-99999999999999999999"), null);
});

test("DocAnchorKeySchema: ID задачи и link-N подходят, прочее нет", () => {
  assert.ok(DocAnchorKeySchema.safeParse("SPR-54-SERVER-WORK_DOC_CONTRACT").success);
  assert.ok(DocAnchorKeySchema.safeParse("link-3").success);
  assert.ok(DocAnchorKeySchema.safeParse("a".repeat(120)).success);
  assert.ok(!DocAnchorKeySchema.safeParse("a".repeat(121)).success);
  assert.ok(!DocAnchorKeySchema.safeParse("").success);
  assert.ok(!DocAnchorKeySchema.safeParse("-x").success);
  assert.ok(!DocAnchorKeySchema.safeParse("a b").success);
});

test("parseDocAnchors: два якоря по порядку с верными start/end", () => {
  const body = "a <!--sheber:SPR-1-WEB-A-->\n\nb <!--sheber:link-3-->";
  const got = parseDocAnchors(body);
  assert.deepEqual(got, [
    { key: "SPR-1-WEB-A", start: 2, end: 27 },
    { key: "link-3", start: 31, end: 51 },
  ]);
  for (const a of got) assert.equal(body.slice(a.start, a.end), docAnchor(a.key));
});

test("parseDocAnchors: несколько в строке, битые и чужие комментарии пропускаются", () => {
  const body = "x <!--sheber:A1--><!--sheber:link-7--> <!--sheber:--> <!-- обычный --> <!--sheber:a b--> <!-- sheber:B --> <!--sheber:C_2-->";
  const keys = parseDocAnchors(body).map((a) => a.key);
  assert.deepEqual(keys, ["A1", "link-7", "C_2"]);
  assert.deepEqual(parseDocAnchors(""), []);
  assert.deepEqual(parseDocAnchors("без якорей"), []);
  // незакрытый якорь не съедает следующую строку с корректным
  assert.deepEqual(parseDocAnchors("<!--sheber:A\n<!--sheber:B-->").map((a) => a.key), ["B"]);
  assert.deepEqual(parseDocAnchors("<!--sheber:x <!--sheber:B-->").map((a) => a.key), ["B"]);
  // слишком длинный ключ — не якорь
  assert.deepEqual(parseDocAnchors(`<!--sheber:${"a".repeat(121)}-->`), []);
});

test("stripDocAnchors убирает только якоря sheber: вместе с пробелом перед ними", () => {
  assert.equal(stripDocAnchors("a <!--sheber:SPR-1-WEB-A-->\n\nb <!--sheber:link-3-->"), "a\n\nb");
  assert.equal(stripDocAnchors("x <!-- заметка --> y"), "x <!-- заметка --> y");
  assert.equal(stripDocAnchors("x <!--sheber:a b--> y <!--sheber:-->"), "x <!--sheber:a b--> y <!--sheber:-->");
  assert.equal(stripDocAnchors("x\t <!--sheber:A--><!--sheber:B-->!"), "x!");
  assert.equal(stripDocAnchors(""), "");
  // перевод строки перед якорем не трогается
  assert.equal(stripDocAnchors("x\n<!--sheber:A-->"), "x\n");
});

const variant = { kind: "task", title: "Сделать", summary: "кратко" } as const;

test("DocVariantSchema: append требует task_id, clarify — question", () => {
  assert.ok(DocVariantSchema.safeParse(variant).success);
  const noTask = DocVariantSchema.safeParse({ ...variant, kind: "append" });
  assert.ok(!noTask.success);
  assert.deepEqual(noTask.error.issues.map((i) => i.path), [["task_id"]]);
  assert.ok(DocVariantSchema.safeParse({ ...variant, kind: "append", task_id: "SPR-1-WEB-A" }).success);
  assert.ok(!DocVariantSchema.safeParse({ ...variant, kind: "append", task_id: "link-3" }).success);

  const noQuestion = DocVariantSchema.safeParse({ ...variant, kind: "clarify" });
  assert.ok(!noQuestion.success);
  assert.deepEqual(noQuestion.error.issues.map((i) => i.path), [["question"]]);
  assert.ok(!DocVariantSchema.safeParse({ ...variant, kind: "clarify", question: "  " }).success);
  assert.ok(DocVariantSchema.safeParse({ ...variant, kind: "clarify", question: "Что?" }).success);
  assert.ok(!DocVariantSchema.safeParse({ ...variant, kind: "other" }).success);
});

test("DocVariantSchema: пределы полей", () => {
  const ok = (v: object) => DocVariantSchema.safeParse({ ...variant, ...v }).success;
  assert.ok(ok({ area: "SERVER", priority: "P1", estimate_min: 600, tasks: 20 }));
  assert.ok(!ok({ title: "" }));
  assert.ok(!ok({ title: "я".repeat(201) }));
  assert.ok(ok({ summary: "я".repeat(1000) }));
  assert.ok(!ok({ summary: "я".repeat(1001) }));
  assert.ok(!ok({ area: "server" }));
  assert.ok(!ok({ area: "A".repeat(21) }));
  assert.ok(!ok({ priority: "P9" }));
  assert.ok(!ok({ estimate_min: 0 }));
  assert.ok(!ok({ estimate_min: 601 }));
  assert.ok(!ok({ estimate_min: 1.5 }));
  assert.ok(!ok({ tasks: 0 }));
  assert.ok(!ok({ tasks: 21 }));
  assert.ok(!ok({ question: "я".repeat(1001) }));
});

test("CreateWorkDocSchema и SaveWorkDocSchema: strict, trim, пределы", () => {
  assert.deepEqual(CreateWorkDocSchema.parse({ title: "  План  " }), { title: "План" });
  assert.ok(!CreateWorkDocSchema.safeParse({ title: "   " }).success);
  assert.ok(!CreateWorkDocSchema.safeParse({ title: "я".repeat(201) }).success);
  assert.ok(!CreateWorkDocSchema.safeParse({ title: "План", body: "" }).success);

  assert.ok(SaveWorkDocSchema.safeParse({ body: "", base_version: 1 }).success);
  assert.ok(SaveWorkDocSchema.safeParse({ body: "x", base_version: 2, title: "Новый" }).success);
  assert.ok(!SaveWorkDocSchema.safeParse({ body: "x", base_version: 0 }).success);
  assert.ok(!SaveWorkDocSchema.safeParse({ body: "x", base_version: 1.5 }).success);
  assert.ok(!SaveWorkDocSchema.safeParse({ body: "x".repeat(200_001), base_version: 1 }).success);
  assert.ok(!SaveWorkDocSchema.safeParse({ body: "x", base_version: 1, extra: 1 }).success);
  assert.ok(!SaveWorkDocSchema.safeParse({ body: "x", base_version: 1, title: "" }).success);
});

test("DocSuggestRequestSchema и DocChooseRequestSchema: strict, trim, пределы", () => {
  assert.deepEqual(DocSuggestRequestSchema.parse({ text: "  абзац " }), { text: "абзац" });
  assert.ok(!DocSuggestRequestSchema.safeParse({ text: " \n " }).success);
  assert.ok(DocSuggestRequestSchema.safeParse({ text: "я".repeat(WORK_DOC_EXCERPT_MAX) }).success);
  assert.ok(!DocSuggestRequestSchema.safeParse({ text: "я".repeat(WORK_DOC_EXCERPT_MAX + 1) }).success);
  assert.ok(DocSuggestRequestSchema.safeParse({ text: "a", before: "b".repeat(WORK_DOC_BEFORE_MAX) }).success);
  assert.ok(!DocSuggestRequestSchema.safeParse({ text: "a", before: "b".repeat(WORK_DOC_BEFORE_MAX + 1) }).success);
  assert.ok(!DocSuggestRequestSchema.safeParse({ text: "a", extra: true }).success);

  assert.ok(DocChooseRequestSchema.safeParse({ text: "a", variant }).success);
  assert.ok(!DocChooseRequestSchema.safeParse({ text: "a", variant, extra: 1 }).success);
  assert.ok(!DocChooseRequestSchema.safeParse({ text: "a", variant: { ...variant, kind: "append" } }).success);
  assert.ok(!DocChooseRequestSchema.safeParse({ text: "", variant }).success);
});

test("DocSuggestResultSchema: от 1 до 3 вариантов", () => {
  assert.ok(DocSuggestResultSchema.safeParse({ variants: [variant], run_id: null }).success);
  assert.ok(DocSuggestResultSchema.safeParse({ variants: [variant, variant, variant], run_id: 5 }).success);
  assert.ok(!DocSuggestResultSchema.safeParse({ variants: [], run_id: null }).success);
  assert.ok(!DocSuggestResultSchema.safeParse({ variants: [variant, variant, variant, variant], run_id: null }).success);
});

const link = {
  id: 3,
  project_id: 1,
  page_id: 10,
  anchor: "link-3",
  kind: "task",
  status: "planning",
  plan_id: null,
  task_id: null,
  author: "user:2",
  author_name: "Аня",
  excerpt: "абзац",
  variant,
  error: null,
  created: "2026-12-02 12:00:00",
  updated: "2026-12-02 12:00:01",
};

test("DocLinkSchema, DocMarginSchema, DocChooseResultSchema", () => {
  assert.ok(DocLinkSchema.safeParse(link).success);
  for (const status of ["queued", "planning", "created", "draft", "failed"]) {
    assert.ok(DocLinkSchema.safeParse({ ...link, status }).success, status);
  }
  assert.ok(!DocLinkSchema.safeParse({ ...link, status: "done" }).success);
  assert.ok(!DocLinkSchema.safeParse({ ...link, kind: "clarify" }).success);
  assert.ok(!DocLinkSchema.safeParse({ ...link, anchor: "a b" }).success);
  assert.ok(!DocLinkSchema.safeParse({ ...link, created: "2026-12-02 12:00" }).success);

  const created = { ...link, status: "created", plan_id: 4, task_id: "SPR-54-WEB-A", anchor: "SPR-54-WEB-A" };
  const margin = {
    links: [
      { ...created, task: { id: "SPR-54-WEB-A", title: "Сайт", status: "review", owner: "auto-1" } },
      { ...link, task: null },
    ],
  };
  assert.ok(DocMarginSchema.safeParse(margin).success);
  assert.ok(!DocMarginSchema.safeParse({ links: [{ ...link }] }).success, "task обязателен (null, если нет)");
  assert.ok(
    !DocMarginSchema.safeParse({ links: [{ ...link, task: { id: "X", title: "t", status: "nope", owner: null } }] }).success,
  );

  assert.ok(DocChooseResultSchema.safeParse({ link, anchor: "link-3" }).success);
  assert.ok(!DocChooseResultSchema.safeParse({ link, anchor: "<!--sheber:link-3-->" }).success);
});

test("WorkDocSchema и WorkDocListItemSchema", () => {
  const doc = {
    id: 10,
    project_id: 1,
    title: "Входящие",
    body: "a <!--sheber:link-3-->",
    version: 1,
    updated: "2026-12-02 12:00:00",
    updated_by: "owner",
    updated_by_name: "Владелец",
  };
  assert.ok(WorkDocSchema.safeParse(doc).success);
  assert.ok(!WorkDocSchema.safeParse({ ...doc, version: 0 }).success);
  const { body: _body, ...rest } = doc;
  assert.ok(WorkDocListItemSchema.safeParse({ ...rest, links: 2 }).success);
  assert.ok(!WorkDocListItemSchema.safeParse({ ...rest, links: -1 }).success);
  assert.ok(!WorkDocListItemSchema.safeParse(rest).success);
  assert.equal("body" in WorkDocListItemSchema.parse({ ...doc, links: 0 }), false);
});
