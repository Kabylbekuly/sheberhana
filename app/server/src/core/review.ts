import { isDocArea, type Task } from "@sheberhana/shared";
import { taskSection } from "./taskfile.ts";
import { needsVerifier } from "./verify-agent.ts";

// «Итог» заполнен (не пустой и не только комментарий-шаблон), в критериях нет «- [ ]».
export function reportOk(body: string): boolean {
  let sec = "";
  let comment = false;
  let filled = false;
  let open = false;
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) {
      sec = line;
      continue;
    }
    if (taskSection(sec)?.kind === "summary") {
      if (line.trim() !== "" && !line.includes("<!--") && !line.includes("-->") && !comment) filled = true;
      if (line.includes("<!--")) comment = true;
      if (line.includes("-->")) comment = false;
    }
    if (taskSection(sec)?.kind === "criteria" && line.startsWith("- [ ]")) open = true;
  }
  return filled && !open;
}

// У черновика есть scope («-» для задач без файлов) и хотя бы один критерий «- [ ] текст».
export function draftReady(scope: string[], body: string): boolean {
  if (!scope.some((s) => s.trim() !== "")) return false;
  let sec = "";
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) sec = line;
    else if (taskSection(sec)?.kind === "criteria" && /^- \[ \] *[^ ]/.test(line)) return true;
  }
  return false;
}

export function reviewTakeBlocker(task: Task, agent: string): string | null {
  if (task.status !== "review") {
    return `${task.id} нет в review/ — проверять можно только задачу, ждущую проверки`;
  }
  if (task.lenses_pending) return LENSES_PENDING(task.id);
  if (task.owner === agent) {
    return `${task.id}: ${agent} — автор задачи, свою работу проверяет другой исполнитель`;
  }
  if (task.reviewer && task.reviewer !== agent) return `${task.id} уже проверяет ${task.reviewer}`;
  return null;
}

/** Отказ, пока по задаче идут линзы: брать на проверку, выносить решение и вливать рано. */
export const LENSES_PENDING = (id: string) => `${id}: по задаче ещё идут линзы — дождись их итога`;

// Первая по «приоритет id» задача в review без проверяющего, не своя, в нужной области.
export function pickReview(all: Task[], agent: string, area?: string): Task | null {
  const sorted = all
    .filter((t) => t.status === "review")
    .sort((a, b) => {
      const x = `${a.priority} ${a.id}`;
      const y = `${b.priority} ${b.id}`;
      return x < y ? -1 : x > y ? 1 : 0;
    });
  for (const t of sorted) {
    if (area && t.area !== area) continue;
    if (t.reviewer) continue;
    if (t.lenses_pending) continue;
    // документную задачу (TEXT, MARKETING) принимает только владелец
    if (isDocArea(t.area)) continue;
    if (t.owner === agent) continue;
    // задачу с галочкой «Проверка другим агентом» проверяет выбранный агент (runner/worker-verify.ts), не первый свободный
    if (needsVerifier(t)) continue;
    return t;
  }
  return null;
}

export function judgeBlocker(task: Task, agent: string): string | null {
  if (task.status !== "review") {
    return `${task.id} нет в review/ — решение выносят только по задаче на проверке`;
  }
  if (task.lenses_pending) return LENSES_PENDING(task.id);
  if (task.owner === agent) {
    return `${task.id}: ${agent} — автор задачи, одобрить или вернуть её может только другой исполнитель`;
  }
  if (task.reviewer && task.reviewer !== agent) return `${task.id} проверяет ${task.reviewer}, решение выносит он`;
  return null;
}

// returns — число возвратов ДО этого; результат — уже увеличенное значение.
// counted — сколько из них идёт в предел max: после снятия с паузы по пределу — только возвраты после снятия
// (иначе следующий же возврат снова ставит задачу на паузу). По умолчанию — все.
export function rejectOutcome(
  returns: number,
  max = 2,
  counted = returns,
): { returns: number; to: "new" | "hold"; holdReason?: string; counted: number } {
  const n = returns + 1;
  const c = counted + 1;
  if (c >= max) return { returns: n, to: "hold", holdReason: `проверка вернула ${c} раз`, counted: c };
  return { returns: n, to: "new", counted: c };
}
