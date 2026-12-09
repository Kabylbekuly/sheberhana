import { afterEach, expect, test, vi } from "vitest";
import type { AutopilotAction, AutopilotSettings } from "@sheberhana/shared";
import * as api from "./autopilot.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const settings: AutopilotSettings = {
  enabled: true,
  plan_max: 8,
  hourly_max: 20,
  disabled_reason: "",
  judge_questions: true,
};

const action: AutopilotAction = {
  id: 7,
  project_id: 1,
  item_kind: "kb_question",
  action: "answer_kb_question",
  task_id: null,
  plan_id: null,
  question_id: 3,
  item_key: "kb_question:3:2026-12-02 10:00:00",
  text: "Принят выбор техлида: SQLite",
  status: "ok",
  error: "",
  created: "2026-12-02 10:05:00",
  undone_at: null,
  undone_by: null,
  undoable: true,
};

const undoneAction: AutopilotAction = {
  ...action,
  undone_at: "2026-12-02 10:10:00",
  undone_by: "owner",
  undoable: false,
};

checkCases([
  ["getAutopilot", () => api.getAutopilot(1), "GET", `${P}/autopilot`, undefined, settings],
  [
    "updateAutopilot",
    () => api.updateAutopilot(1, { enabled: false, plan_max: 5 }),
    "PUT",
    `${P}/autopilot`,
    { enabled: false, plan_max: 5 },
    { ...settings, enabled: false, plan_max: 5 },
  ],
  ["listAutopilotActions (все проекты)", () => api.listAutopilotActions(), "GET", "/api/autopilot/actions", undefined, [action]],
  [
    "listAutopilotActions (по проекту)",
    () => api.listAutopilotActions(1),
    "GET",
    "/api/autopilot/actions?project=1",
    undefined,
    [action],
  ],
  [
    "listAutopilotActions (проект и limit)",
    () => api.listAutopilotActions(1, 20),
    "GET",
    "/api/autopilot/actions?project=1&limit=20",
    undefined,
    [action],
  ],
  [
    "listAutopilotActions (только limit)",
    () => api.listAutopilotActions(undefined, 10),
    "GET",
    "/api/autopilot/actions?limit=10",
    undefined,
    [action],
  ],
  ["undoAutopilotAction", () => api.undoAutopilotAction(7), "POST", "/api/autopilot/actions/7/undo", undefined, undoneAction],
]);

test("ответ настроек не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/autopilot`]: { enabled: "да", plan_max: 8, hourly_max: 20 } });
  await expect(api.getAutopilot(1)).rejects.toThrow();
});

test("ответ журнала не по схеме — ошибка", async () => {
  mockApi({ "GET /api/autopilot/actions": [{ id: "семь" }] });
  await expect(api.listAutopilotActions()).rejects.toThrow();
});

test("ключи запросов автопилота зарегистрированы в qk", () => {
  expect(qk.autopilot(1)).toEqual(["autopilot", 1]);
  expect(qk.autopilotActions()).toEqual(["autopilot", "actions", null]);
  expect(qk.autopilotActions(1)).toEqual(["autopilot", "actions", 1]);
});
