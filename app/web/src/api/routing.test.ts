import { afterEach, expect, test, vi } from "vitest";
import {
  ComplexityEstimateSchema,
  ComplexityUsageSchema,
  EngineLimitsSchema,
  FallbackChainSchema,
  FallbackViewSchema,
  ProjectRoutingViewSchema,
  QuotaSchema,
  RoutingSettingsSchema,
} from "@sheberhana/shared";
import * as api from "./routing.ts";
import * as limitsApi from "./limits.ts";
import { getComplexityUsage } from "./usage.ts";
import { qk } from "./index.ts";
import { mockApi } from "../test/helpers.tsx";
import {
  complexityEstimate,
  complexityUsage,
  engineLimits,
  projectRoutingView,
  quota,
  routingSettings,
} from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("сложность: пути, методы, тела и разбор ответов", async () => {
  const settings = routingSettings();
  const view = projectRoutingView();
  const est = complexityEstimate();
  const use = complexityUsage();
  const { calls } = mockApi({
    "GET /api/routing": settings,
    "PUT /api/routing": settings,
    "GET /api/projects/1/routing": view,
    "PUT /api/projects/1/routing": view,
    "POST /api/routing/estimate": est,
    "GET /api/usage/complexity": use,
  });
  expect(await api.getRouting()).toEqual(settings);
  expect(await api.updateRouting(settings)).toEqual(settings);
  expect(await api.getProjectRouting(1)).toEqual(view);
  expect(await api.updateProjectRouting(1, view.override)).toEqual(view);
  expect(await api.estimateComplexity({ title: "Сделать X", scope: ["a"] })).toEqual(est);
  expect(await getComplexityUsage()).toEqual(use);
  expect(await getComplexityUsage(2)).toEqual(use);
  expect(calls).toEqual([
    { method: "GET", url: "/api/routing", body: undefined },
    { method: "PUT", url: "/api/routing", body: settings },
    { method: "GET", url: "/api/projects/1/routing", body: undefined },
    { method: "PUT", url: "/api/projects/1/routing", body: view.override },
    { method: "POST", url: "/api/routing/estimate", body: { title: "Сделать X", scope: ["a"] } },
    { method: "GET", url: "/api/usage/complexity", body: undefined },
    { method: "GET", url: "/api/usage/complexity?project=2", body: undefined },
  ]);
  mockApi({ "GET /api/routing": { rules: {} } });
  await expect(api.getRouting()).rejects.toThrow();
  mockApi({ "POST /api/routing/estimate": { level: "huge", reason: "" } });
  await expect(api.estimateComplexity({ title: "x" })).rejects.toThrow();
});

test("запасная цепочка: пути, методы, тело, ключ и разбор ответов", async () => {
  const chain = { links: [{ engine: "codex", model: "gpt-x" }, { engine: "claude" }], retries: 2 };
  expect(() => FallbackChainSchema.parse(chain)).not.toThrow();
  const { calls } = mockApi({ "GET /api/fallback": chain, "PUT /api/fallback": chain });
  expect(await api.getFallback()).toEqual(chain);
  expect(await api.updateFallback(chain)).toEqual(chain);
  expect(calls).toEqual([
    { method: "GET", url: "/api/fallback", body: undefined },
    { method: "PUT", url: "/api/fallback", body: chain },
  ]);
  expect(qk.fallback()).toEqual(["routing", "fallback"]);
  // сброс правил по ключу ["routing"] задевает и цепочку
  expect(qk.fallback().slice(0, 1)).toEqual([...qk.routing()]);
  mockApi({ "GET /api/fallback": { links: [], retries: 4 } });
  await expect(api.getFallback()).rejects.toThrow();
  mockApi({ "PUT /api/fallback": { links: [{ engine: "claude" }, { engine: "claude" }], retries: 1 } });
  await expect(api.updateFallback(chain)).rejects.toThrow();
});

test("запасная цепочка проекта: пути, методы, тело, ключ и разбор ответов", async () => {
  const global = { links: [{ engine: "codex", model: "gpt-x" }], retries: 2 };
  const inherited = { project: { links: null, retries: null }, global, effective: global, from: "global" as const };
  const customBody = { links: [{ engine: "claude" }], retries: 3 };
  const customView = { project: customBody, global, effective: customBody, from: "project" as const };
  expect(() => FallbackViewSchema.parse(inherited)).not.toThrow();
  expect(() => FallbackViewSchema.parse(customView)).not.toThrow();
  const { calls } = mockApi({
    "GET /api/projects/5/fallback": inherited,
    "PUT /api/projects/5/fallback": customView,
  });
  expect(await api.getProjectFallback(5)).toEqual(inherited);
  expect(await api.updateProjectFallback(5, customBody)).toEqual(customView);
  expect(calls).toEqual([
    { method: "GET", url: "/api/projects/5/fallback", body: undefined },
    { method: "PUT", url: "/api/projects/5/fallback", body: customBody },
  ]);
  expect(qk.projectFallback(5)).toEqual(["routing", "fallback", 5]);
  // сброс по ["routing", "fallback"] или ["routing"] задевает и проектную цепочку
  expect(qk.projectFallback(5).slice(0, 2)).toEqual([...qk.fallback()]);
  expect(qk.projectFallback(5).slice(0, 1)).toEqual([...qk.routing()]);
  mockApi({ "GET /api/projects/5/fallback": { ...inherited, from: "other" } });
  await expect(api.getProjectFallback(5)).rejects.toThrow();
  mockApi({ "PUT /api/projects/5/fallback": { ...customView, effective: { links: [], retries: 9 } } });
  await expect(api.updateProjectFallback(5, { links: null, retries: null })).rejects.toThrow();
});

test("лимиты и запас: пути, методы, тела и разбор ответов", async () => {
  const limits = engineLimits();
  const q = quota();
  const { calls } = mockApi({
    "GET /api/limits": limits,
    "PUT /api/limits": limits,
    "GET /api/quota": q,
  });
  expect(await limitsApi.getLimits()).toEqual(limits);
  expect(await limitsApi.updateLimits(limits)).toEqual(limits);
  expect(await limitsApi.getQuota()).toEqual(q);
  expect(calls).toEqual([
    { method: "GET", url: "/api/limits", body: undefined },
    { method: "PUT", url: "/api/limits", body: limits },
    { method: "GET", url: "/api/quota", body: undefined },
  ]);
  mockApi({ "GET /api/limits": { engines: { claude: {} } } });
  await expect(limitsApi.getLimits()).rejects.toThrow();
  mockApi({ "GET /api/quota": { engines: [] } });
  await expect(limitsApi.getQuota()).rejects.toThrow();
});

test("ключи запросов лимитов и запаса", () => {
  expect(qk.limits()).toEqual(["limits"]);
  expect(qk.quota()).toEqual(["dashboard", "quota"]);
  expect(qk.quota().slice(0, 1)).toEqual([...qk.dashboard()]);
});

test("образцы лимитов и запаса проходят схемы", () => {
  expect(() => EngineLimitsSchema.parse(engineLimits())).not.toThrow();
  expect(() => QuotaSchema.parse(quota())).not.toThrow();
});

test("ключи запросов сложности", () => {
  expect(qk.routing()).toEqual(["routing"]);
  expect(qk.projectRouting(1)).toEqual(["routing", 1]);
  expect(qk.complexityEstimate({ title: "x" })).toEqual(["routing", "estimate", { title: "x" }]);
  expect(qk.complexityUsage()).toEqual(["usage", "complexity", "all"]);
  expect(qk.complexityUsage(2)).toEqual(["usage", "complexity", 2]);
});

test("образцы сложности проходят схемы", () => {
  expect(() => RoutingSettingsSchema.parse(routingSettings())).not.toThrow();
  expect(() => ProjectRoutingViewSchema.parse(projectRoutingView())).not.toThrow();
  expect(() => ComplexityEstimateSchema.parse(complexityEstimate())).not.toThrow();
  expect(() => ComplexityUsageSchema.parse(complexityUsage())).not.toThrow();
});
