import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ListIcon, NetworkIcon, PlusIcon, SearchIcon, SlidersHorizontalIcon } from "lucide-react";
import type { GraphFullNode as GraphNode, ProjectGraphFull as ProjectGraph } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, notifyOk } from "@/components/app";
import { useIsMobile } from "@/hooks/use-mobile";
import { getGraph, qk } from "../../api.ts";
import { kbNewUrl } from "../kb/labels.tsx";
import { GraphCanvas, type GraphCanvasHandle } from "./GraphCanvas.tsx";
import { GraphList } from "./GraphList.tsx";
import { GraphPanel } from "./GraphPanel.tsx";
import { hubsForKey, nodeUrl, searchNodes } from "./model.ts";
import { GRAPH_NODE_PARAM } from "./url.ts";
import { EMPTY_CONTEXT, EMPTY_VOCAB, buildContext, buildVocab, parseQuery } from "./query.ts";
import {
  DEFAULT_VIEW,
  activeRules,
  allViews,
  collectHubs,
  graphParams,
  initialView,
  loadStore,
  neededHubs,
  nodeTints,
  sameSettings,
  saveStore,
  visibleGraph,
  withView,
  withoutView,
  type GraphSettings,
  type ViewStore,
} from "./settings.ts";

type Mode = "graph" | "list";
const NO_GRAPH: ProjectGraph = { nodes: [], edges: [] };

function NodeSearch({
  search,
  setSearch,
  found,
  onJump,
}: {
  search: string;
  setSearch: (s: string) => void;
  found: GraphNode[];
  onJump: (n: GraphNode) => void;
}) {
  const q = search.trim();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:max-w-[320px]">
      <div className="relative">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label="Поиск узла"
          placeholder="Найти узел"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && found[0]) {
              e.preventDefault();
              onJump(found[0]);
            } else if (e.key === "Escape") {
              e.preventDefault();
              setSearch("");
            }
          }}
          className="h-7 pl-7 text-sm"
        />
      </div>
      {q ? (
        found.length ? (
          <ul aria-label="Найденные узлы" className="m-0 flex max-h-40 list-none flex-col gap-px overflow-auto p-0">
            {found.slice(0, 20).map((n) => (
              <li key={n.key}>
                <button
                  type="button"
                  onClick={() => onJump(n)}
                  className="w-full cursor-pointer truncate rounded-md border-0 bg-transparent px-2 py-1 text-left text-sm text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {n.label}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 px-2 text-xs text-muted-foreground">Ничего не нашлось</p>
        )
      ) : null}
    </div>
  );
}

function ModeSwitch({ mode, setMode }: { mode: Mode; setMode: (m: Mode) => void }) {
  return (
    <div role="group" aria-label="Вид" className="flex items-center gap-1">
      <Button size="sm" variant={mode === "graph" ? "secondary" : "ghost"} aria-pressed={mode === "graph"} onClick={() => setMode("graph")}>
        <NetworkIcon aria-hidden="true" />
        Граф
      </Button>
      <Button size="sm" variant={mode === "list" ? "secondary" : "ghost"} aria-pressed={mode === "list"} onClick={() => setMode("list")}>
        <ListIcon aria-hidden="true" />
        Список
      </Button>
    </div>
  );
}

function EmptyGraph({ pid }: { pid: number }) {
  return (
    <EmptyState
      title="Связей пока нет: поставьте в странице ссылку [[…]]"
      description="Ссылка на страницу, задачу или агента в тексте — и здесь появится связь."
      action={
        <Button asChild size="sm" className="text-primary-foreground! no-underline">
          <Link to={kbNewUrl(pid)}>
            <PlusIcon aria-hidden="true" />
            Новая страница
          </Link>
        </Button>
      }
    />
  );
}

/** Граф проекта: холст или список, справа — панель настроек (на телефоне — выдвижной лист). */
export function KbGraphPage() {
  const params = useParams();
  const pid = Number(params.pid);
  // у каждого проекта свои сохранённые виды
  return <ProjectGraphView key={pid} pid={pid} />;
}

function ProjectGraphView({ pid }: { pid: number }) {
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const [store, setStore] = useState<ViewStore>(() => loadStore(pid));
  const view = initialView(store, searchParams.get("view"));
  const [draft, setDraft] = useState<{ name: string; settings: GraphSettings }>(view);
  // открыт другой вид — настройки берутся из него (правка состояния при рендере: без лишнего кадра и запроса)
  if (draft.name !== view.name) setDraft(view);
  const settings = draft.name === view.name ? draft.settings : view.settings;
  const setSettings = (next: GraphSettings) => setDraft({ name: view.name, settings: next });
  const dirty = !sameSettings(settings, view.settings);

  const [mode, setMode] = useState<Mode>("graph");
  const [search, setSearch] = useState("");
  // `?node=<ключ>` — узел, выделенный сразу: так сюда приходят из блока «Граф» задачи, страницы и идеи
  const nodeParam = searchParams.get(GRAPH_NODE_PARAM);
  const [selected, setSelected] = useState<string | null>(nodeParam);
  useEffect(() => {
    if (nodeParam) setSelected(nodeParam);
  }, [nodeParam]);
  // узел-хаб из адреса (идея, план, веха…) есть в графе, только если запросить и показать его вид
  const focusHubs = useMemo(() => hubsForKey(nodeParam ?? ""), [nodeParam]);
  const [panel, setPanel] = useState<boolean | null>(null);
  const panelOpen = panel ?? !mobile;
  const canvas = useRef<GraphCanvasHandle>(null);

  const putStore = (next: ViewStore) => {
    setStore(next);
    saveStore(pid, next);
  };
  const openView = (name: string, replace = false) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("view", name);
        return next;
      },
      { replace },
    );

  // текущий вид — в адресе (ссылкой можно поделиться) и в памяти как последний открытый;
  // адрес без `?view=` — это вид по умолчанию, его в адрес не дописываем
  const urlView = searchParams.get("view");
  useEffect(() => {
    if (urlView !== view.name && !(urlView === null && view.name === DEFAULT_VIEW)) openView(view.name, true);
    if (store.last !== view.name) putStore({ ...store, last: view.name });
  }, [urlView, view.name, store]);

  const parsed = useMemo(() => parseQuery(settings.query), [settings.query]);
  const extraHubs = useMemo(() => [...neededHubs(settings), ...focusHubs], [settings.query, settings.groups, focusHubs]);
  const request = graphParams(settings, extraHubs);
  const graph = useQuery({
    queryKey: qk.graph(pid, request ?? {}),
    queryFn: () => getGraph(pid, request ?? {}),
    enabled: request !== null,
    placeholderData: (prev) => prev,
  });
  const data = request === null ? undefined : graph.data;

  const ctx = useMemo(() => (data ? buildContext(data) : EMPTY_CONTEXT), [data]);
  const vocab = useMemo(() => (data ? buildVocab(data) : EMPTY_VOCAB), [data]);
  const shownHubs = useMemo(
    () => [...new Set([...collectHubs(settings.collect), ...focusHubs])],
    [settings.collect, focusHubs],
  );
  const shown: ProjectGraph = useMemo(
    () =>
      data
        ? visibleGraph(data, { query: parsed, ctx, hubs: shownHubs, merged: settings.merged, orphans: settings.orphans })
        : NO_GRAPH,
    [data, parsed, ctx, shownHubs, settings.merged, settings.orphans],
  );
  const rules = useMemo(() => activeRules(settings.groups, data ?? NO_GRAPH), [settings.groups, data]);
  const tints = useMemo(() => nodeTints(shown.nodes, rules, ctx), [shown.nodes, rules, ctx]);
  const found = useMemo(() => searchNodes(shown.nodes, search), [shown.nodes, search]);
  const matches = useMemo(() => new Set(found.map((n) => n.key)), [found]);

  // пока граф не загружен, выделение из адреса не сбрасываем
  const loaded = data !== undefined && !graph.isPlaceholderData;
  useEffect(() => {
    if (loaded && selected && !shown.nodes.some((n) => n.key === selected)) setSelected(null);
  }, [loaded, shown.nodes, selected]);

  const open = (n: GraphNode) => void navigate(nodeUrl(pid, n));
  const jump = (n: GraphNode) => {
    setSelected(n.key);
    if (mode === "graph") canvas.current?.focusNode(n.key);
    else document.getElementById(`graph-row-${n.key}`)?.focus();
  };

  const saveAs = (name: string): string | null => {
    const next = withView(store, name, settings);
    if (next === null) return "Это имя готового вида — выберите другое.";
    putStore(next);
    openView(name.trim());
    notifyOk(`Вид «${name.trim()}» сохранён`);
    return null;
  };

  const header = (
    <PageHeader
      meta={data ? <span>узлов: {shown.nodes.length} · связей: {shown.edges.length}</span> : null}
      actions={<ModeSwitch mode={mode} setMode={setMode} />}
    />
  );

  let body;
  if (request === null) {
    body = (
      <EmptyState
        title="Выберите, по чему собрать граф"
        description="Включите хотя бы один переключатель в разделе «Собрать по»."
      />
    );
  } else if (graph.isPending) {
    body = <LoadingState />;
  } else if (graph.isError) {
    body = <ErrorState error={graph.error} onRetry={() => void graph.refetch()} />;
  } else if (graph.data.nodes.length === 0) {
    body =
      settings.collect.length === 1 && settings.collect[0] === "knowledge" ? (
        <EmptyGraph pid={pid} />
      ) : (
        <EmptyState
          title="Таких связей в проекте пока нет"
          description="Выберите другое в «Собрать по» или включите «Несвязанные»."
        />
      );
  } else if (shown.nodes.length === 0) {
    body = (
      <EmptyState
        title="Под фильтры ничего не попало"
        description="Измените запрос или включите «Несвязанные» и «Влитые»."
      />
    );
  } else if (mode === "list") {
    body = <GraphList pid={pid} graph={shown} matches={matches} selected={selected} />;
  } else {
    body = (
      <GraphCanvas
        ref={canvas}
        graph={shown}
        matches={matches}
        tints={tints}
        selected={selected}
        onSelect={setSelected}
        onOpen={open}
        display={settings.display}
        forces={settings.forces}
      />
    );
  }

  const panelBody = (
    <GraphPanel
      settings={settings}
      onChange={setSettings}
      rules={rules}
      vocab={vocab}
      hints={parsed.hints}
      views={allViews(store)}
      viewName={view.name}
      dirty={dirty}
      onPickView={(name) => openView(name)}
      onSave={() => {
        const next = withView(store, view.name, settings);
        if (next) putStore(next);
      }}
      onSaveAs={saveAs}
      onDelete={() => {
        putStore(withoutView(store, view.name));
        openView(DEFAULT_VIEW, true);
      }}
      onRevert={() => setSettings(view.settings)}
    />
  );

  return (
    <Page header={header} className="gap-3 md:flex-row md:items-start">
      <section aria-label={mode === "graph" ? "Граф" : "Список узлов"} className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-start gap-2">
          <NodeSearch search={search} setSearch={setSearch} found={found} onJump={jump} />
          <Button
            size="sm"
            variant={panelOpen ? "secondary" : "outline"}
            aria-expanded={panelOpen}
            className="ml-auto shrink-0"
            onClick={() => setPanel(!panelOpen)}
          >
            <SlidersHorizontalIcon aria-hidden="true" />
            Настройки
          </Button>
        </div>
        {body}
      </section>
      {mobile ? (
        <Sheet open={panelOpen} onOpenChange={setPanel}>
          <SheetContent side="bottom" className="max-h-[85vh] gap-0 overflow-y-auto rounded-t-lg">
            <SheetHeader className="pb-2">
              <SheetTitle>Настройки графа</SheetTitle>
              <SheetDescription className="sr-only">Вид, фильтры, «Собрать по», группы, отображение и силы.</SheetDescription>
            </SheetHeader>
            <div className="px-4 pb-4">{panelBody}</div>
          </SheetContent>
        </Sheet>
      ) : panelOpen ? (
        <aside
          aria-label="Настройки графа"
          className="shrink-0 rounded-lg border border-border bg-card p-3 md:max-h-[calc(100vh-8rem)] md:w-[300px] md:overflow-y-auto"
        >
          {panelBody}
        </aside>
      ) : null}
    </Page>
  );
}
