import { test } from "node:test";
import assert from "node:assert/strict";
import { DurationStatsSchema, RoomMetricsQuerySchema, csvField, csvRow } from "../src/index.ts";

// Метрики чата (SPR-47-SERVER-ROOM_METRICS): границы периода и поля CSV по RFC 4180.

test("период: день или дата со временем, иное — ошибка", () => {
  assert.deepEqual(RoomMetricsQuerySchema.parse({}), {});
  assert.deepEqual(RoomMetricsQuerySchema.parse({ from: "2026-12-01", to: "2026-12-07 18:00:00" }), { from: "2026-12-01", to: "2026-12-07 18:00:00" });
  for (const bad of ["вчера", "2026-12-1", "2026-12-01T10:00:00", "2026-12-01 10:00"]) {
    assert.equal(RoomMetricsQuerySchema.safeParse({ from: bad }).success, false, bad);
  }
});

test("CSV: кавычки удваиваются, поле с запятой, кавычкой или переводом строки — в кавычках", () => {
  assert.equal(csvField("просто"), "просто");
  assert.equal(csvField(null), "");
  assert.equal(csvField(1.5), "1.5");
  assert.equal(csvField("a,b"), '"a,b"');
  assert.equal(csvField('он сказал "да"'), '"он сказал ""да"""');
  assert.equal(csvField("две\nстроки"), '"две\nстроки"');
  assert.equal(csvField("cr\rlf"), '"cr\rlf"');
  assert.equal(csvRow(["a", null, 'x"y']), 'a,,"x""y"\r\n');
});

test("длительности: пустые — null", () => {
  assert.equal(DurationStatsSchema.safeParse({ count: 0, median_s: null, p90_s: null, mean_s: null }).success, true);
  assert.equal(DurationStatsSchema.safeParse({ count: 1, median_s: -1, p90_s: null, mean_s: null }).success, false);
});
