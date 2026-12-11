import { test } from "node:test";
import assert from "node:assert/strict";
import { DOC_AREAS, DocResultSchema, LensKeySchema, isDocArea } from "./index.ts";

const ok = {
  task_id: "SPR-89-SHARED-ADD_DOC_CONTRACT",
  path: "docs/offer.md",
  markdown: "# Оффер",
  area: "TEXT",
  ready: true,
};

test("DOC_AREAS: TEXT и MARKETING", () => {
  assert.deepEqual([...DOC_AREAS], ["TEXT", "MARKETING"]);
});

test("isDocArea принимает документные области без учёта регистра", () => {
  assert.equal(isDocArea("TEXT"), true);
  assert.equal(isDocArea("text"), true);
  assert.equal(isDocArea("Marketing"), true);
});

test("isDocArea отклоняет чужие области", () => {
  assert.equal(isDocArea("SERVER"), false);
  assert.equal(isDocArea("WEB"), false);
  assert.equal(isDocArea(""), false);
  assert.equal(isDocArea("TEXT_EXTRA"), false);
});

test("DocResultSchema принимает корректный ответ", () => {
  assert.equal(DocResultSchema.safeParse(ok).success, true);
  assert.equal(DocResultSchema.safeParse({ ...ok, area: "marketing", ready: false }).success, true);
});

test("DocResultSchema отклоняет чужую область и неверный id", () => {
  assert.equal(DocResultSchema.safeParse({ ...ok, area: "SERVER" }).success, false);
  assert.equal(DocResultSchema.safeParse({ ...ok, task_id: "bad id" }).success, false);
});

test("DocResultSchema требует путь, markdown и флаг готовности", () => {
  assert.equal(DocResultSchema.safeParse({ ...ok, path: "" }).success, false);
  assert.equal(DocResultSchema.safeParse({ ...ok, markdown: undefined }).success, false);
  assert.equal(DocResultSchema.safeParse({ ...ok, ready: "yes" }).success, false);
});

test("LensKeySchema принимает editor и по-прежнему три старые линзы", () => {
  assert.equal(LensKeySchema.safeParse("editor").success, true);
  for (const k of ["security", "errors", "tests"]) assert.equal(LensKeySchema.safeParse(k).success, true);
  assert.equal(LensKeySchema.safeParse("unknown").success, false);
});
