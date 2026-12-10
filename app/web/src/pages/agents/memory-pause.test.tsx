import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { FakeSocket, json, mockApi, newClient, renderAt } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";
import { connectEvents } from "../../events.ts";

const T0 = new Date("2026-12-10T10:00:00").getTime();
const MIN = 60000;

beforeEach(() => {
  FakeSocket.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const runner = (over: Record<string, unknown> = {}) => ({
  project_id: 1,
  name: "dev-1",
  task_id: "SPR-1-WEB-A",
  alive: true,
  idle: false,
  since: "2026-12-10 10:00:00",
  agent_state: { state: "working", source: "hook", run_id: 7, updated_at: "2026-12-10 10:00:00" },
  ...over,
});

function api(list: () => unknown[]) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": [],
    "GET /api/projects/1/runners": () => json(list()),
    "GET /api/projects/1/runs": [],
    "GET /api/engines": [],
    "GET /api/agents": [],
    "GET /api/checks": { running: 0, waiting: 0, full: { running: 0, waiting: 0, limit: 2 }, fast: { running: 0, waiting: 0, limit: 5 } },
  });
}

const card = async (name = "dev-1") => {
  const b = await screen.findByRole("button", { name: `Лог ${name}` });
  return b.closest("[data-slot=runner-card]") as HTMLElement;
};

/** Текст значения «Время работы» / «Работает:» на карточке. */
const workTime = (c: HTMLElement) => {
  const dt = [...c.querySelectorAll("dt")].find((d) => /Работает:|Время работы:/.test(d.textContent ?? ""));
  return dt?.nextElementSibling?.textContent ?? null;
};

async function push(client: ReturnType<typeof newClient>, list: unknown[], at: number) {
  vi.setSystemTime(at);
  await act(async () => {
    vi.advanceTimersByTime(30000); // useNow тикает раз в 30 с
    FakeSocket.last().emit({ type: "runner.state", ...(list[0] as object) });
  });
  void client;
}

test("работа → пауза → продолжение: метка видна только на паузе, время замирает", async () => {
  let list = [runner()];
  api(() => list);
  vi.setSystemTime(T0 + 20 * MIN);
  const client = newClient();
  renderAt("/p/1/agents", { client });
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  const c = await card();
  expect(workTime(c)).toBe("20 мин");
  expect(c.querySelector("[data-slot=memory-pause]")).toBeNull();

  // пауза началась на 20-й минуте; «сейчас» уже 50-я — время стоит на 20
  list = [runner({ memory_paused_since: "2026-12-10 10:20:00" })];
  await push(client, list, T0 + 50 * MIN);
  await waitFor(() => expect(c.querySelector("[data-slot=memory-pause]")).not.toBeNull());
  expect(c.textContent).toContain("Пауза: нехватка памяти");
  expect(c.textContent).toContain("продолжит сам");
  expect(c.querySelector("[data-slot=agent-state]")).toBeNull();
  expect(screen.queryByText("Работает")).toBeNull();
  expect(workTime(c)).toBe("20 мин");

  // продолжение: накопленные 30 минут вычтены
  list = [runner({ memory_paused_ms: 30 * MIN })];
  await push(client, list, T0 + 60 * MIN);
  await waitFor(() => expect(c.querySelector("[data-slot=memory-pause]")).toBeNull());
  expect(c.querySelector("[data-slot=agent-state]")?.getAttribute("data-state")).toBe("working");
  expect(workTime(c)).toBe("30 мин");
  close();
});

test("несколько пауз: вычитается сумма завершённых и текущая", async () => {
  api(() => [runner({ memory_paused_ms: 10 * MIN, memory_paused_since: "2026-12-10 10:40:00" })]);
  vi.setSystemTime(T0 + 90 * MIN);
  renderAt("/p/1/agents");
  const c = await card();
  // 40 мин до паузы − 10 прошлых = 30 мин
  expect(workTime(c)).toBe("30 мин");
  expect(c.querySelector("[data-slot=memory-pause]")).not.toBeNull();
});

test("старый ответ без полей считается как раньше", async () => {
  api(() => [runner()]);
  vi.setSystemTime(T0 + 75 * MIN);
  renderAt("/p/1/agents");
  const c = await card();
  expect(workTime(c)).toBe("1 ч 15 мин");
  expect(c.querySelector("[data-slot=memory-pause]")).toBeNull();
});

test("пауза длиннее жизни и будущее начало паузы не дают NaN и минус", async () => {
  api(() => [runner({ memory_paused_ms: 999 * MIN, memory_paused_since: "2026-12-10 11:00:00" })]);
  vi.setSystemTime(T0 + 5 * MIN);
  renderAt("/p/1/agents");
  const c = await card();
  expect(workTime(c)).toBe("меньше минуты");
  expect(c.textContent).not.toMatch(/NaN|-\d+ мин/);
});

test("остановленный исполнитель: без метки паузы и без времени; ссылка, лог и обычные кнопки на месте", async () => {
  api(() => [runner({ alive: false, memory_paused_since: "2026-12-10 10:20:00" })]);
  vi.setSystemTime(T0 + 50 * MIN);
  renderAt("/p/1/agents");
  const c = await card();
  expect(c.querySelector("[data-slot=memory-pause]")).toBeNull();
  expect(workTime(c)).toBeNull();
  expect(screen.getByText("остановлен")).toBeTruthy();
  expect(c.querySelector("a[href*='SPR-1-WEB-A']")).not.toBeNull();
});

test("на паузе ссылка на задачу, лог и остановка работают", async () => {
  api(() => [runner({ memory_paused_since: "2026-12-10 10:20:00" })]);
  vi.setSystemTime(T0 + 50 * MIN);
  renderAt("/p/1/agents");
  const c = await card();
  expect(c.querySelector("a[href*='SPR-1-WEB-A']")).not.toBeNull();
  expect(screen.getByRole("button", { name: "Остановить dev-1" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Лог dev-1" })).toBeTruthy();
});
