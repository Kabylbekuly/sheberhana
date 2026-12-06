import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerEvent, Task, Usage } from "@sheberhana/shared";
import { draftReady, judgeBlocker, pickReview, rejectOutcome, reportOk, reviewTakeBlocker } from "../src/core/review.ts";
import { budgetOver, fmtTok, usageLine } from "../src/core/budget.ts";
import { EventBus } from "../src/core/bus.ts";

function task(over: Partial<Task> = {}): Task {
  return {
    id: "SPR-3-SERVER-A",
    project_id: 1,
    title: "t",
    sprint: 3,
    area: "SERVER",
    priority: "P1",
    status: "review",
    branch: "task/SPR-3-SERVER-A",
    scope: ["a"],
    depends_on: [],
    check: "true",
    cost: 0,
    tokens: 0,
    returns: 0,
    owner: "dev-1",
    created: "2026-01-01 00:00",
    updated: "2026-01-01 00:00",
    ...over,
  };
}

const body = (itog: string, crit: string) =>
  `## Цель\nx\n\n## Критерии готовности\n${crit}\n\n## Итог\n${itog}\n\n## Журнал\n- a\n`;

test("reportOk", () => {
  assert.equal(reportOk(body("", "- [x] a")), false);
  assert.equal(reportOk(body("<!-- Заполняет исполнитель -->", "- [x] a")), false);
  assert.equal(reportOk(body("<!-- многострочный\nшаблон\n-->", "- [x] a")), false);
  assert.equal(reportOk(body("сделано", "- [x] a\n- [ ] b")), false);
  assert.equal(reportOk(body("сделано", "- [x] a\n- [x] b")), true);
});

test("English review headings accept completed criteria and reject open criteria or empty summaries", () => {
  for (const criteria of ["Done when", "ACCEPTANCE CRITERIA", "definition of done"]) {
    for (const summary of ["Summary", "RESULT"]) {
      const body = (item: string, result: string) => `## Goal\nShip.\n## ${criteria}\n${item}\n## ${summary}\n${result}\n## Other\nUnrelated.`;
      assert.equal(reportOk(body("- [x] tested", "Done.")), true);
      assert.equal(reportOk(body("- [ ] tested", "Done.")), false);
      for (const empty of ["", "<!-- template -->", "<!--\ntemplate\n-->"]) {
        assert.equal(reportOk(body("- [x] tested", empty)), false);
      }
      assert.equal(draftReady(["a"], body("- [ ] tested", "")), true);
      assert.equal(draftReady(["a"], body("- [x] tested", "")), false);
    }
  }
});

test("draftReady", () => {
  assert.equal(draftReady(["a"], body("", "- [ ] a")), true);
  assert.equal(draftReady(["-"], body("", "- [ ] a")), true);
  assert.equal(draftReady([], body("", "- [ ] a")), false);
  assert.equal(draftReady(["a"], body("", "- [ ] ")), false);
  assert.equal(draftReady(["a"], body("", "- [x] a")), false);
});

test("взять на проверку", () => {
  assert.equal(reviewTakeBlocker(task(), "dev-2"), null);
  assert.match(reviewTakeBlocker(task(), "dev-1")!, /автор задачи, свою работу проверяет другой исполнитель/);
  assert.equal(reviewTakeBlocker(task({ reviewer: "dev-3" }), "dev-2"), "SPR-3-SERVER-A уже проверяет dev-3");
  assert.equal(reviewTakeBlocker(task({ reviewer: "dev-2" }), "dev-2"), null);
  assert.ok(reviewTakeBlocker(task({ status: "work" }), "dev-2"));
});

test("pickReview", () => {
  const all = [
    task({ id: "SPR-3-SERVER-C", priority: "P2" }),
    task({ id: "SPR-3-SERVER-B", priority: "P1", reviewer: "x" }),
    task({ id: "SPR-3-WEB-D", priority: "P1", area: "WEB" }),
    task({ id: "SPR-3-SERVER-E", priority: "P1", owner: "dev-2" }),
    task({ id: "SPR-3-SERVER-F", status: "work", priority: "P0" }),
  ];
  assert.equal(pickReview(all, "dev-2")?.id, "SPR-3-WEB-D");
  assert.equal(pickReview(all, "dev-2", "SERVER")?.id, "SPR-3-SERVER-C");
  assert.equal(pickReview(all, "dev-2", "NOPE"), null);
});

test("judgeBlocker", () => {
  assert.equal(judgeBlocker(task(), "dev-2"), null);
  assert.match(judgeBlocker(task(), "dev-1")!, /одобрить или вернуть её может только другой исполнитель/);
  assert.equal(judgeBlocker(task({ reviewer: "dev-3" }), "dev-2"), "SPR-3-SERVER-A проверяет dev-3, решение выносит он");
});

test("rejectOutcome", () => {
  assert.deepEqual(rejectOutcome(0), { returns: 1, to: "new", counted: 1 });
  assert.deepEqual(rejectOutcome(1), { returns: 2, to: "hold", holdReason: "проверка вернула 2 раз", counted: 2 });
  assert.deepEqual(rejectOutcome(0, 1), { returns: 1, to: "hold", holdReason: "проверка вернула 1 раз", counted: 1 });
  // после снятия с паузы по пределу в предел идут только новые возвраты; returns растёт дальше
  assert.deepEqual(rejectOutcome(2, 2, 0), { returns: 3, to: "new", counted: 1 });
  assert.deepEqual(rejectOutcome(3, 2, 1), { returns: 4, to: "hold", holdReason: "проверка вернула 2 раз", counted: 2 });
});

test("budgetOver и fmtTok", () => {
  const s = "2026-11-25 10:00:00";
  assert.equal(budgetOver({ cost_usd: 0.5, tokens: 0 }, { usd: 0.3 }, s), "потрачено $0.50 из $0.30 с " + s);
  assert.equal(
    budgetOver({ cost_usd: 0, tokens: 1350 }, { tokens: 1000 }, s),
    "потрачено 1 тыс. токенов из 1 тыс. с " + s,
  );
  assert.match(budgetOver({ cost_usd: 0, tokens: 1350 }, { tokens: 1000 }, s)!, /токенов/);
  assert.equal(budgetOver({ cost_usd: 0.3, tokens: 1000 }, { usd: 0.3, tokens: 1000 }, s), null);
  assert.equal(budgetOver({ cost_usd: 9, tokens: 9 }, {}, s), null);
  assert.match(budgetOver({ cost_usd: 1, tokens: 5000 }, { usd: 0.5, tokens: 1 }, s)!, /\$1\.00/);
  assert.equal(fmtTok(999), "999");
  assert.equal(fmtTok(1500), "2 тыс.");
  assert.equal(fmtTok(2500000), "2.5 млн");
});

test("usageLine", () => {
  const u: Usage = {
    run_id: 1,
    status: "ok",
    turns: 7,
    input: 1000,
    output: 500,
    cache_read: 2000,
    cache_write: 500,
    cost_usd: 0.12,
    model: "sonnet",
  };
  assert.equal(
    usageLine("claude", u, 125),
    "claude sonnet · 4 тыс. токенов (вход 1 тыс., выход 500, кэш 2 тыс.) · $0.12 · 7 шагов · 2 мин 5 с",
  );
});

test("EventBus", () => {
  const bus = new EventBus();
  const ev = { type: "runner.state", project_id: 1, name: "a", task_id: null, alive: true, idle: true } as ServerEvent;
  const got: string[] = [];
  bus.on(() => {
    throw new Error("boom");
  });
  const off = bus.on((e) => got.push(e.type));
  assert.doesNotThrow(() => bus.emit(ev));
  assert.deepEqual(got, ["runner.state"]);
  off();
  bus.emit(ev);
  assert.equal(got.length, 1);
});
