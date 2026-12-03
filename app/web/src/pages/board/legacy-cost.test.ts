import { expect, test } from "vitest";
import type { TaskDetail, UsageRow } from "@sheberhana/shared";
import { task } from "../../test/fixtures.ts";
import { legacyCost } from "./LegacyCost.tsx";

function imported(id: string, cost: number): TaskDetail {
  return {
    ...task({ id, cost }), body: "",
    events: [{ id: 1, task_id: id, time: "2026-11-25 00:00", who: "kit-import", text: "импорт", kind: "import" }],
  };
}
const run = (key: string, cost_usd: number): UsageRow => ({ key, cost_usd, runs: 1, tokens: 1, output: 1, seconds: 1 });

test("сумма старой доски: только импорт, без новых запусков и планирования", () => {
  const a = imported("SPR-1-WEB-A", 80);
  const b = imported("SPR-1-WEB-B", 17.71);
  const native = { ...imported("SPR-1-WEB-C", 30), events: [] };
  expect(legacyCost([a, b, native], [run(b.id, 10), run(native.id, 30), run("", 9.89)])).toBeCloseTo(87.71);
  expect(legacyCost([a], [])).toBe(80);
});

test("пустая доска, повторные события импорта, округление и отрицательный остаток", () => {
  expect(legacyCost([], [])).toBe(0);
  const a = imported("SPR-1-WEB-A", 1);
  a.events.push({ ...a.events[0]!, id: 2 });
  expect(legacyCost([a], [])).toBe(1);
  expect(legacyCost([a], [run(a.id, 0.9999)])).toBe(0);
  expect(legacyCost([a], [run(a.id, 2)])).toBe(0);
});
