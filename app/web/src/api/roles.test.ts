import { afterEach, expect, test, vi } from "vitest";
import type { RoleModel } from "@sheberhana/shared";
import * as api from "./roles.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const architect: RoleModel = {
  role_key: "architect",
  title: "Архитектор",
  engine: "claude",
  model: "claude-opus-5-5",
  model_name: "Opus",
};

checkCases([
  ["listRoleModels", () => api.listRoleModels(), "GET", "/api/role-models", undefined, [architect]],
  [
    "setRoleModel",
    () => api.setRoleModel("architect", "claude-opus-5-5"),
    "PUT",
    "/api/role-models/architect",
    { model: "claude-opus-5-5" },
    architect,
  ],
]);

test("ответ таблицы не по схеме — ошибка", async () => {
  mockApi({ "GET /api/role-models": [{ ...architect, model: "" }] });
  await expect(api.listRoleModels()).rejects.toThrow();
});

test("ключ roleModels зарегистрирован в qk", () => {
  expect(qk.roleModels()).toEqual(["role-models"]);
});
