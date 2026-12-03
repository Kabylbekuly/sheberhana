import { afterEach, expect, test, vi } from "vitest";
import {
  AttentionItemSchema,
  DashboardAgentSchema,
  DashboardProjectSchema,
  DashboardSchema,
  FeedItemSchema,
  FeedPageSchema,
} from "@sheberhana/shared";
import * as api from "./dashboard.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { attentionItem, dashboard, dashboardAgent, dashboardProject, feedItem, feedPage } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const HOME = {
  date: "2026-11-26",
  project_id: null,
  today: { created: 1, taken: 2, merged: 3, held: 0, returned: 0 },
  yesterday: { created: 0, taken: 0, merged: 0, held: 0, returned: 0 },
  days: Array.from({ length: 14 }, (_, i) => ({ date: `2026-11-${String(13 + i).padStart(2, "0")}`, merged: 0, returned: 0, avg_minutes: 0, cost_usd: 0 })),
  live: [],
  top_agents: [],
  usage_today: { cost_usd: 0, tokens: 0 },
  usage_14d: { cost_usd: 0, tokens: 0 },
};

test("ключ главной лежит под префиксом dashboard", () => {
  expect(qk.home()).toEqual(["dashboard", "home", null]);
  expect(qk.home(3)).toEqual(["dashboard", "home", 3]);
});

checkCases([
  ["getDashboard", () => api.getDashboard(), "GET", "/api/dashboard", undefined, dashboard()],
  ["getHome", () => api.getHome(), "GET", "/api/dashboard/home", undefined, HOME],
  ["getHome проект", () => api.getHome(3), "GET", "/api/dashboard/home?project=3", undefined, HOME],
  ["getDashboardFeed", () => api.getDashboardFeed({}), "GET", "/api/dashboard/feed", undefined, feedPage()],
  ["getDashboardFeed фильтры", () => api.getDashboardFeed({ project: 2, agent: "dev 1", kind: ["approve", "reject"], limit: 20,
    before: "e:12" }), "GET", "/api/dashboard/feed?project=2&agent=dev%201&kind=approve,reject&limit=20&before=e%3A12", undefined,
    feedPage({ next_before: "e:5" })],
  ["getDashboardFeed пустой kind", () => api.getDashboardFeed({ kind: [], limit: 10 }), "GET", "/api/dashboard/feed?limit=10",
    undefined, feedPage({ items: [] })],
  ["getAttention", () => api.getAttention(), "GET", "/api/dashboard/attention", undefined, { items: [attentionItem()] }],
  ["getAttention project", () => api.getAttention(2), "GET", "/api/dashboard/attention?project=2", undefined, { items: [] }],
]);

test("ключи запросов панели: всё под [\"dashboard\"], кроме исполнителей", () => {
  expect(qk.dashboard()).toEqual(["dashboard"]);
  expect(qk.dashboardFeed({ project: 1, kind: ["approve"] })).toEqual(["dashboard", "feed", { project: 1, kind: ["approve"] }]);
  expect(qk.attention()).toEqual(["dashboard", "attention"]);
  expect(qk.allRunners()).toEqual(["runners", "all"]);
});

test("ответы панели не по схеме — ошибка", async () => {
  mockApi({ "GET /api/dashboard": { projects: [] } });
  await expect(api.getDashboard()).rejects.toThrow();
  mockApi({ "GET /api/dashboard/feed": { items: [{ id: 1 }], next_before: null } });
  await expect(api.getDashboardFeed({})).rejects.toThrow();
  mockApi({ "GET /api/dashboard/attention": { items: [{ kind: "нет такого" }] } });
  await expect(api.getAttention()).rejects.toThrow();
});

test("образцы панели проходят схемы", () => {
  expect(() => DashboardSchema.parse(dashboard())).not.toThrow();
  expect(() => DashboardProjectSchema.parse(dashboardProject({ state: "error", last_event: null, agents: [] }))).not.toThrow();
  expect(() => DashboardAgentSchema.parse(dashboardAgent())).not.toThrow();
  expect(() => FeedItemSchema.parse(feedItem({ kind: "run_finished", run: { id: 7, role: "worker", engine: "claude" } }))).not.toThrow();
  expect(() => FeedPageSchema.parse(feedPage())).not.toThrow();
  expect(() => AttentionItemSchema.parse(attentionItem())).not.toThrow();
});
