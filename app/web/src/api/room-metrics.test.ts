import { afterEach, expect, test, vi } from "vitest";
import * as api from "./room-metrics.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";
import { roomMetrics } from "../pages/chat/report/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const R = "/api/projects/1/room";
const digest = {
  settings: { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "" },
  defaults: { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "30 9 * * 1" },
  runs: [{ kind: "group", slot: "2026-11-30 09:30:00", status: "sent", at: "2026-11-30 09:30:01", note: "" }],
};

checkCases([
  ["getRoomMetrics", () => api.getRoomMetrics(1), "GET", `${R}/metrics`, undefined, roomMetrics()],
  ["getRoomMetrics период", () => api.getRoomMetrics(1, { from: "2026-11-01", to: "2026-11-30" }), "GET", `${R}/metrics?from=2026-11-01&to=2026-11-30`, undefined, roomMetrics()],
  ["getRoomDigest", () => api.getRoomDigest(1), "GET", `${R}/digest`, undefined, digest],
  ["setRoomDigest", () => api.setRoomDigest(1, { group_cron: "" }), "PUT", `${R}/digest`, { group_cron: "" }, digest],
  ["previewRoomDigest", () => api.previewRoomDigest(1, "owner"), "POST", `${R}/digest/preview`, { kind: "owner" }, { kind: "owner", text: "Утро" }],
]);

test("адрес CSV с тем же периодом и ключи под префиксом чата", () => {
  expect(api.roomMetricsCsvUrl(1)).toBe(`${R}/metrics.csv`);
  expect(api.roomMetricsCsvUrl(1, { from: "2026-11-01" })).toBe(`${R}/metrics.csv?from=2026-11-01`);
  expect(qk.roomMetrics(1, { from: "a", to: "b" })).toEqual(["room", 1, "metrics", "a", "b"]);
  expect(qk.roomDigest(1)).toEqual(["room", 1, "digest"]);
});
