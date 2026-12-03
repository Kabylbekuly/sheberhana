import type { DatabaseSync } from "node:sqlite";
import { TaskStatusSchema } from "@sheberhana/shared";
import type { GraphFullEdge, GraphFullEdgeKind, GraphFullNode, GraphFullNodeKind, GraphQuery, ProjectGraphFull } from "@sheberhana/shared";
import { getAgent } from "../db/agents.ts";
import { listPages, listProjectLinks } from "../db/kb.ts";
import { agentSubtitle, prepareLinks } from "./links.ts";

// Граф проекта: узлы — живые страницы, задачи кроме архивных, агенты, на которых есть ссылки, и пустые
// ссылки (призраки); рёбра — ссылки [[...]] (link), дерево страниц (parent), задача → подзадача (subtask).
// SPR-42: по запросу — хабы (идеи, планы, вехи и версии, каталоги, спринты, области) и рёбра связей из базы
// (depends, plan, idea, milestone, touches, in_sprint, in_area). Всё читается постоянным числом SQL, без N+1.

/** Сколько задач выборки должны касаться каталога, чтобы он стал узлом. */
export const FILE_HUB_MIN_TASKS = 2;
const TITLE_MAX = 200;

type Row = Record<string, unknown>;

const blankNode = (key: string, kind: GraphFullNodeKind, id: string, label: string): GraphFullNode => ({
  key,
  kind,
  id,
  label,
  subtitle: null,
  status: null,
  page_kind: null,
  link_kind: null,
  with_links: false,
  degree: 0,
  area: null,
  sprint: null,
  created: null,
  merged: null,
  cost: null,
  roadmap_kind: null,
});

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function jsonList(v: unknown): string[] {
  if (typeof v !== "string") return [];
  try {
    const a: unknown = JSON.parse(v);
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function shortTitle(text: string): string {
  const t = text.trim().split("\n")[0]?.trim() ?? "";
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/**
 * Каталог пути из scope: `a/b/*`, `a/b/**`, `a/b/`, `a/b/c.ts` → `a/b`; `a/b` без расширения считается каталогом.
 * Сегменты с маской и всё после них отбрасываются. Корень проекта (файл в корне, `*`) — null.
 */
export function scopeDir(path: string): string | null {
  const p = path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (p === "") return null;
  const parts = p.split("/");
  const trailingSlash = parts[parts.length - 1] === "";
  const segs = parts.filter((s) => s !== "" && s !== ".");
  const glob = segs.findIndex((s) => /[*?[{]/.test(s));
  let dir: string[];
  if (glob >= 0) dir = segs.slice(0, glob);
  else if (!trailingSlash && segs.length > 0 && /.\.[^.]+$/.test(segs[segs.length - 1]!)) dir = segs.slice(0, -1);
  else dir = segs;
  return dir.length > 0 ? dir.join("/") : null;
}

interface TaskRow {
  id: string;
  title: string;
  status: GraphFullNode["status"];
  parent_id: string | null;
  area: string;
  sprint: number;
  created: string;
  merged: string | null;
  cost: number;
  scope: string[];
  depends_on: string[];
  plan_id: number | null;
}

function listGraphTasks(db: DatabaseSync, projectId: number): TaskRow[] {
  return db
    .prepare(
      `SELECT id, title, status, parent_id, area, sprint, created, merged, cost, scope, depends_on, plan_id
       FROM tasks WHERE project_id = ? AND status <> 'old' ORDER BY id`,
    )
    .all(projectId)
    .map((r: Row) => ({
      id: String(r.id),
      title: String(r.title),
      status: TaskStatusSchema.parse(r.status),
      parent_id: strOrNull(r.parent_id),
      area: str(r.area),
      sprint: Number(r.sprint),
      created: str(r.created),
      merged: strOrNull(r.merged),
      cost: Number(r.cost) || 0,
      scope: jsonList(r.scope),
      depends_on: jsonList(r.depends_on),
      plan_id: numOrNull(r.plan_id),
    }));
}

export function projectGraph(db: DatabaseSync, projectId: number, q: GraphQuery): ProjectGraphFull {
  prepareLinks(db, projectId);
  const hubs = new Set(q.hubs ?? []);
  const nodes = new Map<string, GraphFullNode>();
  const edges: GraphFullEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (kind: GraphFullEdgeKind, from: string, to: string) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const k = `${kind}\u0000${from}\u0000${to}`;
    if (edgeKeys.has(k)) return;
    edgeKeys.add(k);
    edges.push({ kind, from, to });
  };

  const pages = listPages(db, projectId, { deleted: false });
  for (const p of pages) {
    nodes.set(`page:${p.id}`, { ...blankNode(`page:${p.id}`, "page", String(p.id), p.title), page_kind: p.kind });
  }
  for (const p of pages) {
    if (p.parent_id !== null) addEdge("parent", `page:${p.parent_id}`, `page:${p.id}`);
  }

  const tasks = listGraphTasks(db, projectId);
  for (const t of tasks) {
    nodes.set(`task:${t.id}`, {
      ...blankNode(`task:${t.id}`, "task", t.id, t.title),
      status: t.status,
      area: t.area,
      sprint: t.sprint,
      created: t.created,
      merged: t.merged,
      cost: t.cost,
    });
  }
  for (const t of tasks) {
    if (t.parent_id !== null) addEdge("subtask", `task:${t.parent_id}`, `task:${t.id}`);
  }

  for (const l of listProjectLinks(db, projectId)) {
    const from = `${l.from_kind}:${l.from_id}`;
    const source = nodes.get(from);
    if (!source) continue; // страница в корзине или архивная задача
    let to: string;
    if (l.to_id === null) {
      to = `ghost:${l.to_kind}:${l.target_key}`;
      if (!nodes.has(to)) nodes.set(to, { ...blankNode(to, "ghost", l.target, l.target), link_kind: l.to_kind });
    } else if (l.to_kind === "agent") {
      to = `agent:${l.to_id}`;
      if (!nodes.has(to)) {
        const a = getAgent(db, Number(l.to_id));
        if (!a) continue;
        nodes.set(to, { ...blankNode(to, "agent", l.to_id, a.name), subtitle: agentSubtitle(db, a) });
      }
    } else {
      to = `${l.to_kind}:${l.to_id}`;
      if (!nodes.has(to)) continue; // цель — архивная задача
    }
    if (source.kind === "task") source.with_links = true;
    const target = nodes.get(to)!;
    if (target.kind === "task") target.with_links = true;
    addEdge("link", from, to);
  }

  if (q.deps) {
    for (const t of tasks) for (const d of t.depends_on) addEdge("depends", `task:${t.id}`, `task:${d}`);
  }

  if (hubs.has("sprint") || hubs.has("area")) {
    for (const t of tasks) {
      if (hubs.has("sprint")) {
        const key = `sprint:${t.sprint}`;
        if (!nodes.has(key)) nodes.set(key, { ...blankNode(key, "sprint", String(t.sprint), `Спринт ${t.sprint}`), sprint: t.sprint });
        addEdge("in_sprint", key, `task:${t.id}`);
      }
      if (hubs.has("area") && t.area !== "") {
        const key = `area:${t.area}`;
        if (!nodes.has(key)) nodes.set(key, { ...blankNode(key, "area", t.area, t.area), area: t.area });
        addEdge("in_area", key, `task:${t.id}`);
      }
    }
  }

  if (hubs.has("file")) {
    const dirsOf = new Map<string, Set<string>>();
    const count = new Map<string, number>();
    for (const t of tasks) {
      const dirs = new Set<string>();
      for (const s of t.scope) {
        const d = scopeDir(s);
        if (d !== null) dirs.add(d);
      }
      dirsOf.set(t.id, dirs);
      for (const d of dirs) count.set(d, (count.get(d) ?? 0) + 1);
    }
    for (const [d, n] of [...count].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (n >= FILE_HUB_MIN_TASKS) nodes.set(`file:${d}`, blankNode(`file:${d}`, "file", d, d));
    }
    for (const t of tasks) for (const d of dirsOf.get(t.id)!) addEdge("touches", `task:${t.id}`, `file:${d}`);
  }

  if (hubs.has("milestone")) {
    const items = db
      .prepare(`SELECT id, parent_id, kind, key, title, created FROM roadmap_items WHERE project_id = ? ORDER BY position, id`)
      .all(projectId);
    for (const r of items) {
      const key = `milestone:${r.id}`;
      const roadmapKind = r.kind === "version" ? "version" : "milestone";
      nodes.set(key, {
        ...blankNode(key, "milestone", String(r.id), str(r.title)),
        subtitle: str(r.key) === "" ? null : str(r.key),
        created: strOrNull(r.created),
        roadmap_kind: roadmapKind,
      });
    }
    for (const r of items) if (r.parent_id !== null) addEdge("milestone", `milestone:${r.parent_id}`, `milestone:${r.id}`);
    for (const r of db.prepare(`SELECT item_id, task_id FROM roadmap_tasks WHERE project_id = ? ORDER BY item_id, task_id`).all(projectId)) {
      addEdge("milestone", `milestone:${r.item_id}`, `task:${r.task_id}`);
    }
  }

  if (hubs.has("plan")) {
    for (const r of db
      .prepare(`SELECT id, title, goal, created FROM plans WHERE project_id = ? AND kind IN ('tasks', 'task') ORDER BY id`)
      .all(projectId)) {
      const key = `plan:${r.id}`;
      nodes.set(key, { ...blankNode(key, "plan", String(r.id), shortTitle(str(r.title)) || shortTitle(str(r.goal))), created: strOrNull(r.created) });
    }
    for (const t of tasks) if (t.plan_id !== null) addEdge("plan", `plan:${t.plan_id}`, `task:${t.id}`);
  }

  if (hubs.has("idea")) {
    // Идея — чат kind='idea'. Её планы: свой plan_id, планы её сборок и оркестров-продолжений (source_id) с их сборками.
    const orchestras = db
      .prepare(`SELECT id, kind, source_id, plan_id, goal, created FROM orchestras WHERE project_id = ? ORDER BY id`)
      .all(projectId);
    const rootOf = new Map<number, number>();
    for (const r of orchestras) {
      const id = Number(r.id);
      if (r.kind === "idea") {
        rootOf.set(id, id);
        const key = `idea:${id}`;
        nodes.set(key, { ...blankNode(key, "idea", String(id), shortTitle(str(r.goal))), created: strOrNull(r.created) });
      }
    }
    for (const r of orchestras) {
      if (r.kind !== "idea" && r.source_id !== null && rootOf.get(Number(r.source_id)) === Number(r.source_id)) {
        rootOf.set(Number(r.id), Number(r.source_id));
      }
    }
    const ideaPlan = (orchestraId: number, planId: unknown) => {
      const root = rootOf.get(orchestraId);
      if (root !== undefined && planId !== null && planId !== undefined) addEdge("idea", `idea:${root}`, `plan:${planId}`);
    };
    for (const r of orchestras) ideaPlan(Number(r.id), r.plan_id);
    for (const r of db
      .prepare(
        `SELECT b.orchestra_id, b.plan_id FROM orchestra_builds b JOIN orchestras o ON o.id = b.orchestra_id
         WHERE o.project_id = ? AND b.plan_id IS NOT NULL ORDER BY b.orchestra_id, b.number`,
      )
      .all(projectId)) {
      ideaPlan(Number(r.orchestra_id), r.plan_id);
    }
  }

  const kinds = new Set<GraphFullNodeKind>([...q.kinds, ...hubs]);
  const keptEdges = edges.filter((e) => kinds.has(nodes.get(e.from)!.kind) && kinds.has(nodes.get(e.to)!.kind));
  for (const e of keptEdges) {
    nodes.get(e.from)!.degree++;
    nodes.get(e.to)!.degree++;
  }
  const keptNodes = [...nodes.values()].filter((n) => kinds.has(n.kind) && (q.orphans || n.degree > 0));
  return { nodes: keptNodes, edges: keptEdges };
}
