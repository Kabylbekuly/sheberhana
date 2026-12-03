import { afterEach, expect, test, vi } from "vitest";
import { RunnerSchema } from "@sheberhana/shared";
import * as api from "./runs.ts";
import { qk } from "./index.ts";
import { ID, P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { run, runner } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

checkCases([
  ["listRuns", () => api.listRuns(1, ID), "GET", `${P}/runs?task=${ID}`, undefined, [{ run: run(), usage: null }]],
  ["startRunners", () => api.startRunners(1, { count: 2 }), "POST", `${P}/runners`, { count: 2 }, { started: ["dev-1"] }],
  ["listRunners", () => api.listRunners(1), "GET", `${P}/runners`, undefined, []],
  ["getRunnerLog", () => api.getRunnerLog(1, "dev-1"), "GET", `${P}/runners/dev-1/log`, undefined, { lines: ["a"] }],
  ["stopRunners", () => api.stopRunners(1, "dev-1"), "POST", `${P}/runners/stop`, { name: "dev-1" }, { stopped: ["dev-1"] }],
  ["reap", () => api.reap(1, 30), "POST", `${P}/reap`, { minutes: 30 }, { returned: [] }],
  ["merge", () => api.merge(1), "POST", `${P}/merge`, {}, [{ id: ID, result: "merged", message: "ок" }]],
  ["startAgent", () => api.startAgent(1, { agent_id: 3 }), "POST", `${P}/runners/agent`, { agent_id: 3 }, { started: ["dev-1"] }],
  ["listAllRunners", () => api.listAllRunners(), "GET", "/api/runners", undefined, [runner(), runner({ project_id: 2, name: "dev-2" })]],
  ["stopAllRunners", () => api.stopAllRunners(), "POST", "/api/runners/stop", {},
    { stopped: [{ project_id: 1, name: "dev-1" }] }],
]);

test("ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/projects/1/runners/x/log": { lines: [1] } });
  await expect(api.getRunnerLog(1, "x")).rejects.toThrow();
  mockApi({ "GET /api/runners": [{ name: "dev-1" }] });
  await expect(api.listAllRunners()).rejects.toThrow();
});

test("getWaiting — причины ожидания и загрузка проекта; ответ не по схеме — ошибка", async () => {
  const body = {
    tasks: [{ task_id: ID, kind: "dep", text: `ждёт ${ID}`, blocker_id: ID }],
    load: {
      runners: { live: 2, idle: 1, max: 10 },
      auto_start: true,
      engines: [{ engine: "claude", busy: 6, limit: 6 }],
      checks: { full: { running: 2, waiting: 1, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 }, running: 2, waiting: 1 },
    },
  };
  const { calls } = mockApi({ "GET /api/projects/1/waiting": body });
  await expect(api.getWaiting(1)).resolves.toEqual(body);
  expect(calls[0]).toMatchObject({ method: "GET", url: "/api/projects/1/waiting" });
  mockApi({ "GET /api/projects/1/waiting": { ...body, tasks: [{ task_id: ID, kind: "weather", text: "?" }] } });
  await expect(api.getWaiting(1)).rejects.toThrow();
  // под ключом исполнителей проекта: событие исполнителя перечитывает и причины
  expect(qk.waiting(1).slice(0, 2)).toEqual(qk.runners(1));
});

test("getRunLog — текст", async () => {
  const { calls } = mockApi({
    "GET /api/projects/1/runs/7/log": () => new Response("строка 1\nстрока 2\n", { headers: { "Content-Type": "text/plain" } }),
  });
  await expect(api.getRunLog(1, 7)).resolves.toBe("строка 1\nстрока 2\n");
  expect(calls[0]).toMatchObject({ method: "GET", url: "/api/projects/1/runs/7/log" });
});

test("ключи запросов запусков и исполнителей", () => {
  expect(qk.runs(1)).toEqual(["runs", 1]);
  expect(qk.runs(1, ID)).toEqual(["runs", 1, ID]);
  expect(qk.allRunners()).toEqual(["runners", "all"]);
});

test("образец исполнителя проходит схему", () => {
  expect(() => RunnerSchema.parse(runner())).not.toThrow();
});
