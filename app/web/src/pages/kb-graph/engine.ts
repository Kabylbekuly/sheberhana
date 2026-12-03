import { TaskStatusSchema } from "@sheberhana/shared";
import type {
  GraphFullEdge as GraphEdge,
  GraphFullNode as GraphNode,
  GraphHubKind,
  ProjectGraphFull as ProjectGraph,
} from "@sheberhana/shared";
import { isBig, isHub, sizedRadius, type SizeBy } from "./model.ts";

// Чистая часть холста графа (SPR-42-WEB-GRAPH_ENGINE): настройки, данные для force-graph,
// подсветка соседей, затухание подписей, цвета темы, рисование узла. Без React и без самой библиотеки —
// поэтому проверяется тестами без Canvas.

/** Силы укладки. Ползунки для них — в панели настроек графа. */
export interface ForceSettings {
  /** Притяжение к центру (0 — нет). */
  center: number;
  /** Отталкивание узлов друг от друга. */
  repel: number;
  /** Жёсткость связей: 0 — связи не тянут, 1 — как в d3 по умолчанию. */
  linkForce: number;
  /** Длина связи в покое. */
  linkDistance: number;
}

export const DEFAULT_FORCES: ForceSettings = { center: 0.06, repel: 180, linkForce: 1, linkDistance: 60 };

/** Настройки отображения. */
export interface DisplaySettings {
  /** Стрелки на рёбрах (от `from` к `to`). */
  arrows: boolean;
  /** Толщина линий, множитель. */
  linkWidth: number;
  /** Масштаб, ниже которого подписи обычных узлов гаснут. */
  textFadeThreshold: number;
  /** Размер узла: по числу связей или по расходу задачи (`cost`). */
  sizeBy: SizeBy;
}

export const DEFAULT_DISPLAY: DisplaySettings = { arrows: false, linkWidth: 1, textFadeThreshold: 1.1, sizeBy: "links" };

/** Прозрачность приглушённых узлов и рёбер. */
export const DIM_ALPHA = 0.15;
/** Прозрачность рёбер, когда ничего не подсвечено. */
export const LINK_ALPHA = 0.55;
/** Длина стрелки (в координатах графа). */
export const ARROW_LENGTH = 7;
/** Два клика по узлу быстрее этого — двойной клик. */
export const DOUBLE_CLICK_MS = 350;

/** Узел в модели force-graph: библиотека сама дописывает x, y, vx, vy; fx/fy — закрепление. */
export interface SimNode {
  id: string;
  node: GraphNode;
  /** Радиус по числу связей. */
  r: number;
  /** Крупный: подпись видна всегда. */
  big: boolean;
  /** Сколько рёбер у узла в показанном графе (для жёсткости связей). */
  links: number;
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number;
  fy?: number;
}

/** Ребро в модели force-graph: после запуска библиотека подменяет ключи концов самими узлами. */
export interface SimLink {
  source: string | SimNode;
  target: string | SimNode;
  kind: GraphEdge["kind"];
}

export interface SimData {
  nodes: SimNode[];
  links: SimLink[];
}

/**
 * Данные для force-graph. Узлы, которые уже были на холсте, сохраняют место и закрепление;
 * рёбра без одного из концов и петли отбрасываются.
 */
export function toSimData(graph: ProjectGraph, prev?: ReadonlyMap<string, SimNode>, sizeBy: SizeBy = "links"): SimData {
  const total = graph.nodes.length;
  const maxCost = graph.nodes.reduce((m, n) => Math.max(m, n.cost ?? 0), 0);
  const byKey = new Map<string, SimNode>();
  const nodes = graph.nodes.map((node) => {
    const sim: SimNode = { id: node.key, node, r: sizedRadius(node, sizeBy, maxCost), big: isBig(node, total), links: 0 };
    const was = prev?.get(node.key);
    if (was && was.x !== undefined && was.y !== undefined) {
      sim.x = was.x;
      sim.y = was.y;
      if (was.fx !== undefined && was.fy !== undefined) {
        sim.fx = was.fx;
        sim.fy = was.fy;
      }
    }
    byKey.set(sim.id, sim);
    return sim;
  });
  const links: SimLink[] = [];
  for (const e of graph.edges) {
    const a = byKey.get(e.from);
    const b = byKey.get(e.to);
    if (!a || !b || a === b) continue;
    a.links++;
    b.links++;
    links.push({ source: e.from, target: e.to, kind: e.kind });
  }
  return { nodes, links };
}

const endKey = (end: string | SimNode): string => (typeof end === "string" ? end : end.id);

/** Ключи концов ребра (до и после того, как библиотека подменила их узлами). */
export function linkEnds(l: SimLink): [string, string] {
  return [endKey(l.source), endKey(l.target)];
}

// --- подсветка

/** Узел и его соседи; `null` — ничего не подсвечено. */
export function litKeys(near: ReadonlyMap<string, ReadonlySet<string>>, active: string | null): Set<string> | null {
  if (active === null) return null;
  return new Set([active, ...(near.get(active) ?? [])]);
}

/** Прозрачность узла: приглушён, если подсвечен другой узел и этот ему не сосед. */
export function nodeAlpha(key: string, lit: ReadonlySet<string> | null): number {
  return lit === null || lit.has(key) ? 1 : DIM_ALPHA;
}

/** Ребро выходит из подсвеченного узла или входит в него. */
export function linkTouches(l: SimLink, active: string | null): boolean {
  if (active === null) return false;
  const [a, b] = linkEnds(l);
  return a === active || b === active;
}

/** Прозрачность ребра: яркое у подсвеченного узла, приглушённое у остальных. */
export function linkAlpha(l: SimLink, active: string | null): number {
  if (active === null) return LINK_ALPHA;
  return linkTouches(l, active) ? 1 : DIM_ALPHA;
}

/**
 * Прозрачность подписи по масштабу: при `threshold` и крупнее — видна целиком, к 0.6 порога гаснет до нуля.
 * `always` — подпись, которая не гаснет (крупный узел, узел под курсором, выделенный).
 */
export function labelAlpha(scale: number, threshold: number, always: boolean): number {
  if (always) return 1;
  if (threshold <= 0) return 1;
  const from = threshold * 0.6;
  return Math.min(1, Math.max(0, (scale - from) / (threshold - from)));
}

/** Что сейчас выделено на холсте. */
export interface Highlight {
  /** Узел под курсором. */
  hover: string | null;
  selected: string | null;
  /** Узел с фокусом клавиатуры. */
  focused: string | null;
  matches: ReadonlySet<string>;
  near: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Чьи соседи подсвечены: узел под курсором важнее выделенного. */
export function activeKey(h: Pick<Highlight, "hover" | "selected">): string | null {
  return h.hover ?? h.selected;
}

export interface NodeView {
  /** Прозрачность фигуры. */
  alpha: number;
  /** Прозрачность подписи (0 — не рисовать). */
  label: number;
  /** Подпись с обводкой и поверх: узел под курсором, выделенный, найденный, с фокусом, сосед. */
  strong: boolean;
  /** Кольцо вокруг узла: сплошное — выделен или найден, пунктир — фокус клавиатуры. */
  ring: "solid" | "dashed" | null;
}

/** Как рисовать узел при данном выделении и масштабе. */
export function nodeView(
  n: Pick<SimNode, "id" | "big">,
  h: Highlight,
  lit: ReadonlySet<string> | null,
  scale: number,
  threshold: number,
): NodeView {
  const alpha = nodeAlpha(n.id, lit);
  const marked = n.id === h.selected || h.matches.has(n.id);
  const focused = n.id === h.focused;
  const strong = marked || focused || n.id === h.hover || (lit !== null && lit.has(n.id));
  const label = labelAlpha(scale, threshold, strong || n.big) * (strong ? 1 : alpha);
  return { alpha, label, strong, ring: marked ? "solid" : focused ? "dashed" : null };
}

// --- цвета темы

export interface Palette {
  primary: string;
  warning: string;
  card: string;
  foreground: string;
  muted: string;
  ring: string;
  /** Цвет задачи по статусу. */
  status: Record<string, string>;
  /** Цвета темы по имени переменной (`--color-<имя>`): ими красятся группы и узлы-хабы. */
  tokens: Record<string, string>;
  font: string;
}

/**
 * Цвета темы, которыми можно красить узлы (имя переменной без `--color-`), и их значения в светлой теме —
 * запас на случай, когда переменных нет (тесты без стилей).
 */
export const TOKEN_FALLBACK: Record<string, string> = {
  primary: "#3d4fd6",
  info: "#2f6fd0",
  success: "#1d7f4e",
  warning: "#b5530c",
  destructive: "#c8312b",
  signal: "#f2ac1b",
  "status-draft": "#8a919e",
  "status-new": "#5c7393",
  "status-work": "#2f7fe0",
  "status-review": "#8b5cf6",
  "status-hold": "#d63a33",
  "status-done": "#1f9461",
  "status-old": "#b7bdc7",
};

/**
 * Есть ли такой цвет темы. Имя приходит из ввода и из `localStorage`, поэтому смотрим только собственные
 * свойства: `constructor` или `toString` — не цвета, хотя в прототипе объекта они есть.
 */
export function isToken(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(TOKEN_FALLBACK, name);
}

/** Запасные цвета — если переменных темы нет (тесты без стилей). */
export const FALLBACK_PALETTE: Palette = {
  primary: "#0969da",
  warning: "#9a6700",
  card: "#ffffff",
  foreground: "#1f2328",
  muted: "#59636e",
  ring: "#0969da",
  status: {},
  tokens: TOKEN_FALLBACK,
  font: "sans-serif",
};

/** Цвета из CSS-переменных темы. Вызывается заново при смене светлой и тёмной темы. */
export function readPalette(el: Element): Palette {
  const css = getComputedStyle(el);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const f = FALLBACK_PALETTE;
  const tokens: Record<string, string> = {};
  for (const [name, fallback] of Object.entries(TOKEN_FALLBACK)) tokens[name] = v(`--color-${name}`, fallback);
  const status: Record<string, string> = {};
  for (const s of TaskStatusSchema.options) status[s] = tokens[`status-${s}`] ?? f.muted;
  return {
    tokens,
    primary: v("--color-primary", f.primary),
    warning: v("--color-warning", f.warning),
    card: v("--color-card", f.card),
    foreground: v("--color-foreground", f.foreground),
    muted: v("--color-muted-foreground", f.muted),
    ring: v("--color-ring", f.ring),
    status,
    font: css.fontFamily || f.font,
  };
}

/** Цвет узла-хаба по виду: имя цвета темы; каталог — цветом текста. */
export const HUB_TOKEN: Record<GraphHubKind, string | null> = {
  idea: "signal",
  plan: "info",
  milestone: "success",
  file: null,
  sprint: "status-review",
  area: "status-new",
};

/**
 * Цвет заливки узла. `tint` — цвет группы (имя цвета темы), он важнее вида; без него — по виду:
 * задача — по статусу, хаб — свой цвет вида. Пустая ссылка всегда остаётся пустой.
 */
export function nodeColor(n: GraphNode, p: Palette, tint?: string | null): string {
  if (n.kind === "ghost") return p.card;
  const group = tint && isToken(tint) ? p.tokens[tint] : undefined;
  if (group) return group;
  switch (n.kind) {
    case "task":
      return p.status[n.status ?? "new"] ?? p.tokens[`status-${n.status ?? "new"}`] ?? p.muted;
    case "agent":
      return p.warning;
    case "page":
      return p.primary;
    default: {
      const token = HUB_TOKEN[n.kind];
      return (token ? p.tokens[token] : undefined) ?? p.foreground;
    }
  }
}

// --- контраст

function hexRgb(color: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!hex) return null;
  const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join("") : hex[1]!;
  const n = parseInt(h, 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Контраст двух цветов `#rgb`/`#rrggbb` по WCAG (1…21); `null` — цвет записан иначе. */
export function contrastRatio(a: string, b: string): number | null {
  const x = hexRgb(a);
  const y = hexRgb(b);
  if (!x || !y) return null;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Наименьший контраст фигуры с фоном, при котором она читается без обводки (WCAG 1.4.11). */
export const MIN_SHAPE_CONTRAST = 3;

const outlineCache = new Map<string, boolean>();

/** Заливка сливается с фоном холста — узлу нужна обводка. */
export function needsOutline(fill: string, background: string): boolean {
  const k = `${fill}|${background}`;
  let v = outlineCache.get(k);
  if (v === undefined) {
    const c = contrastRatio(fill, background);
    v = c !== null && c < MIN_SHAPE_CONTRAST;
    outlineCache.set(k, v);
  }
  return v;
}

/** Цвет с прозрачностью: `#rgb`/`#rrggbb` → `rgba()`, прочее — через `color-mix`. */
export function withAlpha(color: string, alpha: number): string {
  if (alpha >= 1) return color;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join("") : hex[1]!;
    const n = parseInt(h, 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  return `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
}

/**
 * Штрих ребра по виду: ссылка и связи из базы (зависимость, план, идея, веха) — сплошные,
 * дерево страниц — длинный штрих, подзадача и «задача → каталог» — точки, спринт и область — редкие точки.
 */
export const EDGE_DASH: Record<GraphEdge["kind"], number[] | null> = {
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
};

/** Стрелка на ребре: зависимость задач направлена всегда, остальные — по настройке «Стрелки». */
export function hasArrow(l: Pick<SimLink, "kind"> | undefined, arrows: boolean): boolean {
  return arrows || l?.kind === "depends";
}

// --- рисование

/** Контур узла по виду: страница и призрак — круг, задача — квадрат, агент — ромб, хаб — шестиугольник. */
export function shapePath(ctx: CanvasRenderingContext2D, kind: GraphNode["kind"], x: number, y: number, r: number): void {
  ctx.beginPath();
  if (isHub(kind)) {
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i - Math.PI / 2;
      const px = x + r * Math.cos(a);
      const py = y + r * Math.sin(a);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else if (kind === "task") {
    const s = r * 1.7;
    ctx.rect(x - s / 2, y - s / 2, s, s);
  } else if (kind === "agent") {
    const d = r * 1.25;
    ctx.moveTo(x, y - d);
    ctx.lineTo(x + d, y);
    ctx.lineTo(x, y + d);
    ctx.lineTo(x - d, y);
    ctx.closePath();
  } else {
    ctx.arc(x, y, r, 0, Math.PI * 2);
  }
}

const MAX_LABEL = 40;
export const shortLabel = (s: string): string => (s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1)}…` : s);

/**
 * Нарисовать узел: кольцо, фигура, метка закрепления, подпись. Размеры обводок и шрифта — в пикселях экрана.
 * `tint` — цвет группы (имя цвета темы). Заливка, которая сливается с фоном, получает тонкую обводку.
 */
export function drawNode(
  ctx: CanvasRenderingContext2D,
  n: SimNode,
  view: NodeView,
  p: Palette,
  scale: number,
  tint?: string | null,
): void {
  const x = n.x ?? 0;
  const y = n.y ?? 0;
  const px = 1 / Math.max(scale, 0.01);
  ctx.save();
  ctx.globalAlpha = view.alpha;
  if (view.ring) {
    ctx.beginPath();
    ctx.arc(x, y, n.r + 5, 0, Math.PI * 2);
    ctx.setLineDash(view.ring === "dashed" ? [4 * px, 2 * px] : []);
    ctx.lineWidth = 2.5 * px;
    ctx.strokeStyle = p.ring;
    ctx.stroke();
  }
  shapePath(ctx, n.node.kind, x, y, n.r);
  const fill = nodeColor(n.node, p, tint);
  ctx.fillStyle = fill;
  ctx.fill();
  if (n.node.kind === "ghost") {
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = p.muted;
    ctx.stroke();
  } else if (needsOutline(fill, p.card)) {
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5 * px;
    ctx.strokeStyle = p.muted;
    ctx.stroke();
  }
  if (n.fx !== undefined) {
    ctx.beginPath();
    ctx.arc(x, y, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = n.node.kind === "ghost" ? p.foreground : p.card;
    ctx.fill();
  }
  if (view.label > 0.01) {
    const fs = 12 * px;
    ctx.globalAlpha = view.label;
    ctx.setLineDash([]);
    ctx.font = `${view.strong ? 600 : 400} ${fs}px ${p.font}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const text = shortLabel(n.node.label);
    const ty = y + n.r + 4 * px;
    if (view.strong) {
      ctx.lineJoin = "round";
      ctx.lineWidth = 3 * px;
      ctx.strokeStyle = p.card;
      ctx.strokeText(text, x, ty);
    }
    ctx.fillStyle = p.foreground;
    ctx.fillText(text, x, ty);
  }
  ctx.restore();
}

// --- вписать в окно

/** Крупнее этого «Вписать» не приближает: два узла не растягиваются на всё окно. */
export const MAX_FIT_ZOOM = 2;

export interface Bbox {
  x: [number, number];
  y: [number, number];
}

/**
 * Масштаб, при котором рамка графа с полями `pad` помещается в окно `w`×`h`.
 * `null` — вписывать нечего или рано: узлов нет либо укладка ещё не дала им места.
 */
export function fitZoom(bbox: Bbox | null | undefined, w: number, h: number, pad: number): number | null {
  if (!bbox) return null;
  const bw = bbox.x[1] - bbox.x[0];
  const bh = bbox.y[1] - bbox.y[0];
  if (!Number.isFinite(bw) || !Number.isFinite(bh) || w <= 0 || h <= 0) return null;
  const k = Math.min((w - pad * 2) / Math.max(bw, 1), (h - pad * 2) / Math.max(bh, 1));
  return k > 0 ? k : null;
}

// --- силы

/** Сила «к центру»: тянет каждый узел к точке (0, 0), закреплённые не трогает. */
export function gravity(strength: number) {
  let nodes: SimNode[] = [];
  const force = (alpha: number) => {
    for (const n of nodes) {
      n.vx = (n.vx ?? 0) - (n.x ?? 0) * strength * alpha;
      n.vy = (n.vy ?? 0) - (n.y ?? 0) * strength * alpha;
    }
  };
  return Object.assign(force, {
    initialize(ns: SimNode[]) {
      nodes = ns;
    },
  });
}

/** Сила d3 с настройками-методами (`strength`, `distance`). */
type Force = any;

/** То, что нужно от force-graph, чтобы настроить силы. */
export interface ForceHost {
  d3Force(name: string): Force | undefined;
  d3Force(name: string, fn: Force | null): unknown;
}

/** Жёсткость связи: как в d3 (слабее у узлов с многими связями), умноженная на настройку. */
export function linkStrength(l: SimLink, linkForce: number): number {
  const count = (end: string | SimNode) => (typeof end === "string" ? 1 : Math.max(1, end.links));
  return linkForce / Math.min(count(l.source), count(l.target));
}

/** Применить настройки сил к force-graph через `d3Force`. */
export function applyForces(fg: ForceHost, f: ForceSettings): void {
  fg.d3Force("center", gravity(f.center));
  fg.d3Force("charge")?.strength(-f.repel);
  fg.d3Force("link")
    ?.distance(f.linkDistance)
    .strength((l: SimLink) => linkStrength(l, f.linkForce));
}
