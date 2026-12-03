import type { DatabaseSync } from "node:sqlite";
import { AutomationSchema, AutomationThenSchema, AutomationWhenSchema } from "@sheberhana/shared";
import type { Automation, AutomationThen, AutomationWhen } from "@sheberhana/shared";

// Правила автоматизаций и их срабатывания (таблицы automations, automation_fires; миграция 20261129-spr-37-server-automations).

type Row = Record<string, unknown>;
const unreadableRules = new WeakMap<DatabaseSync, Set<number>>();

function toAutomation(row: Row): Automation {
  return AutomationSchema.parse({
    id: Number(row.id),
    project_id: Number(row.project_id),
    when: AutomationWhenSchema.parse(JSON.parse(String(row.when_json))),
    then: AutomationThenSchema.parse(JSON.parse(String(row.then_json))),
    enabled: Number(row.enabled) === 1,
    last_run: row.last_run === null ? null : String(row.last_run),
    runs: Number(row.runs),
    last_result: String(row.last_result),
    disabled_reason: String(row.disabled_reason),
    created: String(row.created),
    updated: String(row.updated),
  });
}

export function listAutomations(db: DatabaseSync, filter: { projectId?: number; whenKind?: AutomationWhen["kind"]; enabled?: boolean } = {}): Automation[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.projectId !== undefined) {
    where.push("project_id = ?");
    params.push(filter.projectId);
  }
  if (filter.whenKind !== undefined) {
    where.push("when_kind = ?");
    params.push(filter.whenKind);
  }
  if (filter.enabled !== undefined) {
    where.push("enabled = ?");
    params.push(filter.enabled ? 1 : 0);
  }
  const sql = `SELECT * FROM automations${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY project_id, id`;
  // битая строка (when/then не разбираются) не должна выключать все правила: пропускаем её с записью в консоль
  const out: Automation[] = [];
  let reported = unreadableRules.get(db);
  if (!reported) unreadableRules.set(db, reported = new Set());
  for (const row of db.prepare(sql).all(...params) as Row[]) {
    try {
      out.push(toAutomation(row));
      reported.delete(Number(row.id));
    } catch (e) {
      if (!reported.has(Number(row.id))) {
        reported.add(Number(row.id));
        console.error(`автоматизация №${String(row.id)}: правило не читается, пропущено — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return out;
}

export function getAutomation(db: DatabaseSync, id: number): Automation | undefined {
  const row = db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as Row | undefined;
  return row ? toAutomation(row) : undefined;
}

export function insertAutomation(
  db: DatabaseSync,
  data: { project_id: number; when: AutomationWhen; then: AutomationThen; enabled?: boolean; time: string },
): Automation {
  const res = db
    .prepare(
      `INSERT INTO automations (project_id, when_kind, when_json, then_kind, then_json, enabled, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      data.project_id,
      data.when.kind,
      JSON.stringify(data.when),
      data.then.kind,
      JSON.stringify(data.then),
      data.enabled === false ? 0 : 1,
      data.time,
      data.time,
    );
  return getAutomation(db, Number(res.lastInsertRowid))!;
}

export interface AutomationPatch {
  when?: AutomationWhen;
  then?: AutomationThen;
  enabled?: boolean;
  last_run?: string;
  runs?: number;
  last_result?: string;
  disabled_reason?: string;
  checked?: string | null;
  updated?: string;
}

export function updateAutomation(db: DatabaseSync, id: number, patch: AutomationPatch): Automation | undefined {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const set = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    params.push(v);
  };
  if (patch.when) {
    set("when_kind", patch.when.kind);
    set("when_json", JSON.stringify(patch.when));
  }
  if (patch.then) {
    set("then_kind", patch.then.kind);
    set("then_json", JSON.stringify(patch.then));
  }
  if (patch.enabled !== undefined) set("enabled", patch.enabled ? 1 : 0);
  if (patch.last_run !== undefined) set("last_run", patch.last_run);
  if (patch.runs !== undefined) set("runs", patch.runs);
  if (patch.last_result !== undefined) set("last_result", patch.last_result);
  if (patch.disabled_reason !== undefined) set("disabled_reason", patch.disabled_reason);
  if (patch.checked !== undefined) set("checked", patch.checked);
  if (patch.updated !== undefined) set("updated", patch.updated);
  if (sets.length > 0) db.prepare(`UPDATE automations SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
  return getAutomation(db, id);
}

export function deleteAutomation(db: DatabaseSync, id: number, projectId?: number): boolean {
  const result = projectId === undefined
    ? db.prepare("DELETE FROM automations WHERE id = ?").run(id)
    : db.prepare("DELETE FROM automations WHERE id = ? AND project_id = ?").run(id, projectId);
  if (Number(result.changes) > 0) unreadableRules.get(db)?.delete(id);
  return Number(result.changes) > 0;
}

/** Последняя проверенная минута расписания (YYYY-MM-DD HH:MM) или null. */
export function automationChecked(db: DatabaseSync, id: number): string | null {
  const row = db.prepare("SELECT checked FROM automations WHERE id = ?").get(id) as Row | undefined;
  return row?.checked === null || row?.checked === undefined ? null : String(row.checked);
}

export function insertAutomationFire(db: DatabaseSync, id: number, taskId: string, at: string): void {
  db.prepare("INSERT INTO automation_fires (automation_id, task_id, at) VALUES (?, ?, ?)").run(id, taskId, at);
}

/** Срабатывания правила с момента since (YYYY-MM-DD HH:MM:SS); taskId — только по этой задаче. */
export function countAutomationFires(db: DatabaseSync, id: number, since: string, taskId?: string): number {
  const row = (
    taskId === undefined
      ? db.prepare("SELECT COUNT(*) AS n FROM automation_fires WHERE automation_id = ? AND at >= ?").get(id, since)
      : db.prepare("SELECT COUNT(*) AS n FROM automation_fires WHERE automation_id = ? AND at >= ? AND task_id = ?").get(id, since, taskId)
  ) as Row;
  return Number(row.n);
}

/** Забыть срабатывания правила: повторное включение после петли начинает счёт заново. */
export function clearAutomationFires(db: DatabaseSync, id: number): void {
  db.prepare("DELETE FROM automation_fires WHERE automation_id = ?").run(id);
}

/** Срабатывания старше before больше не нужны защите от петель. */
export function pruneAutomationFires(db: DatabaseSync, before: string): void {
  db.prepare("DELETE FROM automation_fires WHERE at < ?").run(before);
}
