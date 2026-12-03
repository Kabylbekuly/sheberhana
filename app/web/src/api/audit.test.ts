import { afterEach, expect, test, vi } from "vitest";
import * as api from "./audit.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const H = "a".repeat(64);
const page = {
  items: [
    {
      id: 3,
      at: "2026-11-30 10:00:00",
      actor: "mcp",
      action: "task.create",
      target: "SPR-1-WEB-X",
      project_id: 1,
      details: {},
      prev_hash: H,
      hash: H,
    },
  ],
  next_before: 3,
};

checkCases([
  ["listAudit без фильтра", () => api.listAudit(), "GET", "/api/audit", undefined, page],
  [
    "listAudit с фильтром и курсором",
    () => api.listAudit({ project: 1, actor: "agent:Бэк енд" }, 10),
    "GET",
    "/api/audit?project=1&actor=agent%3A%D0%91%D1%8D%D0%BA%20%D0%B5%D0%BD%D0%B4&before=10",
    undefined,
    page,
  ],
  ["verifyAudit", () => api.verifyAudit(), "GET", "/api/audit/verify", undefined, { ok: false, checked: 4, broken_at: 2 }],
]);

test("ключи запросов журнала: фильтр в ключе", () => {
  expect(qk.audit()).toEqual(["audit", null, ""]);
  expect(qk.audit({ project: 2, actor: "mcp" })).toEqual(["audit", 2, "mcp"]);
  expect(qk.auditVerify()).toEqual(["audit", "verify"]);
});
