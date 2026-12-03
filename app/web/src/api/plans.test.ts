import { afterEach, expect, test, vi } from "vitest";
import { PlanApproveResultSchema, PlanDetailSchema, PlanListItemSchema, PlanSchema } from "@sheberhana/shared";
import * as api from "./plans.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { plan, planApproveResult, planDetail, planListItem } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

checkCases([
  ["createPlan", () => api.createPlan(1, { goal: "Сделать X", max_turns: 60 }), "POST", `${P}/plans`,
    { goal: "Сделать X", max_turns: 60 }, plan({ status: "running" })],
  ["listPlans", () => api.listPlans(1), "GET", `${P}/plans`, undefined, [planListItem()]],
  ["getPlan", () => api.getPlan(1, 5), "GET", `${P}/plans/5`, undefined, planDetail()],
  ["approvePlan", () => api.approvePlan(1, 5), "POST", `${P}/plans/5/approve`, {}, planApproveResult()],
  ["discardPlan", () => api.discardPlan(1, 5), "POST", `${P}/plans/5/discard`, {},
    { plan: plan({ status: "discarded" }), deleted: ["SPR-1-WEB-PART_A"] }],
  ["stopPlan", () => api.stopPlan(1, 5), "POST", `${P}/plans/5/stop`, {}, plan({ status: "stopped" })],
  ["renamePlan", () => api.renamePlan(1, 5, "Приёмка глазами"), "PATCH", `${P}/plans/5`, { title: "Приёмка глазами" },
    planListItem({ title: "Приёмка глазами" })],
]);

test("ключи запросов планов: карточка начинается с ключа списка", () => {
  expect(qk.plans(1)).toEqual(["plans", 1]);
  expect(qk.plan(1, 5)).toEqual(["plans", 1, 5]);
  expect(qk.plan(1, 5).slice(0, 2)).toEqual(qk.plans(1));
});

test("образцы планов проходят схемы", () => {
  expect(() => PlanSchema.parse(plan())).not.toThrow();
  expect(() => PlanListItemSchema.parse(planListItem())).not.toThrow();
  expect(() => PlanDetailSchema.parse(planDetail())).not.toThrow();
  expect(() => PlanApproveResultSchema.parse(planApproveResult())).not.toThrow();
  const d = planDetail();
  expect(d.tasks.map((t) => t.plan_id)).toEqual([5, 5]);
  expect(d.tasks[1]?.depends_on).toEqual([d.tasks[0]?.id]);
  expect(d.issues.map((i) => i.kind)).toEqual(["scope_overlap"]);
});

test("ответы планов не по схеме — ошибка", async () => {
  mockApi({ "POST /api/projects/1/plans": { id: "один" } });
  await expect(api.createPlan(1, { goal: "x" })).rejects.toThrow();
  mockApi({ "GET /api/projects/1/plans": [{ id: 1 }] });
  await expect(api.listPlans(1)).rejects.toThrow();
  mockApi({ "GET /api/projects/1/plans/5": plan() });
  await expect(api.getPlan(1, 5)).rejects.toThrow();
  mockApi({ "POST /api/projects/1/plans/5/approve": { plan: plan() } });
  await expect(api.approvePlan(1, 5)).rejects.toThrow();
  mockApi({ "POST /api/projects/1/plans/5/discard": { plan: plan() } });
  await expect(api.discardPlan(1, 5)).rejects.toThrow();
  mockApi({ "POST /api/projects/1/plans/5/stop": { status: "нет" } });
  await expect(api.stopPlan(1, 5)).rejects.toThrow();
});
