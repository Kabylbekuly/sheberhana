import { test } from "node:test";
import assert from "node:assert/strict";
import { diffLines } from "../src/kb/diff.ts";

test("замена строки в середине: same, del, add, same", () => {
  assert.deepEqual(diffLines("a\nb\nc", "a\nx\nc"), [
    { op: "same", text: "a" },
    { op: "del", text: "b" },
    { op: "add", text: "x" },
    { op: "same", text: "c" },
  ]);
});

test("одинаковые тексты — только same", () => {
  assert.deepEqual(diffLines("a\nb", "a\nb"), [
    { op: "same", text: "a" },
    { op: "same", text: "b" },
  ]);
});

test("пустой текст — ноль строк", () => {
  assert.deepEqual(diffLines("", ""), []);
  assert.deepEqual(diffLines("", "x\ny"), [
    { op: "add", text: "x" },
    { op: "add", text: "y" },
  ]);
  assert.deepEqual(diffLines("x", ""), [{ op: "del", text: "x" }]);
});

test("вставка и удаление через НОП", () => {
  const d = diffLines("a\nb\nc\nd", "b\nc\ne\nd\nf");
  assert.deepEqual(d, [
    { op: "del", text: "a" },
    { op: "same", text: "b" },
    { op: "same", text: "c" },
    { op: "add", text: "e" },
    { op: "same", text: "d" },
    { op: "add", text: "f" },
  ]);
});

test("из разницы собираются оба текста", () => {
  const a = "1\n2\n3\n4\n5\n6\n7";
  const b = "0\n2\n3\nx\n5\n7\n8";
  const d = diffLines(a, b);
  assert.equal(d.filter((l) => l.op !== "add").map((l) => l.text).join("\n"), a);
  assert.equal(d.filter((l) => l.op !== "del").map((l) => l.text).join("\n"), b);
  assert.equal(d.filter((l) => l.op === "same").length, 4);
});

test("большие тексты — упрощённый ответ, общие края сохранены", () => {
  const a = ["top", ...Array.from({ length: 2500 }, (_, i) => `a${i}`), "bottom"].join("\n");
  const b = ["top", ...Array.from({ length: 2500 }, (_, i) => `b${i}`), "bottom"].join("\n");
  const d = diffLines(a, b);
  assert.deepEqual(d[0], { op: "same", text: "top" });
  assert.deepEqual(d.at(-1), { op: "same", text: "bottom" });
  assert.equal(d.filter((l) => l.op === "del").length, 2500);
  assert.equal(d.filter((l) => l.op === "add").length, 2500);
  assert.equal(d[1]!.op, "del");
});
