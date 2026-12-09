import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setLanguageForTests } from "@/i18n";
import { mockApi, renderAt } from "../../test/helpers.tsx";
import { model } from "../../test/fixtures.ts";

// Английский интерфейс «Модели и движки» (SPR-73): сводка движков и раскрытие «Дополнительно» без кириллицы.

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const ENGINES = [
  { name: "claude", installed: true, version: "2.1.0" },
  { name: "antigravity", installed: false },
];
const GB = 2 ** 30;
const MEMORY = { total_bytes: 16 * GB, available_bytes: Math.round(2.3 * GB), min_free_mb: 2048, auto_min_free_mb: 2048, custom: false, agent_mb: 512 };
const LIMITS = {
  run_silent_min: 25, run_max_min: 120, default_silent_min: 25, default_max_min: 120, custom_silent: false, custom_max: false,
  machine: { load1: 3.58, cores: 12, load_limit: 24, pressure: "normal", swap_used_bytes: 3.5 * GB, swap_total_bytes: 5 * GB, overloaded: null },
};
const RELIABILITY = {
  settings: { window: 20, min_runs: 5, max_failure_share: 0.25, overrides: {} },
  items: [
    {
      engine: "claude",
      model: "",
      runs: 10,
      failures: 2,
      share: 0.2,
      streak: 4,
      kinds: { start: 1, quit: 1 },
      unreliable: false,
      source: "auto",
    },
  ],
};

beforeEach(async () => {
  localStorage.clear();
  await setLanguageForTests("en");
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

function api() {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/models": [model({ id: 1, model_id: "claude-sonnet-5-5", engine: "claude", name: "Sonnet", tier: "mid" })],
    "GET /api/engines": ENGINES,
    "GET /api/engines/memory": MEMORY,
    "GET /api/engines/run-limits": LIMITS,
    "GET /api/engines/reliability": RELIABILITY,
  });
}

const CYRILLIC = /[А-Яа-яЁё]/;

test("сводка движков по-английски: заголовки, состояние, число моделей, кнопка проверки", async () => {
  api();
  renderAt("/models");
  const summary = await screen.findByRole("region", { name: "Engines" });
  expect(await within(summary).findByText("installed")).toBeTruthy();
  expect(within(summary).getByText("not installed")).toBeTruthy();
  expect(within(summary).getByText("2.1.0")).toBeTruthy();
  expect(within(summary).getByRole("columnheader", { name: "Models" })).toBeTruthy();
  expect(within(summary).getByRole("columnheader", { name: "Check" })).toBeTruthy();
  expect(within(summary).getAllByRole("button", { name: "Test connection" })).toHaveLength(2);
  expect(summary.textContent).not.toMatch(CYRILLIC);
  expect(screen.getByRole("link", { name: "Model rating" }).getAttribute("href")).toBe("/ratings");
  expect(document.querySelector('a[href="/engines"]')).toBeNull();
});

test("«Дополнительно» по-английски: служебные разделы без кириллицы после раскрытия", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/models");
  await screen.findByText("Sonnet");
  const toggle = screen.getAllByRole("button", { name: "More" }).find((b) => !b.closest("nav"));
  expect(toggle).toBeTruthy();
  await user.click(toggle!);
  const content = document.getElementById(toggle!.getAttribute("aria-controls")!)!;
  expect(await within(content).findByRole("region", { name: "Run watchdog" })).toBeTruthy();
  expect(within(content).getByRole("region", { name: "Machine memory" })).toBeTruthy();
  expect(within(content).getByRole("region", { name: "Reliability" })).toBeTruthy();
  expect(content.textContent).not.toMatch(CYRILLIC);
});
