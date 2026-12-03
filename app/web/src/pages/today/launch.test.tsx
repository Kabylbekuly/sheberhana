import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import type { Launch } from "@sheberhana/shared";
import { json, mockApi } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { allDayList, allDayReport, project, runner } from "../../test/fixtures.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

type Listener = (e: { type: string }) => void;
const listeners = new Set<Listener>();
vi.mock("../../events.ts", async (orig) => {
  const actual = await orig<typeof import("../../events.ts")>();
  return {
    ...actual,
    subscribeEvents: (fn: Listener) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const TODAY = "2026-11-25";

beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 25, 10, 0, 0) });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function launch(over: Partial<Launch> = {}): Launch {
  return {
    id: 1,
    status: "running",
    concurrency: 2,
    started: `${TODAY} 09:30:00`,
    finished: null,
    reason: "",
    progress: { picked: 2, dependent: 1, work: 1, done: 1, returned: 1, held: 0, waiting: 1, cost_usd: 3.5, tokens: 12000 },
    tasks: [
      {
        project_id: 1,
        project_name: "alpha",
        task_id: "SPR-1-WEB-ADD_R1",
        title: "Первая",
        status: "work",
        merged: false,
        origin: "picked",
      },
      {
        project_id: 2,
        project_name: "beta",
        task_id: "SPR-2-WEB-ADD_F",
        title: "Вторая страница",
        status: "done",
        merged: false,
        origin: "picked",
      },
    ],
    runners: [runner({ project_id: 1, name: "dev-1", task_id: "SPR-1-WEB-ADD_R1" }), runner({ project_id: 2, name: "dev-9", alive: false })],
    ...over,
  };
}

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta" })],
    "GET /api/days": allDayList(),
    [`GET /api/days/${TODAY}`]: allDayReport(TODAY, true),
    "GET /api/launch": { launch: null },
    "GET /api/launch/settings": { concurrency: 2 },
    "PUT /api/launch/settings": (req: Request) => req.json().then((b) => json(b)),
    ...extra,
  });
}

const box = (id: string) => screen.getByRole("checkbox", { name: new RegExp(`Отметить ${id}`) });
const startBtn = () => screen.getByRole("button", { name: "Запустить день" }) as HTMLButtonElement;
const concurrencyInput = () => screen.getByLabelText("Одновременно исполнителей") as HTMLInputElement;

test("отметить две задачи из двух проектов → один POST /api/launch с точным телом и выбранным числом", async () => {
  const { calls } = api({ "POST /api/launch": () => json(launch({ concurrency: 3 }), 201) });
  renderAt("/today");
  await screen.findByRole("region", { name: "Можно брать" });
  await waitFor(() => expect(concurrencyInput().value).toBe("2"));
  expect(startBtn().disabled).toBe(true);
  expect(screen.getByText("Отмечено: 0")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Ход дня" })).toBeNull();

  fireEvent.click(box("SPR-1-WEB-ADD_R1"));
  fireEvent.click(box("SPR-2-WEB-ADD_F"));
  expect(screen.getByText("Отмечено: 2")).toBeTruthy();

  fireEvent.change(concurrencyInput(), { target: { value: "3" } });
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "PUT")).toEqual([{ method: "PUT", url: "/api/launch/settings", body: { concurrency: 3 } }]),
  );

  expect(startBtn().disabled).toBe(false);
  fireEvent.click(startBtn());
  await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
  expect(calls.find((c) => c.method === "POST")).toEqual({
    method: "POST",
    url: "/api/launch",
    body: {
      tasks: [
        { project_id: 1, task_id: "SPR-1-WEB-ADD_R1" },
        { project_id: 2, task_id: "SPR-2-WEB-ADD_F" },
      ],
      concurrency: 3,
    },
  });
  expect(await screen.findByRole("region", { name: "Ход дня" })).toBeTruthy();
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
});

test("«Выбрать все» и «Снять»", async () => {
  api();
  renderAt("/today");
  await screen.findByRole("region", { name: "Можно брать" });
  fireEvent.click(screen.getByRole("button", { name: "Выбрать все" }));
  expect(screen.getByText("Отмечено: 3")).toBeTruthy();
  expect(box("SPR-1-API-ADD_R2").getAttribute("data-state")).toBe("checked");
  fireEvent.click(screen.getByRole("button", { name: "Снять" }));
  expect(screen.getByText("Отмечено: 0")).toBeTruthy();
});

test("идущий день: числа, живые исполнители, задачи дня; флажки и запуск недоступны", async () => {
  api({ "GET /api/launch": { launch: launch() } });
  renderAt("/today");
  const section = await screen.findByRole("region", { name: "Ход дня" });
  expect(within(section).getByText("идёт")).toBeTruthy();
  expect(section.textContent).toContain("начат в 09:30");
  const nums = within(section).getByRole("group", { name: "Числа дня" });
  const fig = (label: string) => within(nums).getByText(label).parentElement?.textContent;
  expect(fig("Отмечено")).toContain("2");
  expect(fig("Отмечено")).toContain("зависимых: 1");
  expect(fig("В работе")).toContain("1");
  expect(fig("Готово")).toContain("1");
  expect(fig("Вернулось")).toContain("1");
  expect(fig("Потрачено")).toContain("$3.50");
  expect(fig("Потрачено")).toContain("12 тыс.");

  const runners = within(section).getByRole("group", { name: "Исполнители" });
  expect(within(runners).getAllByRole("listitem")).toHaveLength(1);
  expect(runners.textContent).toContain("alpha");
  expect(runners.textContent).toContain("dev-1");
  expect(within(runners).getByRole("link").getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_R1");

  const tasks = within(section).getByRole("group", { name: "Задачи дня" });
  expect(within(tasks).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
    "/p/1/tasks/SPR-1-WEB-ADD_R1",
    "/p/2/tasks/SPR-2-WEB-ADD_F",
  ]);

  await waitFor(() => expect((box("SPR-1-WEB-ADD_R1") as HTMLButtonElement).disabled).toBe(true));
  expect((box("SPR-1-API-ADD_R2") as HTMLButtonElement).disabled).toBe(true);
  expect(startBtn().disabled).toBe(true);
  const ready = screen.getByRole("region", { name: "Можно брать" });
  expect(within(ready).getAllByText("в запуске")).toHaveLength(2);
});

test("день обновляется по событиям task.changed / runner.state / run.finished", async () => {
  const { calls } = api({ "GET /api/launch": { launch: launch() } });
  renderAt("/today");
  await screen.findByRole("region", { name: "Ход дня" });
  const count = () => calls.filter((c) => c.url === "/api/launch").length;
  const before = count();
  act(() => listeners.forEach((fn) => fn({ type: "run.event" })));
  expect(count()).toBe(before);
  act(() => listeners.forEach((fn) => fn({ type: "runner.state" })));
  await waitFor(() => expect(count()).toBeGreaterThan(before));
});

test("«Остановить день» с подтверждением шлёт POST /api/launch/stop; у остановленного дня видна причина", async () => {
  const stopped = launch({ status: "stopped", finished: `${TODAY} 11:15:00`, reason: "остановил владелец", runners: [] });
  const { calls } = api({ "GET /api/launch": { launch: launch() }, "POST /api/launch/stop": stopped });
  renderAt("/today");
  const section = await screen.findByRole("region", { name: "Ход дня" });
  fireEvent.click(within(section).getByRole("button", { name: "Остановить день" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Остановить день?" });
  expect(calls.some((c) => c.url === "/api/launch/stop")).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(calls.filter((c) => c.url === "/api/launch/stop")).toEqual([{ method: "POST", url: "/api/launch/stop", body: undefined }]));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(toast.success).toHaveBeenCalledWith("День остановлен", undefined);
  const after = screen.getByRole("region", { name: "Ход дня" });
  expect(within(after).getByText("остановлен")).toBeTruthy();
  expect(after.textContent).toContain("остановил владелец");
  expect(after.textContent).toContain("закончен в 11:15");
  expect(within(after).queryByRole("button", { name: "Остановить день" })).toBeNull();
  expect((box("SPR-1-WEB-ADD_R1") as HTMLButtonElement).disabled).toBe(false);
});

test("ошибка 409 — текст сервиса в уведомлении, отметки остаются", async () => {
  api({ "POST /api/launch": () => json({ error: "conflict", message: "День уже идёт" }, 409) });
  renderAt("/today");
  await screen.findByRole("region", { name: "Можно брать" });
  await waitFor(() => expect(concurrencyInput().value).toBe("2"));
  fireEvent.click(box("SPR-2-WEB-ADD_F"));
  fireEvent.click(startBtn());
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Не удалось запустить день", { description: "День уже идёт" }));
  expect(screen.getByText("Отмечено: 1")).toBeTruthy();
  expect(box("SPR-2-WEB-ADD_F").getAttribute("data-state")).toBe("checked");
});

test("без дня блок «Ход дня» не показан; на прошлом дне запуск не запрашивается", async () => {
  const { calls } = api({ "GET /api/days/2026-11-24": allDayReport("2026-11-24") });
  renderAt("/today");
  await screen.findByRole("region", { name: "Можно брать" });
  await waitFor(() => expect(calls.some((c) => c.url === "/api/launch")).toBe(true));
  expect(screen.queryByRole("region", { name: "Ход дня" })).toBeNull();
  cleanup();
  calls.length = 0;
  renderAt("/today/2026-11-24");
  await screen.findByRole("region", { name: "Сводка" });
  expect(calls.some((c) => c.url.startsWith("/api/launch"))).toBe(false);
  expect(screen.queryByRole("checkbox")).toBeNull();
});
