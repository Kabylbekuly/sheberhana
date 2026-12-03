import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OWNER_RETURN_PREFIX,
  ReturnCommentSchema,
  ReturnSideSchema,
  ReturnTaskSchema,
  TaskEventKindSchema,
  formatReturnMessage,
} from "../src/index.ts";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, true, JSON.stringify(v));
const bad = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, false, JSON.stringify(v));

const comment = { path: "app/src/a.ts", line: 3, side: "new", text: "переименуй" };

test("owner_return — вид записи журнала", () => {
  ok(TaskEventKindSchema, "owner_return");
});

test("ReturnSideSchema: new и old", () => {
  ok(ReturnSideSchema, "new");
  ok(ReturnSideSchema, "old");
  bad(ReturnSideSchema, "both");
});

test("ReturnCommentSchema: путь, строка, сторона, текст", () => {
  ok(ReturnCommentSchema, comment);
  ok(ReturnCommentSchema, { ...comment, side: "old", line: 1 });
  ok(ReturnCommentSchema, { ...comment, text: "x".repeat(4000) });
  bad(ReturnCommentSchema, { ...comment, path: "" });
  bad(ReturnCommentSchema, { ...comment, line: 0 });
  bad(ReturnCommentSchema, { ...comment, line: 1.5 });
  bad(ReturnCommentSchema, { ...comment, side: "left" });
  bad(ReturnCommentSchema, { ...comment, text: "" });
  bad(ReturnCommentSchema, { ...comment, text: "  \n " });
  bad(ReturnCommentSchema, { ...comment, text: "x".repeat(4001) });
});

test("ReturnTaskSchema: нужен общий текст или замечание", () => {
  bad(ReturnTaskSchema, { text: "", comments: [] });
  bad(ReturnTaskSchema, { text: "  " });
  bad(ReturnTaskSchema, {});
  ok(ReturnTaskSchema, { text: "поправь" });
  ok(ReturnTaskSchema, { comments: [comment] });
  const parsed = ReturnTaskSchema.parse({ comments: [comment] });
  assert.equal(parsed.text, "");
  assert.deepEqual(ReturnTaskSchema.parse({ text: "поправь" }).comments, []);
  const err = ReturnTaskSchema.safeParse({ text: "" });
  assert.equal(err.success, false);
  if (!err.success) assert.match(err.error.issues[0]!.message, /замечание/);
  ok(ReturnTaskSchema, { text: "x".repeat(8000) });
  bad(ReturnTaskSchema, { text: "x".repeat(8001) });
  ok(ReturnTaskSchema, { comments: Array.from({ length: 200 }, () => comment) });
  bad(ReturnTaskSchema, { comments: Array.from({ length: 201 }, () => comment) });
  bad(ReturnTaskSchema, { text: "поправь", comments: [{ ...comment, text: "" }] });
});

test("formatReturnMessage: точный текст", () => {
  assert.equal(OWNER_RETURN_PREFIX, "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ");
  const msg = formatReturnMessage(
    ReturnTaskSchema.parse({
      text: "  Не то поведение при пустом списке  ",
      comments: [
        { path: "app/web/b.tsx", line: 7, side: "new", text: "лишний отступ" },
        { path: "app/server/a.ts", line: 40, side: "new", text: "первая строка\n# не заголовок\n- не пункт" },
        { path: "app/server/a.ts", line: 12, side: "old", text: "эту проверку верни" },
      ],
    }),
  );
  assert.equal(
    msg,
    [
      "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: Не то поведение при пустом списке",
      "- app/server/a.ts:12 (удалённая строка) — эту проверку верни",
      "- app/server/a.ts:40 — первая строка",
      "  # не заголовок",
      "  - не пункт",
      "- app/web/b.tsx:7 — лишний отступ",
    ].join("\n"),
  );
});

test("formatReturnMessage: только замечания к строкам или только общий текст", () => {
  assert.equal(
    formatReturnMessage(ReturnTaskSchema.parse({ comments: [comment] })),
    "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: замечания к строкам\n- app/src/a.ts:3 — переименуй",
  );
  assert.equal(formatReturnMessage(ReturnTaskSchema.parse({ text: "поправь" })), "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь");
});
