import { expect, test } from "vitest";
import { addVariant, chooseVariant } from "./variants.ts";

const BODY = "## Цель\nx\n\n## Критерии готовности\n- [ ] y\n";

test("addVariant: раздел создаётся перед критериями, буквы идут по порядку, выбранный один", () => {
  let b = addVariant(BODY, { kind: "media", files: ["a.png"] });
  b = addVariant(b, { kind: "code", content: "const x = 1;", lang: "ts", chosen: true });
  expect(b).toContain("## Варианты");
  expect(b.indexOf("## Варианты")).toBeLessThan(b.indexOf("## Критерии готовности"));
  expect(b).toContain("### Вариант A · Фото / видео\n![Вариант A](attachment:a.png)");
  expect(b).toContain("### Вариант B · Код ✓ выбран\n```ts\nconst x = 1;\n```");
  expect(b).toContain("- [ ] y");
  const c = addVariant(b, { kind: "text", title: "Свой", content: "просто", chosen: true });
  expect(c).not.toContain("Код ✓ выбран");
  expect(c).toContain("### Свой · Текст ✓ выбран");
});

test("chooseVariant: переносит отметку, повторный выбор снимает", () => {
  let b = addVariant(BODY, { kind: "text", content: "a" });
  b = addVariant(b, { kind: "text", content: "b" });
  const one = chooseVariant(b, 1);
  expect(one).toContain("### Вариант B · Текст ✓ выбран");
  expect(one).not.toContain("Вариант A · Текст ✓");
  expect(chooseVariant(one, 1)).not.toContain("Текст ✓ выбран");
  expect(chooseVariant(BODY, 0)).toBe(BODY);
});
