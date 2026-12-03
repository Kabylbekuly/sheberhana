import { afterEach, expect, test, vi } from "vitest";
import {
  OrchestraBuildSchema,
  OrchestraDetailSchema,
  OrchestraListItemSchema,
  OrchestraMessageSchema,
  OrchestraRoleSchema,
  OrchestraSchema,
} from "@sheberhana/shared";
import * as api from "./orchestras.ts";
import { listIdeas } from "./ideas.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { json, mockApi } from "../test/helpers.tsx";
import {
  orchestra,
  orchestraBuild,
  orchestraDetail,
  orchestraListItem,
  orchestraMessage,
  orchestraRole,
} from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const NEW_ROLE = {
  key: "tester",
  title: "Тестировщик",
  rights: "reviewer" as const,
  phase: "review" as const,
  instruction: "Проверь вход по почте",
  model: { engine: "claude", id: "claude-sonnet-5-5" },
};

checkCases([
  ["createOrchestra", () => api.createOrchestra(1, { goal: "Сделать вход по почте", autopilot: true }), "POST",
    `${P}/orchestras`, { goal: "Сделать вход по почте", autopilot: true }, orchestra({ autopilot: true })],
  ["listOrchestras", () => api.listOrchestras(1), "GET", `${P}/orchestras`, undefined,
    [orchestraListItem(), orchestraListItem({ id: 8, status: "done", build: 2 })]],
  ["listOrchestras идеи", () => api.listOrchestras(1, "idea"), "GET", `${P}/orchestras?kind=idea`, undefined,
    [orchestraListItem({ kind: "idea" })]],
  ["createOrchestra идея", () => api.createOrchestra(1, { kind: "idea", goal: "Вход по коду" }), "POST",
    `${P}/orchestras`, { kind: "idea", goal: "Вход по коду" }, orchestra({ kind: "idea" })],
  ["ideaToOrchestra", () => api.ideaToOrchestra(7), "POST", "/api/orchestras/7/to-orchestra", {},
    orchestra({ id: 8, kind: "build", source_id: 7 })],
  ["ideaToOrchestra с целью", () => api.ideaToOrchestra(7, "Сделать вход"), "POST", "/api/orchestras/7/to-orchestra",
    { goal: "Сделать вход" }, orchestra({ id: 8, kind: "build", source_id: 7 })],
  ["getOrchestra", () => api.getOrchestra(7), "GET", "/api/orchestras/7", undefined, orchestraDetail()],
  ["getOrchestra с sop_draft", () => api.getOrchestra(7), "GET", "/api/orchestras/7", undefined,
    orchestraDetail({
      build: orchestraBuild({
        sop_draft: { revision: 1, spec: ["Вход по почте"], contract: ["POST /api/login"], tasks: ["backend: API"] },
      }),
    })],
  ["getOrchestra сборка", () => api.getOrchestra(7, 2), "GET", "/api/orchestras/7?build=2", undefined,
    orchestraDetail({ build: orchestraBuild({ id: 12, number: 2 }) })],
  ["sendOrchestraMessage", () => api.sendOrchestraMessage(7, { text: "Пароль не нужен", to: ["analyst"], reply_to: 31 }),
    "POST", "/api/orchestras/7/messages", { text: "Пароль не нужен", to: ["analyst"], reply_to: 31 },
    orchestraMessage({ id: 32, author: "owner", to: ["analyst"], text: "Пароль не нужен", reply_to: 31, run_id: null })],
  ["approveOrchestraTeam", () => api.approveOrchestraTeam(7), "POST", "/api/orchestras/7/team/approve", {},
    orchestraDetail()],
  ["addOrchestraRole", () => api.addOrchestraRole(7, NEW_ROLE), "POST", "/api/orchestras/7/roles", NEW_ROLE,
    orchestraRole({ id: 23, key: "tester", title: "Тестировщик", phase: "review", from_role: null, knowledge: [] })],
  ["updateOrchestraRole", () => api.updateOrchestraRole(7, "analyst", { instruction: "Короче", phase: "build" }), "PATCH",
    "/api/orchestras/7/roles/analyst", { instruction: "Короче", phase: "build" },
    orchestraRole({ instruction: "Короче", phase: "build" })],
  ["pauseOrchestra", () => api.pauseOrchestra(7), "POST", "/api/orchestras/7/pause", {}, orchestra({ status: "paused" })],
  ["resumeOrchestra", () => api.resumeOrchestra(7), "POST", "/api/orchestras/7/resume", {}, orchestra()],
  ["stopOrchestra", () => api.stopOrchestra(7), "POST", "/api/orchestras/7/stop", {}, orchestra({ status: "stopped" })],
  ["updateOrchestra", () => api.updateOrchestra(7, { autopilot: true, max_rounds: 20 }), "PATCH", "/api/orchestras/7",
    { autopilot: true, max_rounds: 20 }, orchestra({ autopilot: true, max_rounds: 20 })],
  ["rebuildOrchestra", () => api.rebuildOrchestra(7, { mode: "continue", text: "Добавьте вход по телефону" }), "POST",
    "/api/orchestras/7/rebuild", { mode: "continue", text: "Добавьте вход по телефону" },
    orchestraDetail({
      build: orchestraBuild({ id: 12, number: 2 }),
      builds: [{ number: 1, status: "rebuilt" }, { number: 2, status: "running" }],
    })],
  ["launchOrchestraSwarm", () => api.launchOrchestraSwarm(7), "POST", "/api/orchestras/7/swarm", {},
    orchestraDetail({ orchestra: orchestra({ status: "swarm", plan_id: 5 }), stage: "swarm" })],
  ["retryOrchestraResult", () => api.retryOrchestraResult(7), "POST", "/api/orchestras/7/result", {},
    orchestraDetail({ stage: "summary", result: { state: "running", plan_id: null, error: "" } })],
]);

test("ключи запросов оркестра", () => {
  expect(qk.orchestras(1)).toEqual(["orchestras", 1]);
  expect(qk.orchestras(1, "idea")).toEqual(["orchestras", 1, "idea"]);
  expect(qk.orchestra(7)).toEqual(["orchestra", 7, "last"]);
  expect(qk.orchestra(7, 2)).toEqual(["orchestra", 7, 2]);
});

test("образцы оркестра проходят схемы", () => {
  expect(OrchestraSchema.parse(orchestra())).toEqual(orchestra());
  expect(OrchestraBuildSchema.parse(orchestraBuild())).toEqual(orchestraBuild());
  expect(OrchestraRoleSchema.parse(orchestraRole())).toEqual(orchestraRole());
  expect(OrchestraMessageSchema.parse(orchestraMessage())).toEqual(orchestraMessage());
  expect(OrchestraDetailSchema.parse(orchestraDetail())).toEqual(orchestraDetail());
  expect(OrchestraListItemSchema.parse(orchestraListItem())).toEqual(orchestraListItem());
  expect(orchestra({ status: "paused" }).status).toBe("paused");
  const d = orchestraDetail();
  expect(d.roles.map((r) => r.phase)).toEqual(["need", "build"]);
  expect(d.messages.every((m) => m.build_id === d.build.id)).toBe(true);
});

test("deleteOrchestraRole — DELETE без тела, ответ 204; ошибка сервиса — ApiError", async () => {
  const { calls } = mockApi({ "DELETE /api/orchestras/7/roles/analyst": () => new Response(null, { status: 204 }) });
  await expect(api.deleteOrchestraRole(7, "analyst")).resolves.toBeUndefined();
  expect(calls).toEqual([{ method: "DELETE", url: "/api/orchestras/7/roles/analyst", body: undefined }]);
  mockApi({
    "DELETE /api/orchestras/7/roles/analyst": () =>
      json({ error: "conflict", message: "Команда уже одобрена — роли менять нельзя" }, 409),
  });
  await expect(api.deleteOrchestraRole(7, "analyst")).rejects.toMatchObject({
    status: 409,
    code: "conflict",
    message: "Команда уже одобрена — роли менять нельзя",
  });
});

test("getOrchestra: ответ старого сервиса без этапа и расхода читается со значениями по умолчанию", async () => {
  const { stage: _s, writing: _w, spent: _sp, spent_total: _t, result: _r, ...old } = orchestraDetail();
  mockApi({ "GET /api/orchestras/7": old });
  await expect(api.getOrchestra(7)).resolves.toEqual({
    ...old,
    stage: "team",
    writing: [],
    spent: {},
    spent_total: 0,
    result: { state: "none", plan_id: null, error: "" },
  });
});

test("ответы оркестра не по схеме — ошибка", async () => {
  const bad: [string, () => Promise<unknown>, unknown][] = [
    ["POST /api/projects/1/orchestras", () => api.createOrchestra(1, { goal: "x" }), { id: "семь" }],
    ["GET /api/projects/1/orchestras", () => api.listOrchestras(1), [{ id: 7 }]],
    ["GET /api/orchestras/7", () => api.getOrchestra(7), orchestra()],
    ["POST /api/orchestras/7/messages", () => api.sendOrchestraMessage(7, { text: "x" }), { id: 1 }],
    ["POST /api/orchestras/7/team/approve", () => api.approveOrchestraTeam(7), orchestra()],
    ["POST /api/orchestras/7/roles", () => api.addOrchestraRole(7, NEW_ROLE), { key: "Тест" }],
    ["PATCH /api/orchestras/7/roles/analyst", () => api.updateOrchestraRole(7, "analyst", { phase: "build" }),
      { ...orchestraRole(), phase: "нет" }],
    ["POST /api/orchestras/7/pause", () => api.pauseOrchestra(7), { status: "paused" }],
    ["POST /api/orchestras/7/resume", () => api.resumeOrchestra(7), orchestraDetail()],
    ["POST /api/orchestras/7/stop", () => api.stopOrchestra(7), { ...orchestra(), status: "нет" }],
    ["PATCH /api/orchestras/7", () => api.updateOrchestra(7, { autopilot: true }), orchestraDetail()],
    ["POST /api/orchestras/7/to-orchestra", () => api.ideaToOrchestra(7), { id: "восемь" }],
    ["POST /api/orchestras/7/rebuild", () => api.rebuildOrchestra(7, { mode: "fresh" }), orchestra()],
    ["POST /api/orchestras/7/swarm", () => api.launchOrchestraSwarm(7), orchestra()],
    ["POST /api/orchestras/7/result", () => api.retryOrchestraResult(7), orchestra()],
  ];
  for (const [route, call, response] of bad) {
    mockApi({ [route]: response });
    await expect(call(), route).rejects.toThrow();
  }
});

test("идеи: фильтры в запросе, ответ проверяется схемой", async () => {
  const idea = {
    key: "orchestra:12",
    project_id: 1,
    project_name: "alpha",
    title: "Вход по коду",
    stage: "discuss",
    waiting: null,
    last: null,
    outcome: null,
    roles: [],
    cost_total: 0,
    tasks_total: 0,
    tasks_merged: 0,
    links: { chat: 12, orchestra: null, plan: null, main_task: null },
    updated: "2026-11-29 10:00:00",
  };
  const { calls } = mockApi({ "GET /api/ideas": [idea] });
  await expect(listIdeas()).resolves.toEqual([idea]);
  await listIdeas({ project: 2, stage: "plan", waiting: true });
  expect(calls.map((c) => c.url)).toEqual(["/api/ideas", "/api/ideas?project=2&stage=plan&waiting=1"]);

  mockApi({ "GET /api/ideas": [{ ...idea, stage: "нет" }] });
  await expect(listIdeas()).rejects.toThrow();
});
