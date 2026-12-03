import { afterEach, expect, test, vi } from "vitest";
import * as api from "./tasks.ts";
import { ME } from "./client.ts";
import { qk } from "./index.ts";
import { ID, P, T, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { task } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

checkCases([
  ["listTasks", () => api.listTasks(1), "GET", `${P}/tasks`, undefined, [task()]],
  ["listTasks status", () => api.listTasks(1, ["new", "work"]), "GET", `${P}/tasks?status=new,work`, undefined, []],
  ["getTask", () => api.getTask(1, ID), "GET", T, undefined, { ...task(), body: "## Цель", events: [] }],
  ["listAllTasks", () => api.listAllTasks(), "GET", "/api/tasks", undefined, [task()]],
  ["listAllTasks фильтры", () => api.listAllTasks({ status: ["new", "work"], project: [1, 2] }), "GET", "/api/tasks?status=new,work&project=1,2", undefined, []],
  ["createTask", () => api.createTask(1, { id: ID, title: "X" }), "POST", `${P}/tasks`, { id: ID, title: "X" }, task()],
  ["updateTask", () => api.updateTask(1, ID, { title: "Y" }), "PATCH", T, { title: "Y" }, task()],
  ["readyTasks ids", () => api.readyTasks(1, [ID]), "POST", `${P}/tasks/ready`, { ids: [ID] }, [task()]],
  ["readyTasks all", () => api.readyTasks(1, "all"), "POST", `${P}/tasks/ready`, { all: true }, []],
  ["takeTask", () => api.takeTask(1, ID), "POST", `${T}/take`, { agent: ME }, task()],
  ["takeTask force", () => api.takeTask(1, ID, "dev-2", true), "POST", `${T}/take`, { agent: "dev-2", force: true }, task()],
  ["noteTask", () => api.noteTask(1, ID, "привет"), "POST", `${T}/note`, { who: ME, text: "привет" }, task()],
  ["holdTask", () => api.holdTask(1, ID, "ждём"), "POST", `${T}/hold`, { reason: "ждём" }, task()],
  ["resumeTask", () => api.resumeTask(1, ID), "POST", `${T}/resume`, {}, task()],
  ["answerTask option", () => api.answerTask(1, ID, { option: 2 }), "POST", `${T}/answer`, { option: 2 }, task()],
  ["answerTask text", () => api.answerTask(1, ID, { text: "ISO" }), "POST", `${T}/answer`, { text: "ISO" }, task()],
  ["archiveTask", () => api.archiveTask(1, ID, "дубль"), "POST", `${T}/archive`, { reason: "дубль" }, { ...task(), left_worktree: false }],
  ["releaseTask", () => api.releaseTask(1, ID, "надо"), "POST", `${T}/release`, { reason: "надо" }, task()],
  ["doneTask", () => api.doneTask(1, ID, true), "POST", `${T}/done`, { force: true }, task()],
  ["checkTask", () => api.checkTask(1, ID), "POST", `${T}/check`, {}, { ok: true, skipped: false, output: "" }],
  ["approveTask", () => api.approveTask(1, ID, "ок"), "POST", `${T}/approve`, { agent: ME, text: "ок" }, task()],
  ["rejectTask", () => api.rejectTask(1, ID, "нет"), "POST", `${T}/reject`, { agent: ME, text: "нет" }, task()],
]);

test("otherEngine: первый установленный, кроме текущего; нет — null", () => {
  const engines = [
    { name: "claude", installed: true },
    { name: "codex", installed: false },
    { name: "agy", installed: true },
  ];
  expect(api.otherEngine(engines, "claude")).toBe("agy");
  expect(api.otherEngine(engines, null)).toBe("claude");
  expect(api.otherEngine([{ name: "claude", installed: true }], "claude")).toBeNull();
});

test("retryOnOtherEngine: PATCH engine, затем resume; других нет — ошибка без запросов к задаче", async () => {
  const { calls } = mockApi({
    "GET /api/engines": [
      { name: "claude", installed: true },
      { name: "codex", installed: true },
    ],
    [`PATCH ${T}`]: task({ engine: "codex" }),
    [`POST ${T}/resume`]: task(),
  });
  expect(await api.retryOnOtherEngine(1, ID, "claude")).toBe("codex");
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/engines", `PATCH ${T}`, `POST ${T}/resume`]);
  expect(calls[1]!.body).toEqual({ engine: "codex" });
  vi.unstubAllGlobals();
  const second = mockApi({ "GET /api/engines": [{ name: "claude", installed: true }] });
  await expect(api.retryOnOtherEngine(1, ID, "claude")).rejects.toThrow(/Других установленных движков нет/);
  expect(second.calls).toHaveLength(1);
});

test("ключи запросов задач", () => {
  expect(qk.tasks(1)).toEqual(["tasks", 1]);
  expect(qk.allTasks()).toEqual(["tasks", "all"]);
  expect(qk.task(1, ID)).toEqual(["task", 1, ID]);
});

test("последний шаг запуска: списки и карточка задачи сохраняют last_step, кривой шаг — ошибка", async () => {
  const step = { kind: "edit", text: "меняет app/web/src/api.ts", at: "2026-11-29 19:00:00" };
  const withStep = { ...task({ status: "work" }), last_step: step };
  mockApi({
    "GET /api/projects/1/tasks": [withStep, task({ id: "SPR-1-WEB-B" })],
    "GET /api/projects/1/tasks?parent=SPR-1-WEB-P": [withStep],
    "GET /api/tasks": [withStep],
    "GET /api/projects/1/tasks/SPR-1-WEB-ADD_X": { ...withStep, body: "## Цель", events: [] },
    "GET /api/projects/1/tasks/SPR-1-WEB-BAD": { ...withStep, last_step: { ...step, kind: "dance" }, body: "", events: [] },
  });
  const list = await api.listTasks(1);
  expect(list[0]!.last_step).toEqual(step);
  expect("last_step" in list[1]!).toBe(false);
  expect((await api.listSubtasks(1, "SPR-1-WEB-P"))[0]!.last_step).toEqual(step);
  expect((await api.listAllTasks())[0]!.last_step).toEqual(step);
  expect((await api.getTask(1, "SPR-1-WEB-ADD_X")).last_step).toEqual(step);
  await expect(api.getTask(1, "SPR-1-WEB-BAD")).rejects.toThrow();
});
