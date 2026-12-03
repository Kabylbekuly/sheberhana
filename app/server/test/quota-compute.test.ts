import { test } from "node:test";
import assert from "node:assert/strict";
import { addHours, currentWindow, parseSecond, period, weekBounds } from "../src/quota/compute.ts";

test("parseSecond и addHours — местное время, переход через сутки", () => {
  const d = parseSecond("2026-11-25 22:30:15");
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 10);
  assert.equal(d.getDate(), 25);
  assert.equal(d.getHours(), 22);
  assert.equal(d.getSeconds(), 15);
  assert.equal(addHours("2026-11-25 22:30:15", 5), "2026-11-26 03:30:15");
  assert.throws(() => parseSecond("вчера"));
});

test("currentWindow: цепочка окон от первого запуска после конца прошлого", () => {
  const starts = ["2026-11-25 10:00:00", "2026-11-25 12:00:00", "2026-11-25 16:00:00"];
  assert.deepEqual(currentWindow(starts, 5, "2026-11-25 16:30:00"), {
    since: "2026-11-25 16:00:00",
    resets_at: "2026-11-25 21:00:00",
  });
  assert.deepEqual(currentWindow(starts, 5, "2026-11-25 14:00:00"), {
    since: "2026-11-25 10:00:00",
    resets_at: "2026-11-25 15:00:00",
  });
  assert.equal(currentWindow(["2026-11-25 08:00:00"], 5, "2026-11-25 14:00:00"), null);
  assert.equal(currentWindow([], 5, "2026-11-25 14:00:00"), null);
  // Запуск ровно в конце окна открывает новое окно.
  assert.deepEqual(currentWindow(["2026-11-25 10:00:00", "2026-11-25 15:00:00"], 5, "2026-11-25 15:10:00"), {
    since: "2026-11-25 15:00:00",
    resets_at: "2026-11-25 20:00:00",
  });
});

test("weekBounds: последний момент начала недели не позже now", () => {
  const ws = { weekday: 1, time: "09:00" };
  assert.deepEqual(weekBounds(parseSecond("2026-11-25 12:00:00"), ws), {
    since: "2026-11-23 09:00:00",
    resets_at: "2026-11-30 09:00:00",
  });
  assert.deepEqual(weekBounds(parseSecond("2026-11-23 09:00:00"), ws), {
    since: "2026-11-23 09:00:00",
    resets_at: "2026-11-30 09:00:00",
  });
  // Понедельник до 09:00 — ещё прошлая неделя.
  assert.equal(weekBounds(parseSecond("2026-11-23 08:59:59"), ws).since, "2026-11-16 09:00:00");
  // Воскресенье (weekday 7).
  assert.equal(weekBounds(parseSecond("2026-11-25 12:00:00"), { weekday: 7, time: "00:00" }).since, "2026-11-22 00:00:00");
});

test("period: доли, остаток, уровни", () => {
  const b = { since: "2026-11-25 10:00:00", resets_at: "2026-11-25 15:00:00" };
  const p = period(b, { tokens: 850, cost_usd: 2 }, { tokens: 1000, usd: 10 });
  assert.equal(p.share, 0.85);
  assert.equal(p.level, "warn");
  assert.equal(p.left_tokens, 150);
  assert.equal(p.left_usd, 8);
  assert.equal(p.since, b.since);
  assert.equal(p.resets_at, b.resets_at);

  const none = period(b, { tokens: 850, cost_usd: 2 }, { tokens: null, usd: null });
  assert.equal(none.share, null);
  assert.equal(none.level, "none");
  assert.equal(none.left_tokens, null);
  assert.equal(none.left_usd, null);

  const over = period(null, { tokens: 1500, cost_usd: 1 }, { tokens: 1000, usd: 10 });
  assert.equal(over.left_tokens, 0);
  assert.equal(over.left_usd, 9);
  assert.equal(over.level, "over");
  assert.equal(over.since, null);
  assert.equal(over.resets_at, null);

  assert.equal(period(b, { tokens: 10, cost_usd: 0 }, { tokens: null, usd: 10 }).level, "ok");
});
