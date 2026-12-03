import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { json, mockApi, newClient } from "../../../test/helpers.tsx";
import { engineQuota, quota, quotaPeriod } from "../../../test/fixtures.ts";
import { QuotaTiles } from "./QuotaTiles.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function view() {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <QuotaTiles />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function show(data: unknown) {
  mockApi({ "GET /api/quota": data });
  return view();
}

const limited = (over: Parameters<typeof quotaPeriod>[0]) =>
  quotaPeriod({ since: "2026-11-20 08:00:00", resets_at: "2026-11-20 13:00:00", limit_tokens: 1_000_000, ...over });

const claude = engineQuota({
  engine: "claude",
  configured: true,
  window_hours: 5,
  level: "warn",
  window: limited({ spent_tokens: 850_000, left_tokens: 150_000, share: 0.85, level: "warn" }),
  week: limited({ spent_tokens: 100_000, left_tokens: 900_000, share: 0.1, level: "ok", resets_at: "2026-11-23 00:00:00" }),
});

const tile = (engine: string) => document.querySelector(`[data-engine="${engine}"]`) as HTMLElement;
const loaded = () => waitFor(() => expect(document.querySelector("[data-engine]")).toBeTruthy());

test("три плитки по порядку ответа", async () => {
  show(quota());
  await loaded();
  const names = [...document.querySelectorAll("[data-engine]")].map((n) => n.getAttribute("data-engine"));
  expect(names).toEqual(["claude", "codex", "antigravity"]);
});

test("warn: остаток, полоска 85%, подпись, сброс", async () => {
  show(quota({ engines: [claude] }));
  await loaded();
  const t = tile("claude");
  expect(t.getAttribute("data-level")).toBe("warn");
  expect(within(t).getByText("Окно 5 ч")).toBeTruthy();
  expect(within(t).getByText("потрачено 850 тыс. из 1.0 млн")).toBeTruthy();
  expect(within(t).getByText("осталось 150 тыс.")).toBeTruthy();
  expect(within(t).getAllByRole("progressbar")[0].getAttribute("aria-valuenow")).toBe("85");
  expect(within(t).getByText("потрачено 80%+")).toBeTruthy();
  expect(within(t).getByText("сброс через 2 ч 45 мин (в 13:00)")).toBeTruthy();
  expect(within(t).queryByRole("link", { name: "Задать лимиты" })).toBeNull();
});

test("сервис прислал проценты: «использовано/осталось», «≈» у оценки, без долларов", async () => {
  const e = engineQuota({
    engine: "claude",
    configured: true,
    window_hours: 5,
    level: "ok",
    window: limited({ share: 0.2, level: "ok", used_pct: 20, left_pct: 80, source: "engine" }),
    week: limited({
      share: 0.66,
      level: "ok",
      spent_usd: 12,
      limit_usd: 20,
      used_pct: 66,
      left_pct: 34,
      source: "estimate",
      resets_at: "2026-11-23 00:00:00",
    }),
  });
  show(quota({ engines: [e] }));
  await loaded();
  const t = tile("claude");
  expect(within(t).getByText(/использовано 20%/).textContent).toBe("использовано 20% · осталось 80%");
  const week = within(t).getByText(/использовано ≈66%/);
  expect(week.textContent).toBe("использовано ≈66% · осталось ≈34% (оценка)");
  expect(within(t).getAllByRole("progressbar").map((b) => b.getAttribute("aria-valuenow"))).toEqual(["20", "66"]);
  expect(t.textContent).not.toContain("$");
  expect(within(t).getAllByText(/сброс через/)).toHaveLength(2);
});

test("перерасход: полоска 100%, «лимит исчерпан»", async () => {
  const e = engineQuota({
    engine: "claude",
    configured: true,
    level: "over",
    window: limited({ spent_tokens: 1_300_000, left_tokens: 0, share: 1.3, level: "over" }),
  });
  show(quota({ engines: [e] }));
  await loaded();
  const t = tile("claude");
  expect(t.getAttribute("data-level")).toBe("over");
  expect(within(t).getByText("лимит исчерпан")).toBeTruthy();
  expect(within(t).getAllByRole("progressbar")[0].getAttribute("aria-valuenow")).toBe("100");
});

test("отказ по лимиту: «до» и «примерно до»", async () => {
  const hit = {
    engine: "claude",
    text: "limit",
    time: "2026-11-20 10:00:00",
    until: "2026-11-20 15:00:00",
    until_known: true,
    project_id: 1,
    task_id: null,
    run_id: null,
    agent: "dev-1",
  };
  show(
    quota({
      engines: [
        { ...claude, level: "over", hit },
        { ...claude, engine: "codex", level: "over", hit: { ...hit, until_known: false } },
      ],
    }),
  );
  await loaded();
  expect(within(tile("claude")).getByText("отказ по лимиту, до 15:00")).toBeTruthy();
  expect(within(tile("codex")).getByText("отказ по лимиту, примерно до 15:00")).toBeTruthy();
});

test("без лимитов: только потрачено и ссылка «Задать лимиты»", async () => {
  const g = engineQuota({
    engine: "antigravity",
    window: quotaPeriod({ since: "2026-11-20 09:00:00", spent_tokens: 12_000, spent_usd: 0.5 }),
  });
  show(quota({ engines: [g] }));
  await loaded();
  const t = tile("antigravity");
  expect(t.getAttribute("data-level")).toBe("none");
  expect(within(t).getByText("потрачено 12 тыс. токенов · $0.50")).toBeTruthy();
  expect(within(t).getByRole("link", { name: "Задать лимиты" }).getAttribute("href")).toBe("/limits");
  expect(within(t).queryByRole("progressbar")).toBeNull();
});

test("окно с since: null — «окно не начато»", async () => {
  const e = engineQuota({
    engine: "claude",
    configured: true,
    level: "ok",
    window: quotaPeriod({ limit_tokens: 1000, level: "ok", share: 0 }),
    week: limited({ share: 0.1, level: "ok", left_tokens: 900_000 }),
  });
  show(quota({ engines: [e] }));
  await loaded();
  expect(within(tile("claude")).getByText("окно не начато")).toBeTruthy();
});

test("загрузка — скелет", () => {
  mockApi({ "GET /api/quota": () => new Promise<Response>(() => {}) });
  const { container } = view();
  expect(container.querySelector("[role=status]")).toBeTruthy();
});

test("ошибка — текст и «Повторить»", async () => {
  mockApi({ "GET /api/quota": () => json({ error: "boom", message: "нет связи" }, 500) });
  view();
  expect(await screen.findByText(/нет связи/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
});
