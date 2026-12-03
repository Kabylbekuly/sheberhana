import { afterEach, expect, test, vi } from "vitest";
import * as api from "./ratings.ts";
import { qk } from "./index.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("оценка: адреса, тело и ключи запросов", async () => {
  const { calls } = mockApi({
    "GET /api/ratings": [],
    "GET /api/ratings/agents/3": { row: null, tasks: [] },
    "GET /api/projects/1/tasks/SPR-1-WEB-ADD_X/rating": [],
    "POST /api/projects/1/tasks/SPR-1-WEB-ADD_X/rating": { nope: 1 },
  });
  await api.getRatings({ days: 7, complexity: "hard" });
  await api.getRatings();
  await api.getTaskRating(1, "SPR-1-WEB-ADD_X");
  await expect(api.getAgentRating(3)).rejects.toThrow(); // row: null — не по схеме
  await expect(api.rateTask(1, "SPR-1-WEB-ADD_X", 4, "мелочи")).rejects.toThrow();
  expect(calls.map((c) => c.url)).toContain("/api/ratings?days=7&complexity=hard");
  expect(calls.map((c) => c.url)).toContain("/api/ratings");
  expect(calls.find((c) => c.method === "POST")?.body).toEqual({ stars: 4, text: "мелочи" });
  expect(qk.agentRating(3)[0]).toBe("ratings");
  expect(qk.taskRating(1, "A")[0]).toBe("ratings");
  expect(qk.ratings({ days: 7 })[0]).toBe("ratings");
});
