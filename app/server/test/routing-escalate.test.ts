import { test } from "node:test";
import assert from "node:assert/strict";
import type { Complexity, ModelSource } from "@sheberhana/shared";
import { eventKind } from "../src/core/event-kind.ts";
import {
  EXHAUSTED_MARK,
  escalate,
  exhaustedReason,
  historyItems,
  raiseNote,
} from "../src/routing/escalate.ts";
import type { Attempt, HistoryItem, HistoryRow } from "../src/routing/escalate.ts";

let nextRun = 1;
function at(level: Complexity | null, outcome: Attempt["outcome"], source: ModelSource = "project_rule"): HistoryItem {
  const reasons = outcome === "failed" ? ["возврат с проверки"] : [];
  return { type: "attempt", attempt: { run_id: nextRun++, source, level, outcome, reasons } };
}
const fail = (l: Complexity, s?: ModelSource) => at(l, "failed", s);
const ok = (l: Complexity) => at(l, "ok");
const neutral = (l: Complexity) => at(l, "neutral");
const RESET: HistoryItem = { type: "reset" };

test("нет истории — base", () => {
  assert.deepEqual(escalate("easy", [], 2), { level: "easy", raises: [], pending: null, exhausted: null });
});

test("одна неудача при пороге 2 — base", () => {
  const e = escalate("easy", [fail("easy")], 2);
  assert.equal(e.level, "easy");
  assert.equal(e.pending, null);
});

test("две неудачи подряд — уровень выше и pending", () => {
  const e = escalate("easy", [fail("easy"), fail("easy")], 2);
  assert.equal(e.level, "normal");
  assert.equal(e.raises.length, 1);
  assert.deepEqual(e.pending, { from: "easy", to: "normal", failures: 2, reasons: ["возврат с проверки", "возврат с проверки"] });
  // после первой попытки на новом уровне повышение уже записано
  assert.equal(escalate("easy", [fail("easy"), fail("easy"), neutral("normal")], 2).pending, null);
});

test("порог — параметр", () => {
  assert.equal(escalate("easy", [fail("easy"), fail("easy")], 3).level, "easy");
  assert.equal(escalate("easy", [fail("easy")], 1).level, "normal");
});

test("удача между неудачами сбрасывает серию", () => {
  assert.equal(escalate("easy", [fail("easy"), ok("easy"), fail("easy")], 2).level, "easy");
});

test("нейтральные попытки не рвут серию", () => {
  assert.equal(escalate("easy", [fail("easy"), neutral("easy"), fail("easy")], 2).level, "normal");
});

test("явная модель (задача, агент) и модель движка не считаются", () => {
  for (const s of ["task", "agent", "engine_default"] as ModelSource[]) {
    assert.equal(escalate("easy", [fail("easy", s), fail("easy", s)], 2).level, "easy", s);
  }
  assert.equal(escalate("easy", [fail("easy", "global_rule"), fail("easy", "project_rule")], 2).level, "normal");
});

test("easy → normal → hard по цепочке", () => {
  const e = escalate("easy", [fail("easy"), fail("easy"), fail("normal"), fail("normal")], 2);
  assert.equal(e.level, "hard");
  assert.deepEqual(e.raises.map((r) => `${r.from}>${r.to}`), ["easy>normal", "normal>hard"]);
  assert.equal(e.pending?.from, "normal");
  assert.equal(e.exhausted, null);
});

test("две неудачи на hard — exhausted", () => {
  const e = escalate("hard", [fail("hard"), fail("hard")], 2);
  assert.equal(e.level, "hard");
  assert.deepEqual(e.exhausted, { failures: 2, reasons: ["возврат с проверки", "возврат с проверки"] });
  assert.deepEqual(e.raises, []);
});

test("reset после паузы — снова 2 попытки на hard", () => {
  const base = [fail("hard"), fail("hard"), RESET];
  assert.equal(escalate("hard", base, 2).exhausted, null);
  assert.equal(escalate("hard", [...base, fail("hard")], 2).exhausted, null);
  assert.equal(escalate("hard", [...base, fail("hard"), fail("hard")], 2).exhausted?.failures, 2);
  // уровень после reset остаётся
  const up = escalate("easy", [fail("easy"), fail("easy"), fail("normal"), fail("normal"), fail("hard"), fail("hard"), RESET], 2);
  assert.equal(up.level, "hard");
  assert.equal(up.exhausted, null);
});

test("смена base владельцем — попытки другого уровня пропускаются", () => {
  assert.equal(escalate("normal", [fail("easy"), fail("easy")], 2).level, "normal");
  assert.equal(escalate("normal", [fail("easy"), fail("normal"), fail("normal")], 2).level, "hard");
  assert.equal(escalate("easy", [fail("easy"), at(null, "failed")], 2).level, "easy");
});

// --- historyItems на строках, похожих на настоящие ---

type R = [kind: string, text: string, run?: { id: number; role?: string; level?: Complexity | null; source?: ModelSource | null }];
function rows(list: R[]): HistoryRow[] {
  return list.map(([kind, text, run], i) => ({
    event_id: i + 1,
    kind,
    text,
    run_id: run?.id ?? null,
    run_role: run ? (run.role ?? "worker") : null,
    run_complexity: run ? (run.level === undefined ? "easy" : run.level) : null,
    run_source: run ? (run.source === undefined ? "project_rule" : run.source) : null,
  }));
}

test("historyItems: неудачи, удачи, нейтральные, проверяющий, reset", () => {
  const items = historyItems(
    rows([
      ["created", "создана"],
      ["take", "взял в работу"],
      ["note", "модель: claude-haiku-5-5 — правило проекта для уровня «лёгкая»", { id: 1 }],
      ["hold_auto", "HOLD: dev-1 завершился, не закрыв задачу"],
      ["resume", "снята с hold"],
      ["note", "модель: claude-haiku-5-5 — правило проекта", { id: 2 }],
      ["to_review", "готово, ждёт проверки"],
      ["note", "модель: claude-opus-5-5 — проверяющий", { id: 3, role: "reviewer" }],
      ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ: нет теста", { id: 3, role: "reviewer" }],
      ["note", "модель: claude-haiku-5-5", { id: 4 }],
      ["release", "возвращена в new: исполнитель dev-1 остановлен"],
      ["note", "модель: claude-haiku-5-5", { id: 5 }],
      ["done", "готово"],
      ["approve", "ОДОБРЕНО: rev-1"],
      ["bounced", "СЛИЯНИЕ НЕ ПРОШЛО: конфликт. Задача возвращена в new."],
      ["note", "модель: claude-opus-5-5 — указана в задаче", { id: 6, source: "task", level: null }],
      ["merged", "влита в main"],
      ["hold_auto", `HOLD: ${EXHAUSTED_MARK}: 2 раза подряд не справилась`],
      ["note", "модель без источника", { id: 7, source: null }],
    ]),
  );
  const view = items.map((it) => (it.type === "reset" ? "reset" : `${it.attempt.run_id}:${it.attempt.outcome}:${it.attempt.reasons.join("|")}`));
  assert.deepEqual(view, [
    "1:failed:завершился, не закрыв задачу",
    "2:failed:возврат с проверки",
    "4:neutral:",
    "5:failed:слияние не прошло",
    "6:ok:",
    "reset",
  ]);
  const a6 = items[4];
  assert.ok(a6.type === "attempt" && a6.attempt.source === "task" && a6.attempt.level === null);
});

test("снятие с паузы по пределу возвратов — сброс серии: две неудачи на hard не дают сразу «повышать некуда»", () => {
  const hard = { level: "hard" as Complexity, source: "global_rule" as ModelSource };
  const history: R[] = [
    ["note", "модель: claude-opus-5-5", { id: 1, ...hard }],
    ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ: линзы", { id: 1, ...hard }],
    ["note", "модель: claude-opus-5-5", { id: 2, ...hard }],
    ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ: линзы", { id: 2, ...hard }],
    ["hold_auto", "HOLD: проверка вернула 2 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека"],
    ["note", "решение владельца: исправь только major"],
    ["resume", "снята с hold, вернулась в new"],
  ];
  const items = historyItems(rows(history));
  assert.equal(items.at(-1)?.type, "reset");
  const e = escalate("hard", items, 2);
  assert.equal(e.exhausted, null);
  assert.equal(e.level, "hard");
  // после сброса — снова две попытки
  const more: R[] = [
    ["note", "модель", { id: 3, ...hard }],
    ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ", { id: 3, ...hard }],
  ];
  assert.equal(escalate("hard", historyItems(rows([...history, ...more])), 2).exhausted, null);
  const twice: R[] = [...more, ["note", "модель", { id: 4, ...hard }], ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ", { id: 4, ...hard }]];
  assert.equal(escalate("hard", historyItems(rows([...history, ...twice])), 2).exhausted?.failures, 2);
  // предел возвратов владельцем — тоже сброс
  const owner = historyItems(rows([...history.slice(0, 4), ["hold_auto", "HOLD: Владелец вернул задачу 3 раза — нужен разбор"], ["resume", "снята с hold"]]));
  assert.equal(owner.at(-1)?.type, "reset");
});

test("снятие с других пауз серию не сбрасывает: «не закрыв», ручная пауза, пауза между пределом и снятием", () => {
  const notClosed = historyItems(rows([["note", "м", { id: 1 }], ["hold_auto", "HOLD: dev-1 завершился, не закрыв задачу"], ["resume", "снята с hold"]]));
  assert.ok(notClosed.every((it) => it.type !== "reset"));
  const manual = historyItems(rows([["note", "м", { id: 1 }], ["hold_owner", "HOLD: владелец"], ["resume", "снята с hold"]]));
  assert.ok(manual.every((it) => it.type !== "reset"));
  // после предела задачу снова поставили на паузу вручную — снимается уже ручная пауза
  const later = historyItems(rows([["hold_auto", "HOLD: проверка вернула 2 раз"], ["hold_owner", "HOLD: подожди"], ["resume", "снята с hold"]]));
  assert.ok(later.every((it) => it.type !== "reset"));
});

test("historyItems + escalate: поздний bounced после approve — неудача, повышение", () => {
  const items = historyItems(
    rows([
      ["note", "модель: a", { id: 1 }],
      ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ: нет теста"],
      ["note", "модель: a", { id: 2 }],
      ["to_review", "готово, ждёт проверки"],
      ["approve", "ОДОБРЕНО"],
      ["bounced", "СЛИЯНИЕ НЕ ПРОШЛО: конфликт"],
    ]),
  );
  const e = escalate("easy", items, 2);
  assert.equal(e.level, "normal");
  assert.deepEqual(e.pending?.reasons, ["возврат с проверки", "слияние не прошло"]);
});

test("owner_return — неудача «возврат владельцем»: две попытки подряд при пороге 2 поднимают уровень", () => {
  const items = historyItems(
    rows([
      ["note", "модель: a", { id: 1 }],
      ["done", "готово"],
      ["owner_return", "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь\n- a.ts:1 — x"],
      ["note", "модель: a", { id: 2 }],
      ["done", "готово"],
      ["owner_return", "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: замечания к строкам"],
    ]),
  );
  const view = items.map((it) => (it.type === "attempt" ? `${it.attempt.outcome}:${it.attempt.reasons.join("|")}` : "reset"));
  assert.deepEqual(view, ["failed:возврат владельцем", "failed:возврат владельцем"]);
  const e = escalate("easy", items, 2);
  assert.equal(e.level, "normal");
  assert.deepEqual(e.pending?.reasons, ["возврат владельцем", "возврат владельцем"]);
  assert.equal(escalate("easy", items, 3).level, "easy");
});

test("попытки проверяющего не считаются попытками исполнителя", () => {
  const items = historyItems(
    rows([
      ["note", "проверка", { id: 1, role: "reviewer" }],
      ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ: x", { id: 1, role: "reviewer" }],
      ["note", "проверка", { id: 2, role: "reviewer" }],
      ["reject", "ВОЗВРАЩЕНА С ПРОВЕРКИ: y", { id: 2, role: "reviewer" }],
    ]),
  );
  assert.deepEqual(items, []);
  assert.equal(escalate("easy", items, 2).level, "easy");
});

// --- тексты ---

test("raiseNote", () => {
  const r = { from: "easy", to: "normal", failures: 2, reasons: ["возврат с проверки", "завершился, не закрыв задачу"] } as const;
  assert.equal(
    raiseNote({ ...r, reasons: [...r.reasons] }, "claude-sonnet-5-5"),
    "модель повышена: лёгкая → обычная (claude-sonnet-5-5), потому что 2 раза подряд не справилась на уровне «лёгкая»: возврат с проверки, завершился, не закрыв задачу",
  );
  assert.ok(!raiseNote({ ...r, reasons: [] }).includes("("));
  assert.ok(raiseNote({ from: "normal", to: "hard", failures: 5, reasons: [] }).includes("5 раз подряд"));
});

test("exhaustedReason: метка, число, модель, причины, совет владельцу; не похоже на «не закрыв»", () => {
  const text = exhaustedReason({ failures: 2, reasons: ["возврат с проверки", "завершился, не закрыв задачу"] }, "claude-opus-5-5");
  assert.ok(text.startsWith(EXHAUSTED_MARK), text);
  assert.ok(text.includes("2 раза"), text);
  assert.ok(text.includes("claude-opus-5-5"), text);
  assert.ok(text.includes("возврат с проверки, не закрыл задачу"), text);
  assert.ok(text.toLowerCase().includes("разрежьте задачу, допишите контекст или укажите модель в задаче явно"), text);
  assert.ok(text.includes("ещё 2 попытки на сложной"), text);
  assert.ok(!text.includes("завершился, не закрыв задачу"), text);
  // пауза с этим текстом — reset, а не неудача
  const hold = `HOLD: ${text}`;
  const kind = eventKind(hold, "sheber");
  assert.equal(kind, "hold_auto");
  assert.deepEqual(historyItems(rows([["note", "м", { id: 1, level: "hard" }], [kind, hold]])).map((i) => i.type), ["attempt", "reset"]);
  const items = historyItems(rows([["note", "м", { id: 1, level: "hard" }], [kind, hold]]));
  assert.ok(items[0].type === "attempt" && items[0].attempt.outcome === "neutral");
});
