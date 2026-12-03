import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { GraphNode, ProjectGraph } from "@sheberhana/shared";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { rng } from "../../test/force-graph-mock.ts";

// Здесь библиотека force-graph настоящая (без заглушки): проверяем, что она принимает наши настройки,
// считает укладку и зовёт нашу функцию рисования. В jsdom нет Canvas — контекст подменён пустышкой,
// которая считает вызовы; сама растеризация тут не проверяется.

const counts = new Map<string, number>();
const count = (op: string) => counts.get(op) ?? 0;

function stubContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const state: Record<string, unknown> = { canvas };
  return new Proxy(state, {
    get: (target, name) => {
      if (typeof name !== "string") return undefined;
      if (name in target) return target[name];
      if (name === "getImageData") return () => ({ data: new Uint8ClampedArray(4) });
      if (name === "measureText") return () => ({ width: 10 });
      return () => {
        counts.set(name, count(name) + 1);
      };
    },
    set: (target, name, value) => {
      if (typeof name === "string") target[name] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

beforeEach(() => {
  counts.clear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return stubContext(this);
  } as unknown as HTMLCanvasElement["getContext"]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Случайный граф: `n` узлов, `m` рёбер; при одном зерне — один и тот же. */
function randomGraph(n: number, m: number, seed = 7): ProjectGraph {
  const random = rng(seed);
  const degree = new Array<number>(n).fill(0);
  const edges: ProjectGraph["edges"] = [];
  const seen = new Set<string>();
  while (edges.length < m) {
    const a = Math.floor(random() * n);
    const b = Math.floor(random() * n);
    if (a === b || seen.has(`${a}:${b}`) || seen.has(`${b}:${a}`)) continue;
    seen.add(`${a}:${b}`);
    degree[a]!++;
    degree[b]!++;
    edges.push({ kind: "link", from: `page:${a}`, to: `page:${b}` });
  }
  const nodes: GraphNode[] = Array.from({ length: n }, (_, i) => ({
    key: `page:${i}`,
    kind: i % 3 === 0 ? "task" : i % 7 === 0 ? "agent" : "page",
    id: String(i),
    label: `Узел номер ${i}`,
    subtitle: null,
    status: i % 3 === 0 ? "work" : null,
    page_kind: null,
    link_kind: null,
    with_links: false,
    degree: degree[i]!,
  }));
  return { nodes, edges };
}

const frames = (n: number) =>
  act(async () => {
    for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  });

test("настоящий force-graph: создаётся, раскладывает узлы и рисует их нашей функцией", async () => {
  const graph = randomGraph(12, 16);
  const { unmount } = render(
    <GraphCanvas graph={graph} selected="page:0" onSelect={() => {}} onOpen={() => {}} toolbar={false} display={{ arrows: true }} />,
  );
  const box = screen.getByRole("group", { name: "Граф проекта: узлов 12, связей 16" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(box.querySelector("canvas")).toBeTruthy();
  await frames(8);
  // наши фигуры: квадраты задач, подписи (маленький граф — подписаны все)
  expect(count("rect")).toBeGreaterThan(0);
  expect(count("fillText")).toBeGreaterThanOrEqual(12);
  expect(count("arc")).toBeGreaterThan(0);
  unmount();
  expect(box.querySelector("canvas")).toBeNull();
});

test("1 000 узлов и 2 000 рёбер: укладка и кадр считаются быстро", async () => {
  const graph = randomGraph(1000, 2000);
  render(<GraphCanvas graph={graph} selected={null} onSelect={() => {}} onOpen={() => {}} toolbar={false} />);
  await frames(3);
  counts.clear();
  const FRAMES = 30;
  const started = performance.now();
  await frames(FRAMES);
  const perFrame = (performance.now() - started) / FRAMES;
  // каждый кадр — шаг сил (Barnes–Hut) и перерисовка всех узлов
  expect(count("fill")).toBeGreaterThanOrEqual(1000 * (FRAMES - 2));
  console.info(`граф 1000/2000: ${perFrame.toFixed(1)} мс на кадр (шаг укладки + рисование без растеризации)`);
  // запас большой: тест ловит только возврат к квадратичной укладке или зависание
  expect(perFrame).toBeLessThan(250);
});
