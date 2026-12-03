import type { DatabaseSync } from "node:sqlite";
import { RoadmapDoneItemSchema, RoadmapItemSchema } from "@sheberhana/shared";
import type { RoadmapDoneItem, RoadmapItem, RoadmapKind, RoadmapStats, RoadmapStatus } from "@sheberhana/shared";

// Дорожная карта: roadmap_items (версии и вехи) и roadmap_tasks (задача → элемент карты);
// миграция 20261130-spr-40-server-roadmap.

type Row = Record<string, unknown>;

function doneWhen(raw: unknown): RoadmapDoneItem[] {
  try {
    const v = JSON.parse(String(raw)) as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      const r = RoadmapDoneItemSchema.safeParse(x);
      return r.success ? [r.data] : [];
    });
  } catch {
    return [];
  }
}

function toItem(row: Row): RoadmapItem {
  return RoadmapItemSchema.parse({
    id: Number(row.id),
    project_id: Number(row.project_id),
    parent_id: row.parent_id === null ? null : Number(row.parent_id),
    kind: String(row.kind),
    key: String(row.key),
    title: String(row.title),
    goal: String(row.goal),
    due: row.due === null ? null : String(row.due),
    status: String(row.status),
    done_when: doneWhen(row.done_when),
    position: Number(row.position),
    tag: row.tag === null ? null : String(row.tag),
    released_at: row.released_at === null ? null : String(row.released_at),
    changelog: String(row.changelog),
    created: String(row.created),
    updated: String(row.updated),
  });
}

/** Все элементы карты проекта: сначала версии, затем вехи; внутри — по position, id. */
export function listRoadmapItems(db: DatabaseSync, projectId: number): RoadmapItem[] {
  const rows = db
    .prepare(
      `SELECT * FROM roadmap_items WHERE project_id = ?
       ORDER BY parent_id IS NOT NULL, parent_id, position, id`,
    )
    .all(projectId) as Row[];
  return rows.map(toItem);
}

export function getRoadmapItem(db: DatabaseSync, projectId: number, id: number): RoadmapItem | undefined {
  const row = db.prepare("SELECT * FROM roadmap_items WHERE project_id = ? AND id = ?").get(projectId, id) as Row | undefined;
  return row ? toItem(row) : undefined;
}

export function getRoadmapVersionByKey(db: DatabaseSync, projectId: number, key: string): RoadmapItem | undefined {
  const row = db
    .prepare("SELECT * FROM roadmap_items WHERE project_id = ? AND kind = 'version' AND key = ?")
    .get(projectId, key) as Row | undefined;
  return row ? toItem(row) : undefined;
}

export interface NewRoadmapItem {
  project_id: number;
  parent_id: number | null;
  kind: RoadmapKind;
  key: string;
  title: string;
  goal: string;
  due: string | null;
  status: RoadmapStatus;
  done_when: RoadmapDoneItem[];
  time: string;
}

/** Новый элемент встаёт последним среди соседей. */
export function insertRoadmapItem(db: DatabaseSync, data: NewRoadmapItem): RoadmapItem {
  const next = db
    .prepare(
      "SELECT COALESCE(MAX(position) + 1, 0) AS p FROM roadmap_items WHERE project_id = ? AND parent_id IS ?",
    )
    .get(data.project_id, data.parent_id) as { p: number };
  const r = db
    .prepare(
      `INSERT INTO roadmap_items (project_id, parent_id, kind, key, title, goal, due, status, done_when, position, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      data.project_id,
      data.parent_id,
      data.kind,
      data.key,
      data.title,
      data.goal,
      data.due,
      data.status,
      JSON.stringify(data.done_when),
      Number(next.p),
      data.time,
      data.time,
    );
  return getRoadmapItem(db, data.project_id, Number(r.lastInsertRowid))!;
}

export interface RoadmapPatch {
  key?: string;
  title?: string;
  goal?: string;
  due?: string | null;
  status?: RoadmapStatus;
  done_when?: RoadmapDoneItem[];
  position?: number;
  tag?: string | null;
  released_at?: string | null;
  changelog?: string;
  updated: string;
}

export function updateRoadmapItem(db: DatabaseSync, projectId: number, id: number, patch: RoadmapPatch): RoadmapItem | undefined {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch) as [keyof RoadmapPatch, unknown][]) {
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    params.push(k === "done_when" ? JSON.stringify(v) : (v as string | number | null));
  }
  db.prepare(`UPDATE roadmap_items SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`).run(...params, projectId, id);
  return getRoadmapItem(db, projectId, id);
}

/** Удаляет элемент; вехи версии и связи с задачами уходят каскадом, сами задачи остаются. */
export function deleteRoadmapItem(db: DatabaseSync, projectId: number, id: number): boolean {
  return Number(db.prepare("DELETE FROM roadmap_items WHERE project_id = ? AND id = ?").run(projectId, id).changes) > 0;
}

export function setRoadmapPositions(db: DatabaseSync, projectId: number, ids: number[], time: string): void {
  const st = db.prepare("UPDATE roadmap_items SET position = ?, updated = ? WHERE project_id = ? AND id = ?");
  ids.forEach((id, i) => st.run(i, time, projectId, id));
}

// ---------- задачи ----------

/** task_id → item_id для всех задач карты проекта. */
export function roadmapLinks(db: DatabaseSync, projectId: number): Map<string, number> {
  const rows = db.prepare("SELECT task_id, item_id FROM roadmap_tasks WHERE project_id = ? ORDER BY task_id").all(projectId) as Row[];
  return new Map(rows.map((r) => [String(r.task_id), Number(r.item_id)]));
}

export function roadmapItemOfTask(db: DatabaseSync, projectId: number, taskId: string): number | undefined {
  const row = db.prepare("SELECT item_id FROM roadmap_tasks WHERE project_id = ? AND task_id = ?").get(projectId, taskId) as Row | undefined;
  return row ? Number(row.item_id) : undefined;
}

/** Заменяет набор задач элемента. Проверки (задача есть, не лежит в другом элементе) — у вызывающего. */
export function replaceRoadmapTasks(db: DatabaseSync, projectId: number, itemId: number, taskIds: string[]): void {
  db.prepare("DELETE FROM roadmap_tasks WHERE project_id = ? AND item_id = ?").run(projectId, itemId);
  const ins = db.prepare("INSERT INTO roadmap_tasks (project_id, item_id, task_id) VALUES (?, ?, ?)");
  for (const t of taskIds) ins.run(projectId, itemId, t);
}

export interface RoadmapTaskFacts {
  id: string;
  title: string;
  area: string;
  status: string;
  merged: string | null;
  cost: number;
}

/** Задачи, привязанные к карте проекта, с полями для подсчёта и списка изменений — один запрос. */
export function roadmapTaskFacts(db: DatabaseSync, projectId: number): Map<string, RoadmapTaskFacts> {
  const rows = db
    .prepare(
      `SELECT t.id, t.title, t.area, t.status, t.merged, t.cost FROM roadmap_tasks rt
       JOIN tasks t ON t.project_id = rt.project_id AND t.id = rt.task_id
       WHERE rt.project_id = ?`,
    )
    .all(projectId) as Row[];
  return new Map(
    rows.map((r) => [
      String(r.id),
      {
        id: String(r.id),
        title: String(r.title),
        area: String(r.area),
        status: String(r.status),
        merged: r.merged === null ? null : String(r.merged),
        cost: Number(r.cost),
      },
    ]),
  );
}

/** Задачи проекта (кроме архивных) вне карты. */
export function countUnplannedTasks(db: DatabaseSync, projectId: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM tasks t WHERE t.project_id = ? AND t.status != 'old'
       AND NOT EXISTS (SELECT 1 FROM roadmap_tasks rt WHERE rt.project_id = t.project_id AND rt.task_id = t.id)`,
    )
    .get(projectId) as { n: number };
  return Number(row.n);
}

/** Существующие ID задач проекта из списка. */
export function existingTaskIds(db: DatabaseSync, projectId: number, ids: string[]): Set<string> {
  const st = db.prepare("SELECT 1 FROM tasks WHERE project_id = ? AND id = ?");
  return new Set(ids.filter((id) => st.get(projectId, id) !== undefined));
}

export function emptyRoadmapStats(): RoadmapStats {
  return { total: 0, done: 0, merged: 0, in_work: 0, cost: 0, first_merged: null, last_merged: null };
}
