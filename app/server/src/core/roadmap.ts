import type { DatabaseSync } from "node:sqlite";
import { ImportedRoadmapVersionSchema, parseRoadmapMarkdown } from "@sheberhana/shared";
import type {
  CreateRoadmapItem,
  RoadmapDoneItem,
  RoadmapImportResult,
  RoadmapItem,
  RoadmapMilestoneNode,
  RoadmapOrder,
  RoadmapStats,
  RoadmapTree,
  TaskRoadmap,
  UpdateRoadmapItem,
} from "@sheberhana/shared";
import {
  countUnplannedTasks,
  deleteRoadmapItem,
  emptyRoadmapStats,
  existingTaskIds,
  getRoadmapItem,
  getRoadmapVersionByKey,
  insertRoadmapItem,
  listRoadmapItems,
  replaceRoadmapTasks,
  roadmapItemOfTask,
  roadmapLinks,
  roadmapTaskFacts,
  setRoadmapPositions,
  updateRoadmapItem,
} from "../db/roadmap.ts";
import type { RoadmapTaskFacts } from "../db/roadmap.ts";
import { withTx } from "../db/tx.ts";
import { BoardError } from "./errors.ts";

// Релиз версии и сборка списка изменений вынесены в roadmap-release.ts; реэкспорт сохраняет прежний вход.
export { buildChangelog, GIT_TIMEOUT_MS, releaseVersion } from "./roadmap-release.ts";
export type { GitRunner, ReleaseOpts, ReleaseResult, ReleaseSerialize } from "./roadmap-release.ts";

// Дорожная карта проекта: версия → веха → задача. Подсчёт прогресса и расхода, релиз версии тегом, импорт из ROADMAP.md.
// Сайт — SPR-40-WEB-ROADMAP; маршруты — api/roadmap.ts.

const IN_WORK = new Set(["work", "review"]);

function addTask(s: RoadmapStats, t: RoadmapTaskFacts): void {
  s.cost += t.cost;
  if (t.status === "old") return; // архивная: расход учтён, в прогресс не идёт
  s.total += 1;
  if (t.status === "done") s.done += 1;
  if (IN_WORK.has(t.status)) s.in_work += 1;
  if (t.merged) {
    s.merged += 1;
    if (s.first_merged === null || t.merged < s.first_merged) s.first_merged = t.merged;
    if (s.last_merged === null || t.merged > s.last_merged) s.last_merged = t.merged;
  }
}

function roundCost(s: RoadmapStats): RoadmapStats {
  return { ...s, cost: Math.round(s.cost * 1e6) / 1e6 };
}

/** Дерево карты: версии по порядку, в каждой — вехи; подсчёт версии включает задачи её вех. */
export function roadmapTree(db: DatabaseSync, projectId: number): RoadmapTree {
  const items = listRoadmapItems(db, projectId);
  const links = roadmapLinks(db, projectId);
  const facts = roadmapTaskFacts(db, projectId);
  const tasksOf = new Map<number, string[]>();
  for (const [task, item] of links) {
    const list = tasksOf.get(item) ?? [];
    list.push(task);
    tasksOf.set(item, list);
  }
  const node = (it: RoadmapItem): RoadmapMilestoneNode => {
    const tasks = tasksOf.get(it.id) ?? [];
    const stats = emptyRoadmapStats();
    for (const t of tasks) {
      const f = facts.get(t);
      if (f) addTask(stats, f);
    }
    return { ...it, tasks, stats };
  };
  const versions = items
    .filter((i) => i.kind === "version")
    .map((v) => {
      const own = node(v);
      const milestones = items.filter((m) => m.parent_id === v.id).map(node);
      const stats = { ...own.stats };
      for (const m of milestones) {
        for (const t of m.tasks) {
          const f = facts.get(t);
          if (f) addTask(stats, f);
        }
      }
      return { ...own, stats: roundCost(stats), milestones: milestones.map((m) => ({ ...m, stats: roundCost(m.stats) })) };
    });
  return { versions, unplanned: countUnplannedTasks(db, projectId) };
}

export function requireItem(db: DatabaseSync, projectId: number, id: number): RoadmapItem {
  const it = Number.isSafeInteger(id) ? getRoadmapItem(db, projectId, id) : undefined;
  if (!it) throw new BoardError("not_found", `Элемент карты ${id} не найден`);
  return it;
}

function keyTaken(db: DatabaseSync, projectId: number, key: string, exceptId?: number): void {
  const other = getRoadmapVersionByKey(db, projectId, key);
  if (other && other.id !== exceptId) throw new BoardError("conflict", `Версия ${key} уже есть на карте`);
}

export function createRoadmapItem(db: DatabaseSync, projectId: number, data: CreateRoadmapItem, time: string): RoadmapItem {
  return withTx(db, () => {
    let parentId: number | null = null;
    if (data.kind === "milestone") {
      const parent = requireItem(db, projectId, data.parent_id!);
      if (parent.kind !== "version") throw new BoardError("bad_request", "Веха лежит внутри версии, а не внутри вехи");
      // выпущенная версия: состав записан в тег и changelog — новых вех не получает
      if (parent.status === "released") {
        throw new BoardError("conflict", `Версия ${parent.key} уже выпущена тегом ${parent.tag ?? ""}: новые вехи не добавляются`);
      }
      parentId = parent.id;
    } else {
      keyTaken(db, projectId, data.key!);
    }
    return insertRoadmapItem(db, {
      project_id: projectId,
      parent_id: parentId,
      kind: data.kind,
      key: data.key ?? "",
      title: data.title,
      goal: data.goal ?? "",
      due: data.due ?? null,
      status: data.status ?? "planned",
      done_when: data.done_when ?? [],
      time,
    });
  });
}

export function updateRoadmapItemChecked(
  db: DatabaseSync,
  projectId: number,
  id: number,
  data: UpdateRoadmapItem,
  time: string,
): RoadmapItem {
  return withTx(db, () => {
    const cur = requireItem(db, projectId, id);
    // Правила статуса и выпущенного состояния — здесь, в общей записи: любой PATCH проходит через них.
    if (cur.kind === "milestone") {
      if (data.status === "released" && cur.status !== "released") {
        throw new BoardError("bad_request", "Выпускается версия, а не веха: релиз — POST /roadmap/:version/release");
      }
    } else if (cur.status === "released") {
      // тег v<key> и changelog уже в репозитории: откат статуса и смена ключа разошлись бы с ними
      if (data.status !== undefined && data.status !== "released") {
        throw new BoardError("conflict", `Версия ${cur.key} уже выпущена тегом ${cur.tag ?? ""}: статус не откатывается`);
      }
      if (data.key !== undefined && data.key !== cur.key) {
        throw new BoardError("conflict", `Версия ${cur.key} уже выпущена тегом ${cur.tag ?? ""}: ключ не меняется`);
      }
    } else {
      if (data.key !== undefined) {
        if (data.key === "") throw new BoardError("bad_request", "Неверные поля — key: у версии нужен ключ");
        keyTaken(db, projectId, data.key, id);
      }
      if (data.status === "released") {
        throw new BoardError("bad_request", "Версию выпускает релиз: POST /roadmap/:item/release");
      }
    }
    return updateRoadmapItem(db, projectId, id, { ...data, updated: time })!;
  });
}

export function deleteRoadmapItemChecked(db: DatabaseSync, projectId: number, id: number): void {
  withTx(db, () => {
    const item = requireItem(db, projectId, id);
    // выпущенная версия: тег и changelog уже в репозитории — ни её, ни её вехи (со связями задач) не удаляем
    const version = item.parent_id === null ? item : getRoadmapItem(db, projectId, item.parent_id);
    if (version?.status === "released") {
      const what = item.kind === "version" ? "версия не удаляется" : `веха «${item.title}» не удаляется`;
      throw new BoardError("conflict", `Версия ${version.key} уже выпущена тегом ${version.tag ?? ""}: ${what}`);
    }
    if (!deleteRoadmapItem(db, projectId, id)) throw new BoardError("not_found", `Элемент карты ${id} не найден`);
  });
}

/** Порядок соседей: ids — все версии карты (parent_id null) или все вехи одной версии. */
export function orderRoadmap(db: DatabaseSync, projectId: number, order: RoadmapOrder, time: string): void {
  withTx(db, () => {
    if (order.parent_id !== null) {
      const parent = requireItem(db, projectId, order.parent_id);
      if (parent.kind !== "version") throw new BoardError("bad_request", "Вехи лежат только в версиях");
    }
    const siblings = listRoadmapItems(db, projectId)
      .filter((i) => i.parent_id === order.parent_id)
      .map((i) => i.id);
    const given = new Set(order.ids);
    if (given.size !== order.ids.length || given.size !== siblings.length || siblings.some((id) => !given.has(id))) {
      throw new BoardError("bad_request", `Нужен порядок всех соседей ровно по разу: ${siblings.join(", ") || "их нет"}`);
    }
    setRoadmapPositions(db, projectId, order.ids, time);
  });
}

/** Набор задач элемента целиком. Задача уже в другой версии или вехе — конфликт: сначала отвязать там. */
export function setRoadmapTasks(db: DatabaseSync, projectId: number, itemId: number, taskIds: string[], time: string): string[] {
  return withTx(db, () => {
    const item = requireItem(db, projectId, itemId);
    // выпущенная версия: состав записан в тег и changelog — ни её, ни её вех не меняем
    const version = item.parent_id === null ? item : getRoadmapItem(db, projectId, item.parent_id);
    if (version?.status === "released") {
      throw new BoardError("conflict", `Версия ${version.key} уже выпущена тегом ${version.tag ?? ""}: состав задач не меняется`);
    }
    const ids = [...new Set(taskIds)];
    const found = existingTaskIds(db, projectId, ids);
    const missing = ids.filter((t) => !found.has(t));
    if (missing.length > 0) throw new BoardError("not_found", `Задачи не найдены: ${missing.join(", ")}`);
    const links = roadmapLinks(db, projectId);
    const busy = ids.filter((t) => links.has(t) && links.get(t) !== item.id);
    if (busy.length > 0) {
      const where = busy.map((t) => {
        const other = getRoadmapItem(db, projectId, links.get(t)!);
        return `${t} — в «${other?.title ?? links.get(t)}»`;
      });
      throw new BoardError("conflict", `Задача может лежать только в одной версии или вехе: ${where.join("; ")}`);
    }
    replaceRoadmapTasks(db, projectId, item.id, ids);
    updateRoadmapItem(db, projectId, item.id, { updated: time });
    return ids;
  });
}

export function taskRoadmap(db: DatabaseSync, projectId: number, taskId: string): TaskRoadmap {
  if (existingTaskIds(db, projectId, [taskId]).size === 0) throw new BoardError("not_found", `Задача ${taskId} не найдена`);
  const itemId = roadmapItemOfTask(db, projectId, taskId);
  const item = itemId === undefined ? null : (getRoadmapItem(db, projectId, itemId) ?? null);
  const version = item === null ? null : item.parent_id === null ? item : (getRoadmapItem(db, projectId, item.parent_id) ?? null);
  return { item, version };
}

// ---------- импорт ----------

/** Версии из ROADMAP.md: новые ключи добавляются, существующие обновляют тему, описание и «Готово, когда» (отметки сохраняются). */
export function importRoadmap(db: DatabaseSync, projectId: number, markdown: string, time: string): RoadmapImportResult {
  const parsed = parseRoadmapMarkdown(markdown);
  // те же правила, что у POST/PATCH: иначе чтение молча отбросит пункт, а следующий импорт снова сочтёт версию изменённой
  for (const v of parsed) {
    const ok = ImportedRoadmapVersionSchema.safeParse(v);
    if (!ok.success) {
      const issue = ok.error.issues[0]!;
      throw new BoardError("bad_request", `Версия ${v.key.slice(0, 40)}: неверные поля — ${issue.path.join(".")}: ${issue.message}`);
    }
  }
  return withTx(db, () => {
    const created: string[] = [];
    const updated: string[] = [];
    for (const v of parsed) {
      const cur = getRoadmapVersionByKey(db, projectId, v.key);
      const prevDone = new Map((cur?.done_when ?? []).map((d) => [d.text, d.done]));
      const done_when: RoadmapDoneItem[] = v.done_when.map((text) => ({ text, done: prevDone.get(text) ?? false }));
      if (!cur) {
        insertRoadmapItem(db, {
          project_id: projectId,
          parent_id: null,
          kind: "version",
          key: v.key,
          title: v.title,
          goal: v.goal,
          due: null,
          status: "planned",
          done_when,
          time,
        });
        created.push(v.key);
      } else if (cur.title !== v.title || cur.goal !== v.goal || JSON.stringify(cur.done_when) !== JSON.stringify(done_when)) {
        updateRoadmapItem(db, projectId, cur.id, { title: v.title, goal: v.goal, done_when, updated: time });
        updated.push(v.key);
      }
    }
    return { created, updated };
  });
}
