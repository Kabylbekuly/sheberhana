import { afterEach, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { UsageOverview } from "@sheberhana/shared";
import { setLanguageForTests } from "@/i18n";
import { usageLimit } from "../../test/fixtures.ts";
import { UsageSummary } from "./UsageSummary.tsx";

afterEach(async () => {
  cleanup();
  await setLanguageForTests("ru");
});

function overview(over: Partial<UsageOverview> = {}): UsageOverview {
  return {
    period: "week",
    total: {
      runs: 12,
      tokens: 1_200_000,
      output: 35_000,
      cost_usd: 4.5,
      seconds: 3725,
      week_pct: 20,
      estimate: false,
    },
    failed: 0,
    limits: [usageLimit()],
    days: [
      { day: "2026-11-24", runs: 4, tokens: 400_000, cost_usd: 1.5 },
      { day: "2026-11-25", runs: 8, tokens: 800_000, cost_usd: 3.0 },
    ],
    reconcile_available: false,
    ...over,
  };
}

test("лимит движка с used_pct: 66 и resets_at — полоса progressbar, aria-valuenow=66 и время сброса", () => {
  render(<UsageSummary data={overview()} />);
  const region = screen.getByRole("region", { name: "Лимит недели" });
  expect(region.className).toContain("flex-wrap");
  const claude = region.querySelector<HTMLElement>("[data-engine='claude']")!;
  expect(claude.textContent).toContain("Claude");
  expect(claude.textContent).toContain("66%");
  // 2026-11-27 — пятница
  expect(claude.textContent).toContain("сброс пт 17:00");
  expect(claude.textContent).not.toContain("≈");
  expect(claude.textContent).not.toContain("оценка");
  const bar = within(claude).getByRole("progressbar", { name: "Claude: использовано за неделю" });
  expect(bar.getAttribute("aria-valuenow")).toBe("66");
  expect(bar.getAttribute("aria-valuemin")).toBe("0");
  expect(bar.getAttribute("aria-valuemax")).toBe("100");
  expect(bar.className).toContain("bg-primary");
});

test("цвета полос лимитов: ≥80% — bg-warning, ≥100% — bg-destructive с шириной 100%, estimate — ≈ и оценка", () => {
  render(
    <UsageSummary
      data={overview({
        limits: [
          usageLimit({ engine: "claude", used_pct: 82, left_pct: 18, resets_at: "2026-11-27 17:00:00", source: "engine" }),
          usageLimit({ engine: "codex", used_pct: 112, left_pct: 0, resets_at: null, source: "engine" }),
          usageLimit({ engine: "gemini", used_pct: 12.3, left_pct: 87.7, resets_at: null, source: "estimate" }),
        ],
      })}
    />,
  );
  const region = screen.getByRole("region", { name: "Лимит недели" });
  const bars = within(region).getAllByRole("progressbar");
  expect(bars).toHaveLength(3);

  expect(bars[0]!.getAttribute("aria-valuenow")).toBe("82");
  expect(bars[0]!.className).toContain("bg-warning");

  expect(bars[1]!.getAttribute("aria-valuenow")).toBe("100");
  expect(bars[1]!.style.width).toBe("100%");
  expect(bars[1]!.className).toContain("bg-destructive");
  expect(region.querySelector("[data-engine='codex']")!.textContent).toContain("112%");

  const gemini = region.querySelector("[data-engine='gemini']")!;
  expect(gemini.textContent).toContain("≈12%");
  expect(gemini.textContent).toContain("оценка");
  expect(bars[2]!.getAttribute("aria-valuenow")).toBe("12");
});

test("неизвестный лимит (used_pct: null) — имя и «—», без полосы, «лимит недели не известен» только в title", () => {
  render(
    <UsageSummary
      data={overview({
        limits: [
          usageLimit({ engine: "claude", used_pct: 66 }),
          { engine: "codex", used_pct: null, left_pct: null, resets_at: null, source: null },
        ],
      })}
    />,
  );
  const region = screen.getByRole("region", { name: "Лимит недели" });
  expect(within(region).getAllByRole("progressbar")).toHaveLength(1);
  const codex = region.querySelector<HTMLElement>("[data-engine='codex']")!;
  expect(within(codex).queryByRole("progressbar")).toBeNull();
  expect(codex.textContent).toBe("Codex—");
  expect(codex.getAttribute("title")).toBe("лимит недели не известен");
  expect(document.body.textContent).not.toContain("лимит недели не известен");
});

test("пустой список лимитов — блок лимитов не рисуется", () => {
  render(<UsageSummary data={overview({ limits: [] })} />);
  expect(screen.queryByRole("region", { name: "Лимит недели" })).toBeNull();
});

test("showLimits=false скрывает полосы лимитов даже при непустых limits, оставляя итоги и график", () => {
  render(<UsageSummary data={overview()} showLimits={false} />);
  expect(screen.queryByRole("region", { name: "Лимит недели" })).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.getByText("$4.50")).toBeTruthy();
  expect(screen.getByText("1.2 млн")).toBeTruthy();
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getAllByTestId("bar")).toHaveLength(2);
});

test("итоги за период: деньги, токены, запуски, карточек не больше 3, без мелких пояснений", () => {
  const { container } = render(<UsageSummary data={overview()} />);
  const cards = container.querySelectorAll("[data-slot='card']");
  expect(cards.length).toBeLessThanOrEqual(3);
  expect(cards.length).toBe(3);

  expect(screen.getByText("$4.50")).toBeTruthy();
  expect(screen.getByText("1.2 млн")).toBeTruthy();
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.queryByText(/неудачных/)).toBeNull();

  // пояснений мелким текстом нет
  expect(document.body.textContent).not.toContain("Расход запусков приложения");
  expect(document.body.textContent).not.toContain("доля недельного лимита подписки");
});

test("неудачные запуски > 0 показываются в карточке запусков, карточек по-прежнему 3", () => {
  const { container } = render(<UsageSummary data={overview({ failed: 3 })} />);
  expect(container.querySelectorAll("[data-slot='card']")).toHaveLength(3);
  expect(screen.getByText("неудачных: 3")).toBeTruthy();
});

test("график по дням строится из data.days, по столбцу на день, подсказка показывает стоимость и токены", () => {
  render(
    <UsageSummary
      data={overview({
        days: [
          { day: "2026-11-24", runs: 2, tokens: 150_000, cost_usd: 1.0 },
          { day: "2026-11-25", runs: 4, tokens: 600_000, cost_usd: 2.0 },
          { day: "2026-11-26", runs: 1, tokens: 50_000, cost_usd: 0.5 },
        ],
      })}
    />,
  );
  const bars = screen.getAllByTestId("bar");
  expect(bars).toHaveLength(3);
  const heights = bars.map((b) => Number(b.getAttribute("height")));
  // 2.0 — максимум, 1.0 — половина, 0.5 — четверть
  expect(heights[1]).toBeGreaterThan(heights[0]!);
  expect(heights[0]).toBeGreaterThan(heights[2]!);
  expect(heights[0]).toBeCloseTo(heights[1]! / 2, 1);
  expect(heights[2]).toBeCloseTo(heights[1]! / 4, 1);

  const buttons = screen.getAllByRole("button");
  expect(buttons).toHaveLength(3);
  expect(buttons[0]!.getAttribute("aria-label")).toBe("24.11.2026: $1.00 · 150 тыс. токенов");
  fireEvent.mouseEnter(buttons[1]!);
  expect(screen.getByText("25.11.2026: $2.00 · 600 тыс. токенов")).toBeTruthy();
});

test("пустой ряд days — подпись BarChart по умолчанию («Нет данных»)", () => {
  render(<UsageSummary data={overview({ days: [] })} />);
  expect(screen.queryAllByTestId("bar")).toHaveLength(0);
  expect(screen.getByText("Нет данных")).toBeTruthy();
});

test("английский интерфейс: строки переведены", async () => {
  await setLanguageForTests("en");
  render(
    <UsageSummary
      data={overview({
        failed: 2,
        limits: [
          usageLimit({ engine: "claude", used_pct: 66, left_pct: 34, resets_at: "2026-11-27 17:00:00", source: "estimate" }),
          { engine: "codex", used_pct: null, left_pct: null, resets_at: null, source: null },
        ],
        days: [{ day: "2026-11-24", runs: 2, tokens: 150_000, cost_usd: 1.0 }],
      })}
    />,
  );
  expect(screen.getByRole("region", { name: "Spending summary" })).toBeTruthy();
  const limits = screen.getByRole("region", { name: "Weekly limit" });
  expect(limits.textContent).toContain("resets Fri 17:00");
  expect(limits.textContent).toContain("estimate");
  expect(limits.querySelector("[data-engine='codex']")!.getAttribute("title")).toBe("weekly limit is unknown");
  expect(screen.getByText("Spending")).toBeTruthy();
  expect(screen.getByText("Tokens")).toBeTruthy();
  expect(screen.getByText("Runs")).toBeTruthy();
  expect(screen.getByText("failed: 2")).toBeTruthy();
  expect(screen.getByText("By day")).toBeTruthy();
  expect(screen.getByRole("button").getAttribute("aria-label")).toBe("24.11.2026: $1.00 · 150k tokens");
});
