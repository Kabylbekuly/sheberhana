import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { BarChart, Meter, ShareBar, Sparkline } from "./index";

afterEach(cleanup);

const days = (values: number[]) => values.map((value, i) => ({ key: `d${i}`, label: String(i + 1), value, hint: `День ${i + 1}: ${value}` }));

test("BarChart: 14 столбцов, наибольший во всю область, нулевой доступен с клавиатуры", () => {
  const values = [1, 0, 3, 5, 2, 4, 1, 1, 2, 3, 4, 2, 1, 2];
  render(<BarChart data={days(values)} height={118} />);
  const bars = screen.getAllByTestId("bar");
  expect(bars).toHaveLength(14);
  const heights = bars.map((b) => Number(b.getAttribute("height")));
  expect(Math.max(...heights)).toBe(100);
  expect(heights[1]).toBe(0);
  expect(screen.getAllByRole("button")[1].getAttribute("tabindex")).toBe("0");
});

test("BarChart: onSelect по нажатию и Enter, выбранный выделен", async () => {
  const onSelect = vi.fn();
  render(<BarChart data={days([1, 2])} selectedKey="d1" onSelect={onSelect} />);
  const buttons = screen.getAllByRole("button");
  await userEvent.click(buttons[0]);
  expect(onSelect).toHaveBeenLastCalledWith("d0");
  buttons[1].focus();
  await userEvent.keyboard("{Enter}");
  expect(onSelect).toHaveBeenLastCalledWith("d1");
  expect(screen.getAllByTestId("bar")[1].getAttribute("data-selected")).toBe("true");
  expect(screen.getAllByText("День 2: 2").length).toBeGreaterThan(0);
});

test("BarChart: пустые данные — текст empty", () => {
  render(<BarChart data={[]} empty="Пока нет запусков" />);
  expect(screen.getByText("Пока нет запусков")).toBeTruthy();
});

test("ShareBar: части 3, 0, 1 — две части 75% и 25%", () => {
  render(
    <ShareBar
      parts={[
        { key: "a", label: "Работа", value: 3, tone: "primary" },
        { key: "b", label: "Пауза", value: 0, tone: "warning" },
        { key: "c", label: "Готово", value: 1, tone: "success" },
      ]}
    />,
  );
  const parts = screen.getAllByTestId("share-part");
  expect(parts.map((p) => p.getAttribute("width"))).toEqual(["75", "25"]);
  const img = screen.getByRole("img");
  expect(img.getAttribute("aria-label")).toContain("Работа 3 (75%)");
  expect(screen.getByText("Пауза")).toBeTruthy();
});

test("Sparkline: рисует линию", () => {
  render(<Sparkline values={[1, 3, 2]} label="Расход" />);
  expect(screen.getByTestId("spark-line").getAttribute("points")?.split(" ")).toHaveLength(3);
});

test("Meter: 85% — предупреждение, 120% — превышение в пределах шкалы, без max — число", () => {
  const { container, rerender } = render(<Meter value={85} max={100} />);
  expect(container.querySelector("[data-state]")?.getAttribute("data-state")).toBe("warn");
  rerender(<Meter value={120} max={100} />);
  expect(container.querySelector("[data-state]")?.getAttribute("data-state")).toBe("over");
  expect(screen.getByTestId("meter-fill").getAttribute("width")).toBe("100");
  rerender(<Meter value={7} valueLabel="7 шт." />);
  expect(screen.queryByRole("meter")).toBeNull();
  expect(screen.getByText("7 шт.")).toBeTruthy();
});

test("в файлах папки нет hex-цветов", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const f of readdirSync(dir).filter((n) => /\.tsx?$/.test(n) && n !== "charts.test.tsx")) {
    expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  }
});
