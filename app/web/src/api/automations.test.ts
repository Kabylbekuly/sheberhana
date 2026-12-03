import { afterEach, expect, test, vi } from "vitest";
import type { Automation } from "@sheberhana/shared";
import * as api from "./automations.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const rule: Automation = {
  id: 1,
  project_id: 1,
  when: { kind: "task.status", status: "review", area: "WEB" },
  then: { kind: "start_role", role: "reviewer" },
  enabled: true,
  last_run: null,
  runs: 0,
  last_result: "",
  disabled_reason: "",
  created: "2026-11-30 01:00:00",
  updated: "2026-11-30 01:00:00",
};

checkCases([
  ["listAutomations", () => api.listAutomations(1), "GET", `${P}/automations`, undefined, [rule]],
  [
    "createAutomation",
    () => api.createAutomation(1, { when: rule.when, then: rule.then }),
    "POST",
    `${P}/automations`,
    { when: rule.when, then: rule.then },
    rule,
  ],
  [
    "updateAutomation",
    () => api.updateAutomation(1, 1, { enabled: false }),
    "PATCH",
    `${P}/automations/1`,
    { enabled: false },
    { ...rule, enabled: false },
  ],
]);

test("deleteAutomation — DELETE 204 без тела", async () => {
  const { calls } = mockApi({ [`DELETE ${P}/automations/1`]: () => new Response(null, { status: 204 }) });
  await expect(api.deleteAutomation(1, 1)).resolves.toBeUndefined();
  expect(calls).toEqual([{ method: "DELETE", url: `${P}/automations/1`, body: undefined }]);
});

test("ответ не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/automations`]: [{ id: "один" }] });
  await expect(api.listAutomations(1)).rejects.toThrow();
});

test("ключ запроса автоматизаций", () => {
  expect(qk.automations(1)).toEqual(["automations", 1]);
});
