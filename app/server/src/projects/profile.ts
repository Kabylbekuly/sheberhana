import type { Project, Workflow } from "@sheberhana/shared";

// Блок «О проекте» для задания модели: паспорт проекта — название, описание, стек, текущая цель, правила;
// из WORKFLOW.md главной ветки (если передан) — «Готово, когда» и «Не трогай».
// Пустые поля пропускаются; паспорт пуст — пустая строка (задание остаётся прежним). Ссылки в блок не идут.

export function projectProfileBlock(
  project: Pick<Project, "name" | "description" | "stack" | "goal" | "rules">,
  workflow?: Pick<Workflow, "done" | "protected"> | null,
): string {
  const description = (project.description ?? "").trim();
  const stack = (project.stack ?? []).map((s) => s.trim()).filter((s) => s !== "");
  const goal = (project.goal ?? "").trim();
  const rules = (project.rules ?? "").trim();
  const done = (workflow?.done ?? []).map((s) => s.trim()).filter((s) => s !== "");
  const guarded = (workflow?.protected ?? []).map((s) => s.trim()).filter((s) => s !== "");
  if (description === "" && stack.length === 0 && goal === "" && rules === "" && done.length === 0 && guarded.length === 0) return "";
  const lines = [`О проекте «${project.name}»:`];
  if (description !== "") lines.push(`Описание: ${description}`);
  if (stack.length > 0) lines.push(`Стек: ${stack.join(", ")}`);
  if (goal !== "") lines.push(`Текущая цель: ${goal}`);
  if (rules !== "") lines.push(`Правила проекта (не нарушай их):`, rules);
  if (done.length > 0) lines.push(`Готово, когда: ${done.join("; ")}`);
  if (guarded.length > 0) lines.push(`Не трогай: ${guarded.join(", ")}`);
  return lines.join("\n");
}
