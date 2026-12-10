import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { PlanUsage } from "@sheberhana/shared";
import { mockApi, newClient, sent } from "../../test/helpers.tsx";
import { PlanUsageButton, untilText, windowLabel } from "./PlanUsage.tsx";

const NOW = new Date();
const later = (min: number) => {
  const d = new Date(NOW.getTime() + min * 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

function usage(over: Partial<PlanUsage> = {}): PlanUsage {
  return {
    now: later(0),
    fetched_at: later(-1),
    refreshing: false,
    threshold_pct: 90,
    providers: [
      {
        engine: "claude",
        status: "ok",
        max_pct: 52,
        as_of: later(-1),
        windows: [
          { id: "seven_day", minutes: 10080, used_pct: 52, resets_at: later(2 * 24 * 60 + 125), source: "cli" },
          { id: "seven_day:fable", minutes: 10080, model: "Fable", used_pct: 20, resets_at: later(2 * 24 * 60 + 125), source: "cli" },
        ],
      },
      {
        engine: "codex",
        status: "ok",
        max_pct: 96,
        as_of: later(-30),
        plan: "plus",
        windows: [{ id: "seven_day", minutes: 10080, used_pct: 96, resets_at: later(90), source: "session_log" }],
      },
      { engine: "qwen", status: "none", max_pct: null, as_of: null, windows: [], reason: "qwen не сообщает лимит подписки" },
      { engine: "antigravity", status: "none", max_pct: null, as_of: null, windows: [], reason: "agy не сообщает лимит подписки" },
    ],
    stats: { days: 7, runs: 10, seconds: 240, merged: 3 },
    ...over,
  };
}

function show() {
  const client = newClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <PlanUsageButton />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("кнопка: полоски провайдеров с данными, без данных — серая подпись «—» с причиной; сводка — проценты, сброс, «нет данных» с причиной, ссылка на «Расход»", async () => {
  mockApi({ "GET /api/plan-usage": usage() });
  show();
  const button = await screen.findByRole("button", { name: /Лимиты подписок: Claude 52%, Codex 96%/ });
  expect(within(button).getByText("52%")).toBeTruthy();
  // движок без данных — подпись и «—» серым, причина во всплывающей подсказке; полоски и процента у него нет
  const qwenBar = button.querySelector('[data-engine="qwen"]');
  expect(qwenBar?.getAttribute("data-status")).toBe("none");
  expect(qwenBar?.textContent).toBe("Qw—");
  expect(qwenBar?.getAttribute("title")).toMatch(/qwen/i);

  await userEvent.click(button);
  const claude = (await screen.findByText("Claude")).closest("li")!;
  expect(within(claude).getByText("52% использовано")).toBeTruthy();
  expect(within(claude).getByText(/сброс через 2 дн 2 ч/)).toBeTruthy();
  const codex = screen.getByText("Codex").closest("li")!;
  expect(within(codex).getByRole("progressbar").className).toContain("bg-destructive");
  const qwen = screen.getByText("Qwen").closest("li")!;
  expect(within(qwen).getByText("нет данных")).toBeTruthy();
  expect(within(qwen).getByText("qwen не сообщает лимит подписки")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Расход и история/ }).getAttribute("href")).toBe("/usage");
});

test("переключатели «Осталось» и «Подробно» меняют вид и запоминаются в браузере", async () => {
  mockApi({ "GET /api/plan-usage": usage() });
  const first = show();
  await userEvent.click(await screen.findByRole("button", { name: /Лимиты подписок/ }));
  await userEvent.click(await screen.findByRole("radio", { name: "Осталось" }));
  expect(screen.getByText("48% осталось")).toBeTruthy();
  await userEvent.click(screen.getByRole("radio", { name: "Подробно" }));
  // подробно — каждое окно отдельно, с моделью
  expect(screen.getByText("Неделя · Fable")).toBeTruthy();
  expect(screen.getByText(/^80%/)).toBeTruthy();
  expect(localStorage.getItem("sheberhana.planUsage.show")).toBe("left");
  expect(localStorage.getItem("sheberhana.planUsage.view")).toBe("detail");

  first.unmount();
  show();
  await userEvent.click(await screen.findByRole("button", { name: /Лимиты подписок/ }));
  expect(await screen.findByText("Неделя · Fable")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Осталось" }).getAttribute("aria-checked")).toBe("true");
});

test("«Обновить лимиты» шлёт POST и показывает свежие цифры", async () => {
  const fresh = usage();
  fresh.providers[0] = { ...fresh.providers[0]!, max_pct: 61, windows: [{ ...fresh.providers[0]!.windows[0]!, used_pct: 61 }] };
  const { calls } = mockApi({ "GET /api/plan-usage": usage(), "POST /api/plan-usage/refresh": fresh });
  show();
  await userEvent.click(await screen.findByRole("button", { name: /Лимиты подписок/ }));
  await userEvent.click(screen.getByRole("button", { name: "Обновить лимиты" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/plan-usage/refresh")).toHaveLength(1));
  expect(await screen.findByText("61% использовано")).toBeTruthy();
});

test("время до сброса", () => {
  const now = new Date(2026, 11, 9, 12, 0, 0);
  expect(untilText("2026-12-09 12:20:00", now)).toBe("через 20 мин");
  expect(untilText("2026-12-09 14:05:00", now)).toBe("через 2 ч 05 мин");
  expect(untilText("2026-12-11 17:00:00", now)).toBe("через 2 дн 5 ч");
  expect(untilText("2026-12-09 11:00:00", now)).toBe("сейчас");
});

test("окно отказа движка по лимиту подписано «Лимит исчерпан»", () => {
  expect(windowLabel({ id: "limit_hit", minutes: null, used_pct: 100, resets_at: "2026-12-12 16:00:00", source: "stream" })).toBe("Лимит исчерпан");
  expect(windowLabel({ id: "auth_lost", minutes: null, used_pct: 100, resets_at: null, source: "stream" })).toBe("Вход слетел");
  expect(windowLabel({ id: "seven_day", minutes: 10080, used_pct: 10, resets_at: null, source: "cli" })).toBe("Неделя");
});

function twoClaude(): PlanUsage {
  const u = usage();
  u.providers = [
    { engine: "claude", status: "ok", max_pct: 30, as_of: later(-1), windows: [{ id: "seven_day", minutes: 10080, used_pct: 30, resets_at: later(90), source: "cli" }] },
    {
      engine: "claude",
      account_id: "work",
      account_label: "Рабочий",
      status: "ok",
      max_pct: 70,
      as_of: later(-1),
      windows: [{ id: "seven_day", minutes: 10080, used_pct: 70, resets_at: later(300), source: "cli" }],
    },
    { engine: "claude", account_id: "spare", status: "error", max_pct: null, as_of: null, windows: [], reason: "вход слетел" },
  ];
  return u;
}

test("два аккаунта одного движка: свои метки, проценты, ошибки; без повторов ключей; старый ответ без метки", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const fresh = twoClaude();
  fresh.providers[1] = { ...fresh.providers[1]!, max_pct: 75, windows: [{ ...fresh.providers[1]!.windows[0]!, used_pct: 75 }] };
  mockApi({ "GET /api/plan-usage": twoClaude(), "POST /api/plan-usage/refresh": fresh });
  show();
  const button = await screen.findByRole("button", { name: /Claude · default 30%, Claude · Рабочий 70%, Claude · spare ошибка/ });
  expect(button.querySelectorAll("[data-engine='claude']")).toHaveLength(3);
  await userEvent.click(button);
  const rows = document.querySelectorAll("li[data-engine='claude']");
  expect(rows).toHaveLength(3);
  const work = document.querySelector("li[data-account='work']") as HTMLElement;
  expect(within(work).getByText("Рабочий").getAttribute("title")).toBe("Аккаунт: work");
  expect(within(work).getByText("70% использовано")).toBeTruthy();
  expect(within(work).getByRole("progressbar").getAttribute("aria-label")).toMatch(/Claude · Рабочий: 70% использовано/);
  const dflt = document.querySelector("li[data-account='default']") as HTMLElement;
  expect(within(dflt).getByText("30% использовано")).toBeTruthy();
  const spare = document.querySelector("li[data-account='spare']") as HTMLElement;
  expect(within(spare).getByText("вход слетел")).toBeTruthy();
  expect(within(spare).getByText("нет данных")).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: "Обновить лимиты" }));
  expect(await screen.findByText("75% использовано")).toBeTruthy();
  expect(document.querySelectorAll("li[data-engine='claude']")).toHaveLength(3);
  expect(err.mock.calls.some((c) => String(c[0]).includes("same key"))).toBe(false);
  err.mockRestore();
});

test("один аккаунт default без метки", async () => {
  mockApi({ "GET /api/plan-usage": usage() });
  show();
  await userEvent.click(await screen.findByRole("button", { name: /Лимиты подписок/ }));
  expect(document.querySelector("li[data-engine='claude'] [title^='Аккаунт']")).toBeNull();
});
