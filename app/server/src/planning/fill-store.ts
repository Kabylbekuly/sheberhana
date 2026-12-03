import type { DatabaseSync } from "node:sqlite";
import { KbFillSectionStateSchema } from "@sheberhana/shared";
import type { KbFillSectionState, Plan } from "@sheberhana/shared";

// Поля «Наполнить базу» у плана (миграция 40: таблица plan_kb_fill — потолок и разделы). Остальные поля плана — db/plans.ts.

export interface FillInfo {
  budget_usd: number | null;
  sections: KbFillSectionState[];
}

function parseFill(raw: unknown): KbFillSectionState[] {
  try {
    const v: unknown = JSON.parse(typeof raw === "string" ? raw : "[]");
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      const s = KbFillSectionStateSchema.safeParse(x);
      return s.success ? [s.data] : [];
    });
  } catch {
    return [];
  }
}

/** Потолок и разделы плана; строки нет (старый план или другой вид) — без потолка и без разделов. */
export function fillInfo(db: DatabaseSync, planId: number): FillInfo {
  const row = db.prepare("SELECT budget_usd, fill FROM plan_kb_fill WHERE plan_id = ?").get(planId) as
    | { budget_usd: number | null; fill: string | null }
    | undefined;
  return {
    budget_usd: row?.budget_usd == null ? null : Number(row.budget_usd),
    sections: parseFill(row?.fill),
  };
}

/** Заводит строку плана: потолок (null или не больше 0 — без потолка) и разделы. */
export function initPlanFill(db: DatabaseSync, planId: number, budget: number | null, sections: KbFillSectionState[]): void {
  db.prepare("INSERT OR REPLACE INTO plan_kb_fill (plan_id, budget_usd, fill) VALUES (?, ?, ?)").run(
    planId,
    budget !== null && budget > 0 ? budget : null,
    JSON.stringify(sections),
  );
}

export function setPlanFill(db: DatabaseSync, planId: number, sections: KbFillSectionState[]): void {
  db.prepare("INSERT INTO plan_kb_fill (plan_id, fill) VALUES (?, ?) ON CONFLICT (plan_id) DO UPDATE SET fill = excluded.fill").run(
    planId,
    JSON.stringify(sections),
  );
}

/** План с полями «Наполнить базу» (необязательные поля API): только у вида kb_fill. */
export function withFillFields<T extends Plan>(db: DatabaseSync, plan: T): T {
  if (plan.kind !== "kb_fill") return plan;
  const info = fillInfo(db, plan.id);
  const out: T = { ...plan, fill: info.sections };
  if (info.budget_usd !== null) out.budget_usd = info.budget_usd;
  return out;
}
