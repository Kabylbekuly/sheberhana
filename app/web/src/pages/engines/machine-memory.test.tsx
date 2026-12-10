import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { mockApi, newClient } from "../../test/helpers.tsx";
import { RunLimits } from "./RunLimits.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const limits = {
  run_silent_min: 25, run_max_min: 120, default_silent_min: 25, default_max_min: 120, custom_silent: false, custom_max: false,
  machine: { load1: 1, cores: 8, load_limit: 16, pressure: "normal", overloaded: null },
};
const MB = 2 ** 20;
const mem = {
  state: "fresh", sampled_at: new Date().toISOString(), metric: "mixed", partial: true,
  totals: { runners: 600 * MB, checks: 100 * MB, external: null },
  consumers: [
    { kind: "external", key: "e", project_id: null, runner: null, run_id: null, task_id: null, name: "Browser", pid: 4242, bytes: 2048 * MB, metric: "rss", sampled_at: null, partial: false },
  ],
};

test("«Машина сейчас»: суммы, смешанный замер и чужой процесс с PID", async () => {
  mockApi({ "GET /api/engines/run-limits": limits, "GET /api/engines/process-memory": mem });
  render(<QueryClientProvider client={newClient()}><RunLimits /></QueryClientProvider>);
  await screen.findByTestId("memory-total-runners");
  const box = within(await screen.findByTestId("machine-memory"));
  expect(box.getByTestId("memory-total-runners").textContent).toContain("600 МБ");
  expect(box.getByTestId("memory-total-runners").textContent).toContain("смешанный замер");
  expect(box.getByTestId("memory-total-checks").textContent).toContain("100 МБ");
  expect(box.getByText("PID 4242")).toBeTruthy();
  expect(box.getByText("Browser")).toBeTruthy();
});

test("ошибка памяти не ломает настройки", async () => {
  mockApi({ "GET /api/engines/run-limits": limits, "GET /api/engines/process-memory": () => new Response("x", { status: 500 }) });
  render(<QueryClientProvider client={newClient()}><RunLimits /></QueryClientProvider>);
  expect(await screen.findByText("Память процессов недоступна")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Сохранить пределы" })).toBeTruthy();
});
