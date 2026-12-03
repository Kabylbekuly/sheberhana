import { afterEach, expect, test, vi } from "vitest";
import * as api from "./engines.ts";
import { qk } from "./index.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const settings = { window: 20, min_runs: 5, max_failure_share: 0.25, overrides: { "antigravity/gemini-4-neon-high": "unreliable" as const } };
const item = {
  engine: "antigravity",
  model: "gemini-4-neon-high",
  runs: 10,
  failures: 4,
  share: 0.4,
  streak: 0,
  kinds: { start: 1, quit: 3 },
  unreliable: true,
  source: "override" as const,
  last_failure: { time: "2026-12-02 05:10:00", kind: "quit" as const, text: "Next, I will…" },
};
const view = { settings, items: [item] };

test("надёжность движков: пути, методы, тела и разбор ответов", async () => {
  const { calls } = mockApi({
    "GET /api/engines/reliability": view,
    "PUT /api/engines/reliability/settings": view,
  });
  expect(await api.getEngineReliability()).toEqual(view);
  expect(await api.updateReliabilitySettings(settings)).toEqual(view);
  expect(calls).toEqual([
    { method: "GET", url: "/api/engines/reliability", body: undefined },
    { method: "PUT", url: "/api/engines/reliability/settings", body: settings },
  ]);
});

test("надёжность движков: ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/engines/reliability": { settings, items: [{ ...item, source: "maybe" }] } });
  await expect(api.getEngineReliability()).rejects.toThrow();
  mockApi({ "GET /api/engines/reliability": { items: [] } });
  await expect(api.getEngineReliability()).rejects.toThrow();
  mockApi({ "PUT /api/engines/reliability/settings": { settings: { ...settings, max_failure_share: 2 }, items: [] } });
  await expect(api.updateReliabilitySettings(settings)).rejects.toThrow();
});

test("ключи запросов надёжности", () => {
  expect(api.enginesKeys.reliability()).toEqual(["engines", "reliability"]);
  expect(qk.reliability()).toEqual(["engines", "reliability"]);
  expect(qk.reliability().slice(0, 1)).toEqual([...qk.engines()]);
});
