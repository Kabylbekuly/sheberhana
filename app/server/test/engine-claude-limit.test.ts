import { test } from "node:test";
import assert from "node:assert/strict";
import { nowSecond } from "../src/core/time.ts";
import { parseLine, parseLimitWindows } from "../src/engines/claude.ts";

const SAMPLE = `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795780800,"rateLimitType":"seven_day",
 "unifiedWindows":{"seven_day":{"utilization":0.66,"resetsAt":1795780800,"status":"allowed"}}}}`;

test("rate_limit_event: окно seven_day с долей 0..1 и временем сброса в местном времени сервиса", () => {
  const r = parseLine(SAMPLE);
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.limits, [{ window: "seven_day", utilization: 0.66, resets_at: nowSecond(new Date(1795780800 * 1000)) }]);
  assert.match(r.limits![0]!.resets_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("rate_limit_event: несколько окон; битые окна молча пропускаются", () => {
  const line = `{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{
    "five_hour":{"utilization":0.1,"resetsAt":1795700000},
    "seven_day":{"utilization":"0.5","resetsAt":1795780800},
    "opus":{"utilization":0.2},
    "bad":{"utilization":-1,"resetsAt":1795780800},
    "zero":{"utilization":0,"resetsAt":1795780800}
  }}}`;
  const limits = parseLine(line).limits ?? [];
  assert.deepEqual(
    limits.map((w) => [w.window, w.utilization]),
    [["five_hour", 0.1], ["zero", 0]],
  );
});

test("rate_limit_event: без годных окон или не в том формате — события нет", () => {
  assert.equal(parseLine(`{"type":"rate_limit_event"}`).limits, undefined);
  assert.equal(parseLine(`{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"resetsAt":1795780800}}}}`).limits, undefined);
  assert.equal(parseLine(`{"type":"rate_limit_event","rate_limit_info":"нет"}`).limits, undefined);
  assert.deepEqual(parseLimitWindows({ type: "rate_limit_event" }), []);
});

test("rate_limit_event не мешает разбору result и assistant", () => {
  assert.equal(parseLine(`{"type":"result","subtype":"success"}`).result?.subtype, "success");
  const r = parseLine(`{"type":"assistant","message":{"content":[{"type":"text","text":"привет"}]}}`);
  assert.deepEqual(r.events, [{ type: "text", text: "привет" }]);
  assert.equal(r.limits, undefined);
});
