import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, Ref } from "react";
import ForceGraph from "force-graph";
import { MaximizeIcon, MinusIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import type { GraphFullNode as GraphNode, ProjectGraphFull as ProjectGraph } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { IconButton, InlineError } from "@/components/app";
import { t } from "@/i18n";
import {
  ARROW_LENGTH,
  DEFAULT_DISPLAY,
  DEFAULT_FORCES,
  DOUBLE_CLICK_MS,
  EDGE_DASH,
  FALLBACK_PALETTE,
  MAX_FIT_ZOOM,
  activeKey,
  applyForces,
  drawNode,
  fitZoom,
  hasArrow,
  linkAlpha,
  linkTouches,
  litKeys,
  nodeView,
  readPalette,
  shapePath,
  toSimData,
  withAlpha,
  type DisplaySettings,
  type ForceSettings,
  type Highlight,
  type Palette,
  type SimLink,
  type SimNode,
} from "./engine.ts";
import { isHub, neighbours, nodeAriaLabel, type SizeBy } from "./model.ts";

/** Что страница может попросить у холста. */
export interface GraphCanvasHandle {
  /** Показать узел в центре и передать ему фокус клавиатуры (поиск). */
  focusNode: (key: string) => void;
  /** Вписать граф в окно. */
  fit: () => void;
  /** Снять закрепления и уложить заново. */
  reset: () => void;
}

export interface GraphCanvasProps {
  /** Граф с любыми видами узлов и рёбер: обычный граф проекта или граф с хабами. */
  graph: ProjectGraph;
  /** Как назвать окно графа экранному чтецу; по умолчанию «Граф проекта». */
  label?: string;
  /** Ключи узлов, совпавших с поиском. */
  matches?: ReadonlySet<string>;
  /** Цвет группы по ключу узла (имя цвета темы); узлы без записи красятся по виду. */
  tints?: ReadonlyMap<string, string>;
  selected: string | null;
  onSelect: (key: string | null) => void;
  /** Двойной клик или Enter. */
  onOpen: (node: GraphNode) => void;
  /** Курсор встал на узел или ушёл с него. */
  onHover?: (node: GraphNode | null) => void;
  /** Настройки отображения; пропущенные — по умолчанию. */
  display?: Partial<DisplaySettings>;
  /** Настройки сил; пропущенные — по умолчанию. */
  forces?: Partial<ForceSettings>;
  /** Панель кнопок «Вписать», «Сбросить», масштаб. */
  toolbar?: boolean;
  /** Обозначения под холстом. */
  legend?: boolean;
  /** Классы окна холста (высота и т. п.). */
  className?: string;
  ref?: Ref<GraphCanvasHandle>;
}

type Graph = ForceGraph<SimNode, SimLink>;

const NO_MATCHES: ReadonlySet<string> = new Set();
const NO_TINTS: ReadonlyMap<string, string> = new Map();
/** Поля при «Вписать», пикселей. */
const FIT_PADDING = 48;
const FIT_MS = 400;
/** Шаг укладки, на котором граф первый раз вписывается в окно (дальше — когда остынет). */
const EARLY_FIT_TICK = 40;
/** Скрытых кнопок узлов для клавиатуры не больше — самые связанные; остальные доступны в «Списке». */
const MAX_KEYBOARD_NODES = 200;

function reducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** Всё, что читают обработчики force-graph: живёт в ref, чтобы не пересоздавать граф при каждом рендере. */
interface Live {
  highlight: Highlight;
  lit: ReadonlySet<string> | null;
  palette: Palette;
  display: DisplaySettings;
  tints: ReadonlyMap<string, string>;
  onSelect: (key: string | null) => void;
  onOpen: (node: GraphNode) => void;
  onHover: ((node: GraphNode | null) => void) | undefined;
}

/**
 * Граф на Canvas через `force-graph`: силы d3-force, zoom и pan — от библиотеки.
 * Наведение подсвечивает узел и соседей, подписи гаснут при отдалении, перетаскивание закрепляет узел.
 * Canvas не виден экранному чтецу — рядом скрытый перечень кнопок самых связанных узлов.
 */
export function GraphCanvas({
  graph,
  label = t("Граф проекта"),
  matches = NO_MATCHES,
  tints = NO_TINTS,
  selected,
  onSelect,
  onOpen,
  onHover,
  display: displayProp,
  forces: forcesProp,
  toolbar = true,
  legend = true,
  className,
  ref,
}: GraphCanvasProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const fgRef = useRef<Graph | null>(null);
  const nodesRef = useRef<Map<string, SimNode>>(new Map());
  const autoFit = useRef(true);
  const ticks = useRef(0);
  const lastClick = useRef<{ key: string; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [palette, setPalette] = useState<Palette | null>(null);

  const display = useMemo<DisplaySettings>(
    () => ({ ...DEFAULT_DISPLAY, ...displayProp }),
    [displayProp?.arrows, displayProp?.linkWidth, displayProp?.textFadeThreshold, displayProp?.sizeBy],
  );
  const forces = useMemo<ForceSettings>(
    () => ({ ...DEFAULT_FORCES, ...forcesProp }),
    [forcesProp?.center, forcesProp?.repel, forcesProp?.linkForce, forcesProp?.linkDistance],
  );
  const near = useMemo(() => neighbours(graph.edges), [graph.edges]);
  const highlight = useMemo<Highlight>(
    () => ({ hover, selected, focused, matches, near }),
    [hover, selected, focused, matches, near],
  );
  const lit = useMemo(() => litKeys(near, activeKey(highlight)), [near, highlight]);

  // палитра до первого чтения темы — запасная; настоящая читается при создании графа и при смене темы
  const next: Live = { highlight, lit, palette: palette ?? FALLBACK_PALETTE, display, tints, onSelect, onOpen, onHover };
  const live = useRef<Live>(next);
  live.current = { ...next, palette: palette ?? live.current.palette };

  /** Перерисовать кадр: force-graph рисует заново, когда меняется свойство отрисовки. */
  const redraw = useCallback(() => {
    fgRef.current?.nodeCanvasObject((n, ctx, scale) => {
      const s = live.current;
      drawNode(ctx, n, nodeView(n, s.highlight, s.lit, scale, s.display.textFadeThreshold), s.palette, scale, s.tints.get(n.id));
    });
  }, []);

  /** Вписать граф в окно; маленький граф не приближается сильнее `MAX_FIT_ZOOM`. */
  const fit = useCallback((ms = FIT_MS) => {
    const fg = fgRef.current;
    if (!fg) return;
    const bbox = fg.getGraphBbox();
    const k = fitZoom(bbox, fg.width(), fg.height(), FIT_PADDING);
    if (k === null) return;
    const duration = reducedMotion() ? 0 : ms;
    if (k <= MAX_FIT_ZOOM) {
      fg.zoomToFit(duration, FIT_PADDING);
    } else {
      fg.centerAt((bbox.x[0] + bbox.x[1]) / 2, (bbox.y[0] + bbox.y[1]) / 2, duration);
      fg.zoom(MAX_FIT_ZOOM, duration);
    }
  }, []);

  // создать граф один раз, уничтожить при размонтировании
  useEffect(() => {
    const host = hostRef.current;
    const box = boxRef.current;
    if (!host || !box) return;
    let fg: Graph;
    try {
      fg = new ForceGraph<SimNode, SimLink>(host);
    } catch {
      // нет Canvas (старый браузер, отключённое ускорение) — остаётся вид «Список»
      setFailed(true);
      return;
    }
    fgRef.current = fg;
    live.current = { ...live.current, palette: readPalette(box) };
    const active = () => activeKey(live.current.highlight);

    fg.nodeId("id")
      .nodeRelSize(1)
      .nodeVal((n) => n.r * n.r)
      .nodeLabel(() => "")
      .nodeCanvasObjectMode(() => "replace")
      .nodePointerAreaPaint((n, color, ctx) => {
        shapePath(ctx, n.node.kind, n.x ?? 0, n.y ?? 0, n.r + 2);
        ctx.fillStyle = color;
        ctx.fill();
      })
      .linkColor((l) => {
        const p = live.current.palette;
        return withAlpha(linkTouches(l, active()) ? p.ring : p.muted, linkAlpha(l, active()));
      })
      .linkWidth((l) => live.current.display.linkWidth * (linkTouches(l, active()) ? 2 : 1))
      .linkLineDash((l) => EDGE_DASH[l.kind])
      .linkDirectionalArrowLength((l) => (hasArrow(l, live.current.display.arrows) ? ARROW_LENGTH : 0))
      .linkDirectionalArrowRelPos(1)
      .linkHoverPrecision(0)
      .showPointerCursor((o) => o !== undefined && "node" in o)
      .minZoom(0.05)
      .maxZoom(8)
      .onNodeHover((n) => {
        setHover(n ? n.id : null);
        live.current.onHover?.(n ? n.node : null);
      })
      .onNodeClick((n) => {
        const now = Date.now();
        const last = lastClick.current;
        if (last && last.key === n.id && now - last.at <= DOUBLE_CLICK_MS) {
          lastClick.current = null;
          live.current.onOpen(n.node);
          return;
        }
        lastClick.current = { key: n.id, at: now };
        live.current.onSelect(n.id);
      })
      .onBackgroundClick(() => live.current.onSelect(null))
      .onLinkClick(() => live.current.onSelect(null))
      .onNodeDrag(() => {
        autoFit.current = false;
      })
      .onNodeDragEnd((n) => {
        // библиотека отпускает узел после перетаскивания — закрепляем там, где его оставили
        n.fx = n.x;
        n.fy = n.y;
      })
      .onEngineTick(() => {
        if (++ticks.current === EARLY_FIT_TICK && autoFit.current) fit(0);
      })
      .onEngineStop(() => {
        if (autoFit.current) fit();
      });
    if (reducedMotion()) fg.warmupTicks(150).cooldownTicks(0);
    redraw();

    // пользователь сам двигает или масштабирует — больше не вписываем автоматически
    const manual = () => {
      autoFit.current = false;
    };
    host.addEventListener("wheel", manual, { passive: true });
    host.addEventListener("pointerdown", manual, { passive: true });

    const measure = () => {
      const r = box.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) fg.width(r.width).height(r.height);
    };
    measure();
    const ro = new ResizeObserver(() => {
      measure();
      if (autoFit.current) fit(0);
    });
    ro.observe(box);

    // смена светлой и тёмной темы — цвета из CSS-переменных читаются заново
    const theme = new MutationObserver(() => setPalette(readPalette(box)));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });

    return () => {
      theme.disconnect();
      ro.disconnect();
      host.removeEventListener("wheel", manual);
      host.removeEventListener("pointerdown", manual);
      fg._destructor();
      fgRef.current = null;
      host.replaceChildren();
    };
  }, [fit, redraw]);

  // силы
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    applyForces(fg, forces);
    fg.d3ReheatSimulation();
  }, [forces]);

  // данные: уже стоявшие узлы остаются на своих местах
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    const data = toSimData(graph, nodesRef.current, display.sizeBy);
    nodesRef.current = new Map(data.nodes.map((n) => [n.id, n]));
    ticks.current = 0;
    fg.graphData(data);
  }, [graph, display.sizeBy]);

  // выделение, поиск, тема и настройки отображения меняют только картинку
  useEffect(() => {
    redraw();
  }, [highlight, palette, display, tints, redraw]);

  const reset = useCallback(() => {
    for (const n of nodesRef.current.values()) {
      n.fx = undefined;
      n.fy = undefined;
    }
    autoFit.current = true;
    ticks.current = 0;
    live.current.onSelect(null);
    fgRef.current?.d3ReheatSimulation();
    fit();
    redraw();
  }, [fit, redraw]);

  const doFit = useCallback(() => {
    autoFit.current = true;
    fit();
  }, [fit]);

  function zoomBy(f: number) {
    const fg = fgRef.current;
    if (!fg) return;
    autoFit.current = false;
    fg.zoom(fg.zoom() * f, reducedMotion() ? 0 : 200);
  }

  /** Показать узел в центре окна; масштаб не меньше порога подписей. */
  const centerOn = useCallback((key: string) => {
    const fg = fgRef.current;
    const n = nodesRef.current.get(key);
    if (!fg || !n || n.x === undefined || n.y === undefined) return;
    autoFit.current = false;
    const ms = reducedMotion() ? 0 : FIT_MS;
    fg.centerAt(n.x, n.y, ms);
    const want = live.current.display.textFadeThreshold;
    if (fg.zoom() < want) fg.zoom(want, ms);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focusNode(key: string) {
        centerOn(key);
        const all = listRef.current?.querySelectorAll<HTMLButtonElement>("[data-key]") ?? [];
        [...all].find((el) => el.dataset.key === key)?.focus();
      },
      fit: doFit,
      reset,
    }),
    [centerOn, doFit, reset],
  );

  // --- перечень узлов для клавиатуры и экранного чтеца

  const total = graph.nodes.length;
  const keyboardNodes = useMemo(() => {
    const top = new Set(
      [...graph.nodes]
        .sort((a, b) => b.degree - a.degree)
        .slice(0, MAX_KEYBOARD_NODES)
        .map((n) => n.key),
    );
    return graph.nodes.filter((n) => top.has(n.key) || matches.has(n.key) || n.key === selected);
  }, [graph.nodes, matches, selected]);

  function onNodeKeyDown(e: KeyboardEvent<HTMLButtonElement>, n: GraphNode) {
    if (e.key === "Enter") {
      e.preventDefault();
      onOpen(n);
    } else if (e.key === " ") {
      e.preventDefault();
      onSelect(selected === n.key ? null : n.key);
    } else if (e.key === "Escape") {
      onSelect(null);
    }
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      {toolbar ? (
        <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label={t("Вид графа")}>
          <Button size="sm" variant="outline" onClick={doFit} disabled={failed}>
            <MaximizeIcon aria-hidden="true" />
            {t("Вписать")}
          </Button>
          <Button size="sm" variant="ghost" onClick={reset} disabled={failed}>
            <RotateCcwIcon aria-hidden="true" />
            {t("Сбросить")}
          </Button>
          <IconButton label={t("Крупнее")} icon={<PlusIcon />} onClick={() => zoomBy(1.25)} disabled={failed} />
          <IconButton label={t("Мельче")} icon={<MinusIcon />} onClick={() => zoomBy(0.8)} disabled={failed} />
          <span className="text-xs text-muted-foreground max-sm:basis-full">
            {t("Клик — соседи, двойной клик или Enter — открыть; узел можно перетащить и закрепить.")}
          </span>
        </div>
      ) : null}
      {failed ? (
        <InlineError
          title={t("Не получилось нарисовать граф")}
          error={t("Браузер не дал холст для рисования. Откройте вид «Список» — там те же узлы и связи.")}
        />
      ) : null}
      <div
        ref={boxRef}
        role="group"
        aria-label={t("{label}: узлов {nodes}, связей {edges}", { label, nodes: total, edges: graph.edges.length })}
        className={cn(
          "relative h-[65vh] min-h-[320px] w-full overflow-hidden rounded-lg border border-border bg-card",
          failed && "hidden",
          className,
        )}
      >
        <div ref={hostRef} aria-hidden="true" data-graph-host="" className="absolute inset-0 touch-none select-none" />
        <ul ref={listRef} aria-label={t("Узлы графа")} className="sr-only m-0 list-none p-0">
          {keyboardNodes.map((n) => (
            <li key={n.key}>
              <button
                type="button"
                data-key={n.key}
                data-kind={n.kind}
                data-selected={n.key === selected || undefined}
                data-match={matches.has(n.key) || undefined}
                aria-label={nodeAriaLabel(n)}
                aria-pressed={n.key === selected}
                onClick={() => onSelect(n.key)}
                onKeyDown={(e) => onNodeKeyDown(e, n)}
                onFocus={() => {
                  setFocused(n.key);
                  centerOn(n.key);
                }}
                onBlur={() => setFocused((f) => (f === n.key ? null : f))}
              />
            </li>
          ))}
        </ul>
      </div>
      {legend ? <Legend sizeBy={display.sizeBy} hubs={graph.nodes.some((n) => isHub(n.kind))} /> : null}
    </div>
  );
}

function Legend({ sizeBy, hubs }: { sizeBy: SizeBy; hubs: boolean }) {
  const sw = "inline-block size-3 shrink-0";
  return (
    <ul aria-label={t("Обозначения")} className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-xs text-muted-foreground">
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={`${sw} rounded-full`} style={{ background: "var(--color-primary)" }} />
        {t("страница")}
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={`${sw} rounded-[2px]`} style={{ background: "var(--color-status-work)" }} />
        {t("задача")}
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={`${sw} rotate-45 scale-75`} style={{ background: "var(--color-warning)" }} />
        {t("агент")}
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={`${sw} rounded-full border border-dashed border-muted-foreground`} />
        {t("пустая ссылка")}
      </li>
      {hubs ? (
        <li className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className={`${sw} [clip-path:polygon(50%_0,100%_25%,100%_75%,50%_100%,0_75%,0_25%)]`}
            style={{ background: "var(--color-success)" }}
          />
          {t("хаб: идея, план, веха, каталог, спринт, область")}
        </li>
      ) : null}
      <li>{t("— ссылка и связь · - - дерево страниц · ··· подзадача и каталог")}</li>
      <li>{t("цвет — по группам из настроек")}</li>
      <li>{sizeBy === "cost" ? t("размер — расход задачи") : t("размер — число связей")}</li>
      <li>{t("точка в узле — закреплён")}</li>
    </ul>
  );
}
