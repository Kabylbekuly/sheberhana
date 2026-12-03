import { afterEach, expect, test, vi } from "vitest";
import * as api from "./exams.ts";
import { qk } from "./index.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const EXAM = {
  id: 3,
  project_id: 1,
  engine: "claude",
  model: "claude-sonnet-5-5",
  size: 5,
  complexity: null,
  budget_usd: 10,
  status: "running",
  reason: "",
  cost_usd: 0,
  started: "2026-11-30 12:00:00",
  finished: null,
  items: [],
  summary: [],
};

test("экзамены: адреса, тело и ключи запросов", async () => {
  const { calls } = mockApi({
    "GET /api/projects/1/exams": [EXAM],
    "POST /api/projects/1/exams": EXAM,
    "GET /api/exams/3": EXAM,
    "POST /api/exams/3/stop": { ...EXAM, status: "stopped", finished: "2026-11-30 12:05:00" },
    "GET /api/exams/4": { id: 4 },
  });
  await expect(api.listExams(1)).resolves.toEqual([EXAM]);
  await expect(api.startExam(1, { engine: "claude", model: "claude-sonnet-5-5", size: 5, budget_usd: 10 })).resolves.toEqual(EXAM);
  await expect(api.getExam(3)).resolves.toEqual(EXAM);
  await expect(api.stopExam(3)).resolves.toMatchObject({ status: "stopped" });
  await expect(api.getExam(4)).rejects.toThrow(); // не по схеме
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "GET /api/projects/1/exams",
    "POST /api/projects/1/exams",
    "GET /api/exams/3",
    "POST /api/exams/3/stop",
    "GET /api/exams/4",
  ]);
  expect(calls[1]?.body).toEqual({ engine: "claude", model: "claude-sonnet-5-5", size: 5, budget_usd: 10 });
  expect(calls[3]?.body).toBeUndefined();
  expect(qk.exams(1)).toEqual(["exams", "project", 1]);
  expect(qk.exam(3)).toEqual(["exams", "one", 3]);
});
