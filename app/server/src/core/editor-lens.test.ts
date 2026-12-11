import assert from "node:assert/strict";
import { test } from "node:test";
import { LENS_INSTRUCTIONS, LENS_LABEL, lensPrompt, lensesFor, parseFindings } from "./lenses.ts";

test("lensesFor: документные области → только editor, остальные как прежде", () => {
  assert.deepEqual(lensesFor({}, { area: "MARKETING" }), ["editor"]);
  assert.deepEqual(lensesFor({}, { area: "text", strict_security: true }), ["editor"]);
  assert.deepEqual(lensesFor({}, { area: "SERVER" }), []);
  assert.deepEqual(lensesFor({}, { area: "SERVER", strict_security: true }), ["security"]);
});

test("lensPrompt для editor содержит инструкции редактора", () => {
  const p = lensPrompt({ lens: "editor", taskId: "SPR-1-TEXT-X", taskFile: "/t.md", cwd: "/w", mainBranch: "main" });
  assert.ok(p.includes(LENS_INSTRUCTIONS.editor));
  assert.equal(LENS_LABEL.editor, "редактор");
});

test("parseFindings принимает находку по строке .md", () => {
  const r = parseFindings("editor", ['[{"path":"docs/post.md","line":7,"severity":"major","text":"Выдуманная цифра"}]']);
  assert.deepEqual(r, [{ lens: "editor", path: "docs/post.md", line: 7, severity: "major", text: "Выдуманная цифра" }]);
});
