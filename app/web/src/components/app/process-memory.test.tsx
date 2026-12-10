import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ProcessConsumer } from "@sheberhana/shared";
import { mockApi, newClient } from "../../test/helpers.tsx";
import { MachineMemory, RunnerMemory, formatBytes, matchRunnerRows } from "./ProcessMemory.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const MB = 2 ** 20;
const row = (over: Partial<ProcessConsumer> = {}): ProcessConsumer => ({
  kind: "runner",
  key: "k",
  project_id: 1,
  runner: "dev-1",
  run_id: 7,
  task_id: "T-1",
  name: "claude",
  pid: 10,
  bytes: 300 * MB,
  metric: "footprint",
  sampled_at: null,
  partial: false,
  ...over,
});
const snap = (consumers: ProcessConsumer[], over: Record<string, unknown> = {}) => ({
  state: "fresh",
  sampled_at: new Date().toISOString(),
  metric: "footprint",
  partial: false,
  totals: { runners: 300 * MB, checks: null, external: null },
  consumers,
  ...over,
});
const ui = (node: React.ReactNode) => render(<QueryClientProvider client={newClient()}>{node}</QueryClientProvider>);

test("МБ и ГБ, null — не ноль", () => {
  expect(formatBytes(300 * MB)).toBe("300 МБ");
  expect(formatBytes(1.5 * 2 ** 30)).toBe("1.5 ГБ");
  expect(formatBytes(null)).toBe("нет данных");
});

test("одинаковые имена разных проектов и прошлый запуск не смешиваются", () => {
  const rows = [row(), row({ project_id: 2, bytes: 9 * MB }), row({ run_id: 6 }), row({ kind: "check", key: "c" })];
  expect(matchRunnerRows(rows, "runner", 1, "dev-1", "T-1", 7)).toHaveLength(1);
  expect(matchRunnerRows(rows, "runner", 1, "dev-1", "T-1", 8)).toHaveLength(0);
  expect(matchRunnerRows(rows, "runner", 1, "dev-1", "T-2", 7)).toHaveLength(0);
  expect(matchRunnerRows(rows, "check", 1, "dev-1", "T-1", 7)).toHaveLength(1);
});

test("карточка: память запуска и проверки раздельно; новый run убирает старую", async () => {
  mockApi({ "GET /api/engines/process-memory": snap([row(), row({ kind: "check", key: "c", bytes: 50 * MB })]) });
  const view = ui(<RunnerMemory projectId={1} runnerName="dev-1" taskId="T-1" runId={7} />);
  expect((await screen.findByTestId("runner-memory")).textContent).toContain("300 МБ");
  expect(screen.getByTestId("check-memory").textContent).toContain("50 МБ");
  view.rerender(
    <QueryClientProvider client={newClient()}>
      <RunnerMemory projectId={1} runnerName="dev-1" taskId="T-1" runId={8} />
    </QueryClientProvider>,
  );
  expect(screen.queryByTestId("runner-memory")).toBeNull();
});

test("карточка: RSS, частичный замер и устаревший снимок помечены, ноль не выдумывается", async () => {
  mockApi({
    "GET /api/engines/process-memory": snap([row({ metric: "rss", partial: true, bytes: null })], {
      sampled_at: "2020-01-01T00:00:00Z",
    }),
  });
  ui(<RunnerMemory projectId={1} runnerName="dev-1" taskId="T-1" runId={7} />);
  const text = (await screen.findByTestId("runner-memory")).textContent ?? "";
  expect(text).toContain("нет данных");
  expect(text).toContain("RSS");
  expect(text).toContain("частично");
  expect(text).toContain("устарел");
  expect(text).not.toMatch(/\b0 МБ/);
});

test("ошибка API: карточка ничего не показывает и не падает", async () => {
  const { calls } = mockApi({ "GET /api/engines/process-memory": () => new Response("x", { status: 500 }) });
  const { container } = ui(<RunnerMemory projectId={1} runnerName="dev-1" taskId="T-1" runId={7} />);
  await vi.waitFor(() => expect(calls.length).toBe(1));
  expect(container.textContent).toBe("");
});

test("сводка: суммы, свои группы, крупнейшие чужие с PID; не вся RAM", async () => {
  const ext = (n: number, pid: number, mb: number) => row({ kind: "external", key: `e${n}`, name: `app${n}`, pid, bytes: mb * MB, project_id: null, runner: null, run_id: null, task_id: null });
  mockApi({
    "GET /api/engines/process-memory": snap([row(), row({ kind: "check", key: "c", name: "vitest", bytes: 80 * MB }), ext(1, 501, 100), ext(2, 502, 900), ext(3, 503, 400), ext(4, 504, 10), ext(5, 505, 20), ext(6, 506, 30)], {
      totals: { runners: 300 * MB, checks: 80 * MB, external: null },
    }),
  });
  ui(<MachineMemory />);
  await screen.findByTestId("memory-total-runners");
  const box = within(await screen.findByTestId("machine-memory"));
  expect(box.getByTestId("memory-total-runners").textContent).toContain("300 МБ");
  expect(box.getByTestId("memory-total-checks").textContent).toContain("80 МБ");
  expect(box.getByText("Это сумма по процессам, а не вся занятая память машины.")).toBeTruthy();
  expect(box.getByText("PID 502")).toBeTruthy();
  expect(box.queryByText("app4")).toBeNull();
  expect(box.getAllByTestId("memory-row").length).toBe(2 + 5);
});

test("сводка: ошибка запроса — короткая строка", async () => {
  mockApi({ "GET /api/engines/process-memory": () => new Response("x", { status: 500 }) });
  ui(<MachineMemory />);
  expect(await screen.findByText("Память процессов недоступна")).toBeTruthy();
});

test("опрос общий: два потребителя — один запрос, повтор по периоду", async () => {
  const { calls } = mockApi({ "GET /api/engines/process-memory": snap([row()]) });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  ui(
    <>
      <RunnerMemory projectId={1} runnerName="dev-1" taskId="T-1" runId={7} />
      <MachineMemory />
    </>,
  );
  await vi.waitFor(() => expect(calls.length).toBe(1));
  await vi.advanceTimersByTimeAsync(10_100);
  await vi.waitFor(() => expect(calls.length).toBe(2));
});
