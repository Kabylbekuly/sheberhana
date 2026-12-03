// Короткое название плана (до 60 символов). Правило по умолчанию — первая фраза текста, обрезанная по слову;
// то же правило в SQL у миграции 26 (db/migrations.ts) — менять их надо вместе.

export const PLAN_TITLE_MAX = 60;

const END_PUNCT = /[\s.,;:!?—-]+$/;

/** Первая фраза текста, до 60 символов, обрезка по слову; пустой текст — пустая строка. */
export function titleFromText(text: string): string {
  let t = text.replace(/\r/g, "").replace(/\n/g, ". ").replace(/\t/g, " ").replace(/ {2,}/g, " ").trim();
  const cut = [". ", "! ", "? "].map((s) => t.indexOf(s)).filter((i) => i >= 0);
  if (cut.length > 0) t = t.slice(0, Math.min(...cut));
  t = t.replace(END_PUNCT, "").trim();
  if (t.length > PLAN_TITLE_MAX) {
    const s = t.slice(0, PLAN_TITLE_MAX);
    if (t[PLAN_TITLE_MAX] === " ") t = s;
    else {
      const sp = s.lastIndexOf(" ");
      t = sp > 0 ? s.slice(0, sp) : s;
    }
    t = t.replace(END_PUNCT, "").trim();
  }
  return t;
}

/** Название плана: из строки `title:` итога lead, иначе первая фраза цели; всегда непустое. */
export function planTitle(summary: string, goal: string, id: number): string {
  const m = /^[ \t]*title[ \t]*:[ \t]*(.+)$/im.exec(summary);
  const own = m ? titleFromText(m[1]!) : "";
  if (own !== "") return own;
  const fromGoal = titleFromText(goal);
  if (fromGoal !== "") return fromGoal;
  return goal.trim().slice(0, PLAN_TITLE_MAX).trim() || `План №${id}`;
}

/** Итог без строки `title:` — её показывают отдельно как название. */
export function summaryWithoutTitle(summary: string): string {
  return summary.replace(/^[ \t]*title[ \t]*:.*(\r?\n|$)/im, "").replace(/^\s*\n/, "");
}
