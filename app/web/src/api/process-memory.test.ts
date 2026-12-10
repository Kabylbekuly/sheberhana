import { afterEach, expect, test, vi } from "vitest";
import { getProcessMemory, processMemoryKeys } from "./process-memory.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => vi.unstubAllGlobals());

const snapshot = {
  state: "fresh",
  sampled_at: "2026-12-10 18:00:00",
  metric: "footprint",
  partial: false,
  totals: { runners: 1024, checks: null, external: 2048 },
  consumers: [{ kind: "runner", key: "1:dev-1", project_id: 1, runner: "dev-1", run_id: 7, name: "claude", pid: 10, bytes: 1024, metric: "footprint", sampled_at: null, partial: false }],
};

test("снимок памяти: путь, метод и разбор ответа", async () => {
  const { calls } = mockApi({ "GET /api/engines/process-memory": snapshot });
  expect(await getProcessMemory()).toEqual(snapshot);
  expect(calls).toEqual([{ method: "GET", url: "/api/engines/process-memory", body: undefined }]);
});

test("ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/engines/process-memory": { ...snapshot, state: "wat" } });
  await expect(getProcessMemory()).rejects.toThrow();
});

test("ключ запроса общий и стабильный", () => {
  expect(processMemoryKeys.snapshot()).toEqual(["engines", "process-memory"]);
});
