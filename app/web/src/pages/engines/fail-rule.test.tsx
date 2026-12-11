import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { FakeSocket, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { Reliability } from "./Reliability.tsx";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const SETTINGS = { window: 20, min_runs: 5, max_failure_share: 0.25, overrides: {} };
const item = (over: Record<string, unknown> = {}) => ({
  engine: "qwen",
  model: "qwen4-max",
  runs: 10,
  failures: 4,
  share: 0.4,
  streak: 0,
  kinds: { quit: 4 },
  unreliable: false,
  source: "auto",
  ...over,
});
const view = (items: unknown[], settings: Record<string, unknown> = SETTINGS) => ({ settings, items });

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderNode(node: ReactNode) {
  return render(<QueryClientProvider client={newClient()}>{node}</QueryClientProvider>);
}

const RULE = { days: 7, runs: 30, failures: 12, share: 0.4, off: true, probe_due: true };

test("колонка доли за N дней и бейдж «отключена правилом»", async () => {
  mockApi({ "GET /api/engines/reliability": view([item({ rule: RULE }), item({ model: "other", rule: undefined })]) });
  renderNode(<Reliability />);
  await screen.findByText("qwen4-max");
  expect(screen.getByRole("columnheader", { name: "Сбои за 7 дн." })).toBeTruthy();
  const row = screen.getByText("qwen4-max").closest("tr") as HTMLElement;
  expect(within(row).getByText("12 из 30 (40%)")).toBeTruthy();
  expect(within(row).getByText("отключена правилом")).toBeTruthy();
  expect(within(row).getByText("ждёт пробную задачу")).toBeTruthy();
  const other = screen.getByText("other").closest("tr") as HTMLElement;
  expect(within(other).queryByText("отключена правилом")).toBeNull();
  expect(within(other).getAllByText("—").length).toBeGreaterThan(0);
});

test("ответ без rule и fail_rule: значения по умолчанию", async () => {
  mockApi({ "GET /api/engines/reliability": view([item()]) });
  renderNode(<Reliability />);
  await screen.findByText("qwen4-max");
  expect((screen.getByLabelText("Окно, дней") as HTMLInputElement).value).toBe("7");
  expect((screen.getByRole("checkbox", { name: "Правило включено" }) as HTMLElement).getAttribute("aria-checked")).toBe("true");
});

test("сохранение правила шлёт fail_rule", async () => {
  const { calls } = mockApi({
    "GET /api/engines/reliability": view([item()]),
    "PUT /api/engines/reliability/settings": view([item()], { ...SETTINGS, fail_rule: { enabled: false, days: 14, min_runs: 20, max_failure_share: 0.3 } }),
  });
  renderNode(<Reliability />);
  const user = userEvent.setup();
  const days = await screen.findByLabelText("Окно, дней");
  await user.clear(days);
  await user.type(days, "14");
  const share = screen.getByLabelText("Порог доли сбоев, %");
  await user.clear(share);
  await user.type(share, "30");
  await user.click(screen.getByRole("checkbox", { name: "Правило включено" }));
  await user.click(screen.getByRole("button", { name: "Сохранить правило" }));
  await vi.waitFor(() => expect(sent(calls, "PUT", "/api/engines/reliability/settings")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")[0]?.body).toEqual({
    ...SETTINGS,
    fail_rule: { enabled: false, days: 14, min_runs: 20, max_failure_share: 0.3 },
  });
});

test("неверное число — ошибка без запроса", async () => {
  const { calls } = mockApi({ "GET /api/engines/reliability": view([item()]) });
  renderNode(<Reliability />);
  const user = userEvent.setup();
  const days = await screen.findByLabelText("Окно, дней");
  await user.clear(days);
  await user.type(days, "99");
  await user.click(screen.getByRole("button", { name: "Сохранить правило" }));
  expect(await screen.findByText(/окно — 1–30 дней/)).toBeTruthy();
  expect(sent(calls, "PUT", "/api/engines/reliability/settings")).toHaveLength(0);
});
