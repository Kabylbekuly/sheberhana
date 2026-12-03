import { test } from "node:test";
import assert from "node:assert/strict";
import { AgyStream, agyNetworkFailure } from "../src/engines/antigravity.ts";

const step = (index: number | string, state: string, command: string) =>
  JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: "c", step_index: index, state, step_type: "run_command", tool_name: "bash", tool_info: { command } },
  });

test("AgyStream: два шага bash с числовыми step_index 0 и 1 — оба в выводе, steps = 2", () => {
  const s = new AgyStream();
  const out = [step(0, "RUNNING", "ls"), step(0, "DONE", "ls"), step(1, "RUNNING", "git status"), step(1, "DONE", "git status")]
    .flatMap((l) => s.line(l));
  assert.deepEqual(out, [
    { type: "step", tool: "bash", text: "ls" },
    { type: "step", tool: "bash", text: "git status" },
  ]);
  assert.equal(s.steps, 2);
});

test("AgyStream: строковый step_index тоже различает шаги, повтор того же шага не считается", () => {
  const s = new AgyStream();
  const out = [step("0", "RUNNING", "ls"), step("0", "DONE", "ls"), step("1", "DONE", "pwd")].flatMap((l) => s.line(l));
  assert.deepEqual(out.map((e) => (e.type === "step" ? e.text : "")), ["ls", "pwd"]);
  assert.equal(s.steps, 2);
});

// шаг без tool_info: показывается только по концу шага (DONE, ERROR, CANCELED, CLEARED, INVALID)
const bare = (index: number, state: string) =>
  JSON.stringify({ event: "step_update", step_update: { step_index: index, state, step_type: "run_command", tool_name: "bash" } });

for (const state of ["CANCELED", "INVALID"]) {
  test(`AgyStream: шаг без tool_info в состоянии ${state} считается законченным — показан и посчитан`, () => {
    const s = new AgyStream();
    assert.deepEqual(s.line(bare(0, "RUNNING")), [], "до конца шага без текста — не показываем");
    // и с префиксом CORTEX_STEP_STATUS_, как его шлёт agy
    assert.deepEqual(s.line(bare(0, `CORTEX_STEP_STATUS_${state}`)), [{ type: "step", tool: "bash", text: "" }]);
    assert.equal(s.steps, 1);
  });
}

test("agyNetworkFailure: ECONNREFUSED и ETIMEDOUT до первого шага — сетевой сбой", () => {
  for (const err of ["connect ECONNREFUSED 127.0.0.1:443", "read ETIMEDOUT"]) {
    assert.equal(agyNetworkFailure(new AgyStream(), { type: "end", exit_code: 1, error: err }, ""), true, err);
    // то же в stderr
    assert.equal(agyNetworkFailure(new AgyStream(), { type: "end", exit_code: 1 }, `error: ${err}`), true, err);
  }
  // контроль: без этих слов — не сетевой сбой
  assert.equal(agyNetworkFailure(new AgyStream(), { type: "end", exit_code: 1, error: "read failed 127.0.0.1:443" }, ""), false);
});
