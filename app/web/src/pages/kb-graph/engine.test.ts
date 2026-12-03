import { afterEach, expect, test } from "vitest";
import type { GraphNode, ProjectGraph, ProjectGraphFull } from "@sheberhana/shared";
import { fakeCtx } from "../../test/force-graph-mock.ts";
import {
  DEFAULT_DISPLAY,
  DEFAULT_FORCES,
  DIM_ALPHA,
  EDGE_DASH,
  FALLBACK_PALETTE,
  HUB_TOKEN,
  LINK_ALPHA,
  MAX_FIT_ZOOM,
  MIN_SHAPE_CONTRAST,
  TOKEN_FALLBACK,
  contrastRatio,
  hasArrow,
  isToken,
  needsOutline,
  activeKey,
  fitZoom,
  applyForces,
  drawNode,
  gravity,
  labelAlpha,
  linkAlpha,
  linkEnds,
  linkStrength,
  linkTouches,
  litKeys,
  nodeAlpha,
  nodeColor,
  nodeView,
  readPalette,
  toSimData,
  withAlpha,
  type Highlight,
  type SimLink,
  type SimNode,
} from "./engine.ts";
import { neighbours } from "./model.ts";

function node(over: Partial<GraphNode> & Pick<GraphNode, "key" | "kind" | "id" | "label">): GraphNode {
  return { subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree: 0, ...over };
}

const G: ProjectGraph = {
  nodes: [
    node({ key: "page:1", kind: "page", id: "1", label: "Что строим", degree: 3 }),
    node({ key: "task:A", kind: "task", id: "SPR-1-WEB-A", label: "Вход", status: "done", degree: 1 }),
    node({ key: "task:B", kind: "task", id: "SPR-1-WEB-B", label: "Форма", status: "work", degree: 1 }),
    node({ key: "agent:2", kind: "agent", id: "2", label: "dev-2", degree: 1 }),
    node({ key: "ghost:x", kind: "ghost", id: "Нет", label: "Нет", degree: 0 }),
  ],
  edges: [
    { kind: "link", from: "page:1", to: "task:A" },
    { kind: "link", from: "page:1", to: "task:B" },
    { kind: "subtask", from: "task:A", to: "task:B" },
    { kind: "link", from: "agent:2", to: "page:1" },
    { kind: "link", from: "agent:2", to: "page:404" },
    { kind: "link", from: "ghost:x", to: "ghost:x" },
  ],
};

const NEAR = neighbours(G.edges);
const hl = (over: Partial<Highlight> = {}): Highlight => ({
  hover: null,
  selected: null,
  focused: null,
  matches: new Set(),
  near: NEAR,
  ...over,
});

afterEach(() => {
  document.documentElement.removeAttribute("style");
});

test("данные для force-graph: радиус по связям, рёбра без конца и петли отброшены", () => {
  const d = toSimData(G);
  expect(d.nodes.map((n) => n.id)).toEqual(["page:1", "task:A", "task:B", "agent:2", "ghost:x"]);
  expect(d.nodes[0]!.r).toBeGreaterThan(d.nodes[1]!.r);
  expect(d.links).toHaveLength(4);
  expect(d.links.map(linkEnds)).toContainEqual(["agent:2", "page:1"]);
  expect(d.nodes.map((n) => n.links)).toEqual([3, 2, 2, 1, 0]);
  // маленький граф: крупные все
  expect(d.nodes.every((n) => n.big)).toBe(true);
});

test("новые данные сохраняют место и закрепление прежних узлов", () => {
  const first = toSimData(G);
  Object.assign(first.nodes[0]!, { x: 10, y: 20, fx: 10, fy: 20 });
  Object.assign(first.nodes[1]!, { x: -5, y: 7 });
  const prev = new Map(first.nodes.map((n) => [n.id, n]));
  const next = toSimData({ nodes: G.nodes.slice(0, 3), edges: G.edges.slice(0, 2) }, prev);
  expect(next.nodes[0]).toMatchObject({ x: 10, y: 20, fx: 10, fy: 20 });
  expect(next.nodes[1]).toMatchObject({ x: -5, y: 7 });
  expect(next.nodes[1]!.fx).toBeUndefined();
  expect(next.nodes[2]!.x).toBeUndefined();
});

test("наведение: узел и соседи яркие, остальные узлы и рёбра приглушены", () => {
  expect(litKeys(NEAR, null)).toBeNull();
  const lit = litKeys(NEAR, "agent:2")!;
  // «page:404» — конец ребра, которого нет среди узлов: на холсте его нет, подсветке он не мешает
  expect([...lit].sort()).toEqual(["agent:2", "page:1", "page:404"]);
  expect(nodeAlpha("agent:2", lit)).toBe(1);
  expect(nodeAlpha("page:1", lit)).toBe(1);
  expect(nodeAlpha("task:A", lit)).toBe(DIM_ALPHA);
  expect(nodeAlpha("task:A", null)).toBe(1);
  expect(DIM_ALPHA).toBeCloseTo(0.15);

  const [toA, , sub, agent] = toSimData(G).links as [SimLink, SimLink, SimLink, SimLink];
  expect(linkAlpha(agent, "agent:2")).toBe(1);
  expect(linkTouches(agent, "agent:2")).toBe(true);
  expect(linkAlpha(toA, "agent:2")).toBe(DIM_ALPHA);
  expect(linkAlpha(sub, "agent:2")).toBe(DIM_ALPHA);
  expect(linkAlpha(sub, null)).toBe(LINK_ALPHA);
  expect(linkTouches(sub, null)).toBe(false);
});

test("концы ребра читаются и после того, как библиотека подменила ключи узлами", () => {
  const d = toSimData(G);
  const l = d.links[0]!;
  l.source = d.nodes[0]!;
  l.target = d.nodes[1]!;
  expect(linkEnds(l)).toEqual(["page:1", "task:A"]);
  expect(linkTouches(l, "task:A")).toBe(true);
});

test("узел под курсором важнее выделенного", () => {
  expect(activeKey({ hover: "a", selected: "b" })).toBe("a");
  expect(activeKey({ hover: null, selected: "b" })).toBe("b");
  expect(activeKey({ hover: null, selected: null })).toBeNull();
});

test("подпись гаснет ниже порога масштаба; «всегда видимая» не гаснет", () => {
  const t = DEFAULT_DISPLAY.textFadeThreshold;
  expect(t).toBe(1.1);
  expect(labelAlpha(t, t, false)).toBe(1);
  expect(labelAlpha(2, t, false)).toBe(1);
  expect(labelAlpha(t * 0.6, t, false)).toBe(0);
  expect(labelAlpha(0.2, t, false)).toBe(0);
  const mid = labelAlpha(t * 0.8, t, false);
  expect(mid).toBeGreaterThan(0.4);
  expect(mid).toBeLessThan(0.6);
  expect(labelAlpha(0.1, t, true)).toBe(1);
  expect(labelAlpha(0.1, 0, false)).toBe(1);
});

test("вид узла: крупный и узел под курсором подписаны при любом масштабе, мелкий — нет", () => {
  const small = { id: "task:A", big: false };
  const big = { id: "page:1", big: true };
  const far = 0.3;
  expect(nodeView(small, hl(), null, far, 1.1).label).toBe(0);
  expect(nodeView(small, hl(), null, 1.5, 1.1).label).toBe(1);
  expect(nodeView(big, hl(), null, far, 1.1)).toMatchObject({ label: 1, alpha: 1, strong: false, ring: null });
  // под курсором
  const hovered = hl({ hover: "task:A" });
  const lit = litKeys(NEAR, "task:A");
  expect(nodeView(small, hovered, lit, far, 1.1)).toMatchObject({ label: 1, alpha: 1, strong: true });
  // сосед узла под курсором тоже подписан, чужой крупный — приглушён вместе с подписью
  expect(nodeView({ id: "task:B", big: false }, hovered, lit, far, 1.1).label).toBe(1);
  const other = nodeView({ id: "agent:2", big: true }, hovered, lit, far, 1.1);
  expect(other.alpha).toBe(DIM_ALPHA);
  expect(other.label).toBe(DIM_ALPHA);
});

test("кольцо: выделенный и найденный — сплошное, фокус клавиатуры — пунктир", () => {
  const n = { id: "task:A", big: false };
  expect(nodeView(n, hl({ selected: "task:A" }), litKeys(NEAR, "task:A"), 1, 1.1).ring).toBe("solid");
  expect(nodeView(n, hl({ matches: new Set(["task:A"]) }), null, 0.2, 1.1)).toMatchObject({ ring: "solid", label: 1 });
  expect(nodeView(n, hl({ focused: "task:A" }), null, 0.2, 1.1)).toMatchObject({ ring: "dashed", label: 1 });
});

test("цвета берутся из переменных темы и меняются вместе с ней", () => {
  const root = document.documentElement;
  root.style.setProperty("--color-primary", "#0969da");
  root.style.setProperty("--color-status-work", "#bf8700");
  root.style.setProperty("--color-card", "#ffffff");
  const light = readPalette(root);
  expect(light.primary).toBe("#0969da");
  expect(light.status.work).toBe("#bf8700");
  expect(nodeColor(G.nodes[0]!, light)).toBe("#0969da");
  expect(nodeColor(G.nodes[2]!, light)).toBe("#bf8700");

  root.style.setProperty("--color-primary", "#4493f8");
  root.style.setProperty("--color-status-work", "#d29922");
  root.style.setProperty("--color-card", "#151b23");
  const dark = readPalette(root);
  expect(nodeColor(G.nodes[0]!, dark)).toBe("#4493f8");
  expect(nodeColor(G.nodes[2]!, dark)).toBe("#d29922");
  expect(nodeColor(G.nodes[4]!, dark)).toBe("#151b23");
  expect(nodeColor(G.nodes[3]!, dark)).toBe(dark.warning);
  // переменной нет — запасной цвет, а не пустая строка
  expect(dark.ring).toBe(FALLBACK_PALETTE.ring);
});

test("цвет с прозрачностью", () => {
  expect(withAlpha("#0969da", 1)).toBe("#0969da");
  expect(withAlpha("#0969da", 0.15)).toBe("rgba(9, 105, 218, 0.15)");
  expect(withAlpha("#fff", 0.5)).toBe("rgba(255, 255, 255, 0.5)");
  expect(withAlpha("oklch(0.5 0.1 200)", 0.15)).toBe("color-mix(in srgb, oklch(0.5 0.1 200) 15%, transparent)");
});

function sim(key: string, over: Partial<SimNode> = {}): SimNode {
  const n = toSimData(G).nodes.find((x) => x.id === key)!;
  return Object.assign(n, { x: 0, y: 0 }, over);
}

test("форма по виду: страница — круг, задача — квадрат, агент — ромб, призрак — пустой круг с пунктиром", () => {
  const p = FALLBACK_PALETTE;
  const view = { alpha: 1, label: 0, strong: false, ring: null };
  const draw = (key: string) => {
    const { ctx, ops } = fakeCtx();
    drawNode(ctx, sim(key), view, p, 1);
    return ops;
  };
  const page = draw("page:1");
  expect(page.some((o) => o.op === "arc")).toBe(true);
  expect(page.find((o) => o.op === "fill")!.fillStyle).toBe(p.primary);
  expect(page.some((o) => o.op === "fillText")).toBe(false);

  const task = draw("task:B");
  expect(task.some((o) => o.op === "rect")).toBe(true);
  expect(task.some((o) => o.op === "arc")).toBe(false);

  const agent = draw("agent:2");
  expect(agent.filter((o) => o.op === "lineTo")).toHaveLength(3);
  expect(agent.find((o) => o.op === "fill")!.fillStyle).toBe(p.warning);

  const ghost = draw("ghost:x");
  expect(ghost.find((o) => o.op === "fill")!.fillStyle).toBe(p.card);
  expect(ghost.find((o) => o.op === "setLineDash")!.args).toEqual([[3, 3]]);
  expect(ghost.find((o) => o.op === "stroke")!.strokeStyle).toBe(p.muted);
});

test("рисование: приглушённый узел, подпись, кольцо и метка закрепления", () => {
  const p = FALLBACK_PALETTE;
  const { ctx, ops } = fakeCtx();
  drawNode(ctx, sim("page:1", { fx: 0, fy: 0 }), { alpha: DIM_ALPHA, label: 1, strong: true, ring: "solid" }, p, 2);
  const fills = ops.filter((o) => o.op === "fill");
  expect(fills[0]!.alpha).toBe(DIM_ALPHA);
  // закреплён — точка в середине
  expect(fills).toHaveLength(2);
  expect(ops.find((o) => o.op === "stroke")!.strokeStyle).toBe(p.ring);
  const text = ops.find((o) => o.op === "fillText")!;
  expect(text.args[0]).toBe("Что строим");
  expect(text.alpha).toBe(1);
  // важная подпись — с обводкой цветом фона
  expect(ops.find((o) => o.op === "strokeText")!.strokeStyle).toBe(p.card);
  expect(ops.at(-1)!.op).toBe("restore");
});

test("длинная подпись обрезается", () => {
  const { ctx, ops } = fakeCtx();
  const n = sim("page:1");
  n.node = { ...n.node, label: "я".repeat(60) };
  drawNode(ctx, n, { alpha: 1, label: 1, strong: false, ring: null }, FALLBACK_PALETTE, 1);
  const text = ops.find((o) => o.op === "fillText")!.args[0] as string;
  expect(text).toHaveLength(40);
  expect(text.endsWith("…")).toBe(true);
  expect(ops.some((o) => o.op === "strokeText")).toBe(false);
});

test("масштаб «вписать»: по рамке графа; без узлов и до укладки — ничего", () => {
  expect(fitZoom({ x: [-200, 200], y: [-50, 50] }, 800, 520, 50)).toBeCloseTo(1.75);
  expect(fitZoom({ x: [-10, 10], y: [-500, 500] }, 800, 520, 10)).toBeCloseTo(0.5);
  // один узел: рамка маленькая, масштаб большой — холст ограничит его сам
  expect(fitZoom({ x: [-6, 6], y: [-6, 6] }, 800, 520, 48)!).toBeGreaterThan(MAX_FIT_ZOOM);
  expect(fitZoom(null, 800, 520, 48)).toBeNull();
  expect(fitZoom({ x: [NaN, NaN], y: [NaN, NaN] }, 800, 520, 48)).toBeNull();
  expect(fitZoom({ x: [0, 100], y: [0, 100] }, 0, 0, 48)).toBeNull();
});

test("сила «к центру» тянет узлы к (0, 0)", () => {
  const f = gravity(0.1);
  const n = sim("page:1", { x: 100, y: -50, vx: 0, vy: 0 });
  f.initialize([n]);
  f(1);
  expect(n.vx).toBeCloseTo(-10);
  expect(n.vy).toBeCloseTo(5);
});

test("жёсткость связи слабее у узлов с многими связями и умножается на настройку", () => {
  const d = toSimData(G);
  const l = d.links[0]!;
  l.source = d.nodes[0]!; // 3 связи
  l.target = d.nodes[1]!; // 2 связи
  expect(linkStrength(l, 1)).toBeCloseTo(0.5);
  expect(linkStrength(l, 0.5)).toBeCloseTo(0.25);
  expect(linkStrength(l, 0)).toBe(0);
});

test("настройки сил уходят в d3Force: центр, отталкивание, связи", () => {
  const set: Record<string, unknown> = {};
  const force = (name: string) => {
    const f = {
      strength(v: unknown) {
        set[`${name}.strength`] = v;
        return f;
      },
      distance(v: unknown) {
        set[`${name}.distance`] = v;
        return f;
      },
    };
    return f;
  };
  const forces: Record<string, unknown> = { charge: force("charge"), link: force("link") };
  const host = {
    d3Force(name: string, fn?: unknown) {
      if (fn === undefined) return forces[name];
      forces[name] = fn;
      return host;
    },
  };
  applyForces(host, { center: 0.2, repel: 300, linkForce: 0.5, linkDistance: 90 });
  expect(set["charge.strength"]).toBe(-300);
  expect(set["link.distance"]).toBe(90);
  expect(typeof set["link.strength"]).toBe("function");
  expect(typeof forces.center).toBe("function");
  expect(DEFAULT_FORCES).toEqual({ center: 0.06, repel: 180, linkForce: 1, linkDistance: 60 });
});

// --- хабы, группы, контраст (SPR-42-WEB-GRAPH_PANEL)

const HUBS: ProjectGraphFull = {
  nodes: [
    { ...node({ key: "task:A", kind: "task", id: "A", label: "Вход", status: "work", degree: 1 }), cost: 9 },
    { ...node({ key: "task:B", kind: "task", id: "B", label: "Форма", status: "old", degree: 1 }), cost: 1 },
    { ...node({ key: "page:1", kind: "page", id: "1", label: "Что строим" }), kind: "milestone", key: "milestone:1", degree: 2 },
    { ...node({ key: "page:2", kind: "page", id: "app/web", label: "app/web" }), kind: "file", key: "file:app/web", degree: 1 },
  ],
  edges: [
    { kind: "milestone", from: "milestone:1", to: "task:A" },
    { kind: "milestone", from: "milestone:1", to: "task:B" },
    { kind: "depends", from: "task:B", to: "task:A" },
    { kind: "touches", from: "task:A", to: "file:app/web" },
  ],
};

test("хаб: шестиугольник своего цвета, крупнее обычного узла, подписан всегда", () => {
  const data = toSimData(HUBS);
  const hub = data.nodes.find((n) => n.id === "milestone:1")!;
  const task = data.nodes.find((n) => n.id === "task:A")!;
  expect(hub.r).toBeGreaterThan(task.r);
  expect(hub.big).toBe(true);
  const { ctx, ops } = fakeCtx();
  drawNode(ctx, Object.assign(hub, { x: 0, y: 0 }), { alpha: 1, label: 0, strong: false, ring: null }, FALLBACK_PALETTE, 1);
  expect(ops.filter((o) => o.op === "lineTo")).toHaveLength(5);
  expect(ops.some((o) => o.op === "arc" || o.op === "rect")).toBe(false);
  expect(ops.find((o) => o.op === "fill")!.fillStyle).toBe(TOKEN_FALLBACK[HUB_TOKEN.milestone!]);
  // каталог — цветом текста
  expect(nodeColor(HUBS.nodes[3]!, FALLBACK_PALETTE)).toBe(FALLBACK_PALETTE.foreground);
  expect(data.links.map((l) => l.kind)).toEqual(["milestone", "milestone", "depends", "touches"]);
});

test("цвет группы важнее вида; неизвестный цвет и призрак группой не красятся", () => {
  const p = FALLBACK_PALETTE;
  expect(nodeColor(HUBS.nodes[0]!, p)).toBe(TOKEN_FALLBACK["status-work"]);
  expect(nodeColor(HUBS.nodes[0]!, p, "signal")).toBe(TOKEN_FALLBACK.signal);
  expect(nodeColor(HUBS.nodes[2]!, p, "destructive")).toBe(TOKEN_FALLBACK.destructive);
  expect(nodeColor(HUBS.nodes[0]!, p, "розовый")).toBe(TOKEN_FALLBACK["status-work"]);
  expect(nodeColor(HUBS.nodes[0]!, p, null)).toBe(TOKEN_FALLBACK["status-work"]);
  // имена из прототипа объекта — не цвета темы
  for (const name of ["constructor", "toString", "__proto__"]) {
    expect(isToken(name)).toBe(false);
    expect(nodeColor(HUBS.nodes[0]!, p, name)).toBe(TOKEN_FALLBACK["status-work"]);
  }
  expect(isToken("signal")).toBe(true);
  expect(nodeColor(G.nodes[4]!, p, "signal")).toBe(p.card);
  const { ctx, ops } = fakeCtx();
  drawNode(ctx, sim("page:1"), { alpha: 1, label: 0, strong: false, ring: null }, p, 1, "success");
  expect(ops.find((o) => o.op === "fill")!.fillStyle).toBe(TOKEN_FALLBACK.success);
});

test("размер по расходу: дорогая задача крупнее дешёвой", () => {
  const byLinks = toSimData(HUBS);
  const byCost = toSimData(HUBS, undefined, "cost");
  const r =(d: typeof byLinks, key: string) => d.nodes.find((n) => n.id === key)!.r;
  // по связям расход не влияет: связей поровну — размер одинаковый
  expect(r(byLinks, "task:A")).toBe(r(byLinks, "task:B"));
  expect(r(byCost, "task:A")).toBeGreaterThan(r(byCost, "task:B"));
  expect(r(byCost, "task:A")).toBe(22);
  expect(r(byCost, "task:B")).toBeLessThan(12);
  // хаб от расхода не зависит
  expect(r(byCost, "milestone:1")).toBe(r(byLinks, "milestone:1"));
  expect(DEFAULT_DISPLAY.sizeBy).toBe("links");
});

test("контраст: бледная на фоне заливка получает обводку — на светлом и на тёмном", () => {
  expect(contrastRatio("#000", "#ffffff")).toBeCloseTo(21, 5);
  expect(contrastRatio("#ffffff", "#fff")).toBe(1);
  expect(contrastRatio("oklch(0.5 0.1 200)", "#fff")).toBeNull();
  expect(MIN_SHAPE_CONTRAST).toBe(3);
  const LIGHT = "#ffffff";
  const DARK = "#171a20";
  // яркие цвета темы читаются сами
  expect(needsOutline(TOKEN_FALLBACK.primary!, LIGHT)).toBe(false);
  expect(needsOutline("#8f9dff", DARK)).toBe(false);
  // бледные — нет: «архив» на светлом и на тёмном, жёлтый на светлом
  expect(needsOutline(TOKEN_FALLBACK["status-old"]!, LIGHT)).toBe(true);
  expect(needsOutline("#454b56", DARK)).toBe(true);
  expect(needsOutline(TOKEN_FALLBACK.signal!, LIGHT)).toBe(true);
  expect(needsOutline("#f5b83d", DARK)).toBe(false);
  // цвет в другой записи не проверить — обводки нет
  expect(needsOutline("oklch(0.9 0.1 200)", LIGHT)).toBe(false);

  const view = { alpha: 1, label: 0, strong: false, ring: null };
  const strokes = (tint: string) => {
    const { ctx, ops } = fakeCtx();
    drawNode(ctx, sim("page:1"), view, FALLBACK_PALETTE, 1, tint);
    return ops.filter((o) => o.op === "stroke");
  };
  expect(strokes("primary")).toHaveLength(0);
  expect(strokes("status-old")).toHaveLength(1);
  expect(strokes("status-old")[0]!.strokeStyle).toBe(FALLBACK_PALETTE.muted);
});

test("стрелки: зависимость задач — всегда, остальные рёбра — по настройке; штрих у каждого вида", () => {
  expect(hasArrow({ kind: "depends" }, false)).toBe(true);
  expect(hasArrow({ kind: "milestone" }, false)).toBe(false);
  expect(hasArrow({ kind: "link" }, true)).toBe(true);
  expect(hasArrow(undefined, false)).toBe(false);
  expect(EDGE_DASH).toEqual({
    link: null,
    parent: [6, 4],
    subtask: [2, 3],
    depends: null,
    plan: null,
    idea: null,
    milestone: null,
    touches: [2, 3],
    in_sprint: [1, 4],
    in_area: [1, 4],
  });
});
