import { afterEach, expect, test, vi } from "vitest";
import * as api from "./agents.ts";
import * as models from "./models.ts";
import * as engines from "./engines.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";
import { json, mockApi } from "../test/helpers.tsx";
import { agent, agentPreset, agentPresets, engineInfo, model } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

checkCases([
  ["listModels", () => models.listModels(), "GET", "/api/models", undefined, [model()]],
  ["createModel", () => models.createModel({ provider: "openai", model_id: "m", connection: "cli" }), "POST", "/api/models",
    { provider: "openai", model_id: "m", connection: "cli" }, model()],
  ["updateModel", () => models.updateModel(1, { price_input: 1 }), "PATCH", "/api/models/1", { price_input: 1 }, model()],
  ["listAgents", () => api.listAgents(), "GET", "/api/agents", undefined, [agent()]],
  ["listAgents archived", () => api.listAgents(true), "GET", "/api/agents?archived=1", undefined, [agent({ archived_at: "2026-12-01 10:00:00" })]],
  ["getAgent", () => api.getAgent(3), "GET", "/api/agents/3", undefined, agent()],
  ["createAgent", () => api.createAgent({ name: "dev-1", role: "worker", engine: "claude" }), "POST", "/api/agents",
    { name: "dev-1", role: "worker", engine: "claude" }, agent()],
  ["updateAgent", () => api.updateAgent(3, { role: "reviewer" }), "PATCH", "/api/agents/3", { role: "reviewer" }, agent()],
  ["updateAgent level null", () => api.updateAgent(3, { level: null }), "PATCH", "/api/agents/3", { level: null }, agent()],
  ["archiveAgent", () => api.archiveAgent(3), "DELETE", "/api/agents/3", undefined, agent({ archived_at: "2026-12-01 10:00:00" })],
  ["restoreAgent", () => api.restoreAgent(3), "POST", "/api/agents/3/restore", undefined, agent()],
  ["listAgentPresets", () => api.listAgentPresets(), "GET", "/api/agents/presets", undefined, agentPresets(["dev"])],
  ["listAgentPresets модель null", () => api.listAgentPresets(), "GET", "/api/agents/presets", undefined,
    [agentPreset({ model: null })]],
  ["installAgentPreset", () => api.installAgentPreset("junior-dev"), "POST", "/api/agents/presets/junior-dev", undefined,
    agent({ name: "junior-dev", level: "junior" })],
  ["installAllAgentPresets", () => api.installAllAgentPresets(), "POST", "/api/agents/presets/install", undefined,
    { created: [agent({ name: "dev" })], skipped: ["lead"] }],
  ["createAgentsBatch", () => api.createAgentsBatch({ role_id: 4, models: [1, 2] }), "POST", "/api/agents/batch", { role_id: 4, models: [1, 2] },
    { created: [agent({ name: "techlead-opus" })], skipped: [{ model: 2, name: "techlead-fable", reason: "агент с именем techlead-fable уже есть" }] }],
  ["listEngines", () => engines.listEngines(), "GET", "/api/engines", undefined, [engineInfo()]],
  ["pingEngine", () => engines.pingEngine("claude"), "POST", "/api/engines/claude/ping", {},
    { name: "claude", ok: true, message: "ок", seconds: 1 }],
  ["pingEngine model", () => engines.pingEngine("claude", { model: "m" }), "POST", "/api/engines/claude/ping", { model: "m" },
    { name: "claude", ok: true, message: "ок", seconds: 1 }],
]);

test("готовые агенты: ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/agents/presets": [{ ...agentPreset(), installed: "да" }] });
  await expect(api.listAgentPresets()).rejects.toThrow();
  mockApi({ "GET /api/agents/presets": [{ ...agentPreset(), model: 5 }] });
  await expect(api.listAgentPresets()).rejects.toThrow();
  mockApi({ "POST /api/agents/presets/install": { created: [], skipped: "lead" } });
  await expect(api.installAllAgentPresets()).rejects.toThrow();
});

test("createAgentsBatch: кривой ответ отвергается", async () => {
  mockApi({ "POST /api/agents/batch": { created: [], skipped: [{ model: "1", name: "a", reason: "r" }] } });
  await expect(api.createAgentsBatch({ role_id: 1, models: [1] })).rejects.toThrow();
  mockApi({ "POST /api/agents/batch": { created: [] } });
  await expect(api.createAgentsBatch({ role_id: 1, models: [1] })).rejects.toThrow();
});

test("installAgentPreset: 409 «имя занято» — ApiError с кодом 409", async () => {
  mockApi({ "POST /api/agents/presets/dev": () => json({ error: "conflict", message: "Агент с именем dev уже есть" }, 409) });
  await expect(api.installAgentPreset("dev")).rejects.toMatchObject({ status: 409, message: "Агент с именем dev уже есть" });
});

test("archiveAgent: 409 «занят задачей» — ApiError с кодом 409", async () => {
  mockApi({
    "DELETE /api/agents/3": () =>
      json({ error: "conflict", message: "Агент dev-1 выполняет задачу: сначала дождитесь или остановите" }, 409),
  });
  await expect(api.archiveAgent(3)).rejects.toMatchObject({
    status: 409,
    message: "Агент dev-1 выполняет задачу: сначала дождитесь или остановите",
  });
});

test("ключи запросов моделей, агентов и движков", () => {
  expect(qk.models()).toEqual(["models"]);
  expect(qk.agents()).toEqual(["agents"]);
  expect(qk.archivedAgents()).toEqual(["agents", "archived"]);
  expect(qk.agent(3)).toEqual(["agents", 3]);
  expect(qk.agentPresets()).toEqual(["agent-presets"]);
  expect(qk.engines()).toEqual(["engines"]);
});
