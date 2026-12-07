import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../../src/core/bus.ts";
import { runnerExit, until } from "./scenario.ts";

// Ожидания сценариев: выход исполнителя по событию, а не опросом; until — короткий шаг и понятная ошибка.

const exitEvent = { type: "runner.state", project_id: 1, name: "fake-1", task_id: null, alive: false, idle: false } as const;

/** Шина, которая считает живые подписки: ожидание обязано отписаться. */
function countingBus() {
  const bus = new EventBus();
  let subs = 0;
  const on = bus.on.bind(bus);
  bus.on = (fn) => {
    subs++;
    const off = on(fn);
    return () => {
      subs--;
      off();
    };
  };
  return { bus, subs: () => subs };
}

test("runnerExit: выход исполнителя будит сразу, задолго до резервного шага, и снимает подписку", async () => {
  const { bus, subs } = countingBus();
  const t0 = performance.now();
  const p = runnerExit(bus, 10_000);
  assert.equal(subs(), 1);
  setTimeout(() => bus.emit(exitEvent), 10);
  await p;
  assert.ok(performance.now() - t0 < 2000, "ждал резервного шага вместо события");
  assert.equal(subs(), 0, "подписка не снята");
});

test("runnerExit: живой исполнитель и другие события не будят; резервный шаг будит и снимает подписку", async () => {
  const { bus, subs } = countingBus();
  let woke = false;
  const p = runnerExit(bus, 150).then(() => {
    woke = true;
  });
  bus.emit({ ...exitEvent, alive: true });
  bus.emit({ type: "task.updated", project_id: 1, task_id: "T-1" } as unknown as Parameters<EventBus["emit"]>[0]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(woke, false, "проснулся от события живого исполнителя");
  await p;
  assert.equal(woke, true);
  assert.equal(subs(), 0, "подписка не снята после резервного шага");
});

test("runnerExit: проверка после события идёт на следующем витке, когда пул уже снял alive", async () => {
  const bus = new EventBus();
  let alive = true;
  const p = runnerExit(bus, 10_000);
  // как в pool.ts: событие внутри исполнителя, alive снимается в then() — микрозадачей после события
  void Promise.resolve()
    .then(() => bus.emit(exitEvent))
    .then(() => {
      alive = false;
    });
  await p;
  assert.equal(alive, false, "ожидание вернулось раньше, чем пул снял alive");
});

test("until: ждёт истинного условия и падает с описанием по истечении срока", async () => {
  let n = 0;
  await until(() => ++n >= 3, "не дождались", 1000, 1);
  assert.equal(n, 3);
  await until(async () => true, "сразу");
  await assert.rejects(until(() => false, "условие не наступило", 30, 5), /^Error: условие не наступило \(ждали 30 мс\)$/);
});
