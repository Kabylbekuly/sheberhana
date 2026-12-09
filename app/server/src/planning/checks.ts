import type { PlanIssue, PlanIssueKind } from "@sheberhana/shared";
import { isFreeScope, scopesOverlap } from "../core/rules.ts";

// Проверки набора задач плана перед утверждением. Модуль чистый: ни базы, ни диска.

export interface PlanCheckTask {
  id: string;
  scope: string[];
  depends_on: string[];
  body: string;
  /** Оценка задачи в минутах (estimate_min доски); нет — в критических минутах считается за 0. */
  estimate_min?: number | undefined;
}

const KIND_ORDER: PlanIssueKind[] = ["no_scope", "no_criteria", "missing_dep", "cycle", "scope_overlap"];

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasScope(scope: string[]): boolean {
  return scope.some((s) => s.trim() !== "");
}

/** Есть ли строка `- [ ] текст` в разделе `## Критерии…` (то же правило, что в draftReady). */
function hasCriteria(body: string): boolean {
  let sec = "";
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) sec = line;
    else if (sec.startsWith("## Критерии") && /^- \[ \] *[^ ]/.test(line)) return true;
  }
  return false;
}

function cleanDeps(deps: string[]): string[] {
  return [...new Set(deps.map((d) => d.trim()).filter((d) => d !== ""))];
}

/** Задачи без повторов ID (первое вхождение) и граф зависимостей внутри плана. */
function graph<T extends { id: string; depends_on: string[] }>(tasks: T[]): { list: T[]; edges: Map<string, string[]> } {
  const list: T[] = [];
  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) continue;
    ids.add(t.id);
    list.push(t);
  }
  const edges = new Map<string, string[]>();
  for (const t of list) edges.set(t.id, cleanDeps(t.depends_on).filter((d) => ids.has(d)).sort(cmp));
  return { list, edges };
}

/** Компоненты сильной связности (Тарьян); возвращает циклы: компоненты из 2+ задач или задачу с зависимостью на себя. */
function cycles(edges: Map<string, string[]>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];

  const visit = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (edges.get(v) ?? []).includes(v)) out.push(comp.sort(cmp));
    }
  };
  for (const v of [...edges.keys()].sort(cmp)) if (!idx.has(v)) visit(v);
  return out;
}

function reachable(edges: Map<string, string[]>, from: string): Set<string> {
  const seen = new Set<string>();
  const todo = [...(edges.get(from) ?? [])];
  while (todo.length > 0) {
    const v = todo.pop()!;
    if (seen.has(v)) continue;
    seen.add(v);
    todo.push(...(edges.get(v) ?? []));
  }
  return seen;
}

/** Scope без путей «только дописывать» проекта: пересечение по ним не мешает вести задачи одновременно. */
function ownScope(scope: string[], appendOnly: string[]): string[] {
  if (appendOnly.length === 0) return scope;
  const ao = new Set(appendOnly.map((p) => p.trim()));
  return scope.filter((p) => !ao.has(p.trim()));
}

/** Мешают ли две задачи друг другу по файлам (пустой scope и «-» не мешают никому). */
function clash(a: string[], b: string[], appendOnly: string[]): boolean {
  if (isFreeScope(a) || isFreeScope(b)) return false;
  return scopesOverlap(ownScope(a, appendOnly), ownScope(b, appendOnly));
}

export interface PlanWidth {
  /** Сколько задач плана можно вести одновременно (наибольшая волна). */
  width: number;
  /** Сколько волн подряд: уровни зависимостей, внутри уровня — группы без пересечения scope. */
  levels: number;
  /** Задач в самой длинной цепочке depends_on внутри плана; задачи в цикле не считаются. */
  critical_path: number;
  /** Наибольшая сумма estimate_min по цепочке depends_on; нет оценок — 0. */
  critical_minutes: number;
}

/**
 * «Ширина» плана: уровни по depends_on внутри плана (зависимости вне плана не держат), внутри уровня — жадная
 * раскраска по ID: задача идёт в первую волну уровня, с задачами которой не пересекается по scope (без append_only).
 * Задачи в цикле зависимостей начать нельзя — они не считаются.
 */
export function planWidth(tasks: Pick<PlanCheckTask, "id" | "scope" | "depends_on" | "estimate_min">[], appendOnly: string[] = []): PlanWidth {
  const { list, edges } = graph(tasks);
  const level = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (v: string): number => {
    const known = level.get(v);
    if (known !== undefined) return known;
    if (visiting.has(v)) return -1;
    visiting.add(v);
    let d = 0;
    for (const w of edges.get(v) ?? []) {
      const x = depth(w);
      if (x < 0) {
        d = -1;
        break;
      }
      d = Math.max(d, x + 1);
    }
    visiting.delete(v);
    level.set(v, d);
    return d;
  };
  const byLevel = new Map<number, typeof list>();
  for (const t of [...list].sort((a, b) => cmp(a.id, b.id))) {
    const d = depth(t.id);
    if (d < 0) continue;
    byLevel.set(d, [...(byLevel.get(d) ?? []), t]);
  }
  let width = 0;
  let levels = 0;
  // критический путь: по уровням снизу вверх, зависимости уже посчитаны (уровень зависимости строго меньше)
  const chainN = new Map<string, number>();
  const chainM = new Map<string, number>();
  let critical_path = 0;
  let critical_minutes = 0;
  for (const d of [...byLevel.keys()].sort((a, b) => a - b)) {
    const waves: (typeof list)[] = [];
    for (const t of byLevel.get(d)!) {
      const wave = waves.find((w) => w.every((o) => !clash(t.scope, o.scope, appendOnly)));
      if (wave) wave.push(t);
      else waves.push([t]);
      let n = 0;
      let m = 0;
      for (const w of edges.get(t.id) ?? []) {
        n = Math.max(n, chainN.get(w)!);
        m = Math.max(m, chainM.get(w)!);
      }
      chainN.set(t.id, n + 1);
      chainM.set(t.id, m + (t.estimate_min ?? 0));
      critical_path = Math.max(critical_path, n + 1);
      critical_minutes = Math.max(critical_minutes, chainM.get(t.id)!);
    }
    levels += waves.length;
    for (const w of waves) width = Math.max(width, w.length);
  }
  return { width, levels, critical_path, critical_minutes };
}

/** «1 задача», «2 задачи», «5 задач», «11 задач», «21 задача». */
function taskWord(n: number): string {
  const dec = n % 10;
  const hun = n % 100;
  if (dec === 1 && hun !== 11) return "задача";
  if (dec >= 2 && dec <= 4 && (hun < 12 || hun > 14)) return "задачи";
  return "задач";
}

/** Строка для плана: «параллельно: до N задач, критический путь: K задач (~M мин), уровней: L»; минуты — только если > 0. */
export function planWidthText(w: PlanWidth): string {
  // «до 1 задачи», «до 21 задачи», «до 2 задач», «до 11 задач»
  const one = w.width % 10 === 1 && w.width % 100 !== 11;
  const minutes = w.critical_minutes > 0 ? ` (~${w.critical_minutes} мин)` : "";
  return `параллельно: до ${w.width} ${one ? "задачи" : "задач"}, критический путь: ${w.critical_path} ${taskWord(w.critical_path)}${minutes}, уровней: ${w.levels}`;
}

export function planIssues(tasks: PlanCheckTask[], knownIds: Iterable<string>, appendOnly: string[] = []): PlanIssue[] {
  const { list, edges } = graph(tasks);
  const sorted = [...list].sort((a, b) => cmp(a.id, b.id));
  const planIds = new Set(list.map((t) => t.id));
  const known = new Set(knownIds);
  const issues: PlanIssue[] = [];

  for (const t of sorted) {
    if (!hasScope(t.scope)) {
      issues.push({ kind: "no_scope", level: "error", task_ids: [t.id], text: `${t.id}: не заполнен scope — непонятно, какие файлы задача меняет` });
    }
    if (!hasCriteria(t.body)) {
      issues.push({ kind: "no_criteria", level: "error", task_ids: [t.id], text: `${t.id}: нет ни одного критерия готовности (строки «- [ ] …» в разделе «## Критерии готовности»)` });
    }
    const missing = cleanDeps(t.depends_on).filter((d) => !planIds.has(d) && !known.has(d)).sort(cmp);
    if (missing.length > 0) {
      issues.push({ kind: "missing_dep", level: "error", task_ids: [t.id], text: `${t.id} зависит от несуществующих задач: ${missing.join(", ")}` });
    }
  }

  for (const c of cycles(edges)) {
    const text = c.length === 1
      ? `${c[0]} зависит сама от себя`
      : `цикл зависимостей: ${c.join(", ")} — ни одну из этих задач нельзя начать`;
    issues.push({ kind: "cycle", level: "error", task_ids: c, text });
  }

  const reach = new Map(sorted.map((t) => [t.id, reachable(edges, t.id)]));
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    if (isFreeScope(a.scope)) continue;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (isFreeScope(b.scope)) continue;
      if (reach.get(a.id)!.has(b.id) || reach.get(b.id)!.has(a.id)) continue;
      const paths = overlapPaths(ownScope(a.scope, appendOnly), ownScope(b.scope, appendOnly));
      if (paths.length === 0) continue;
      issues.push({
        kind: "scope_overlap",
        level: "warning",
        task_ids: [a.id, b.id],
        text: `${a.id} и ${b.id} меняют одни и те же файлы и не связаны зависимостью — их нельзя будет вести одновременно: ${paths.join(", ")}`,
      });
    }
  }

  return issues
    .map((x, n) => ({ x, n }))
    .sort((p, q) => {
      const k = KIND_ORDER.indexOf(p.x.kind) - KIND_ORDER.indexOf(q.x.kind);
      if (k !== 0) return k;
      const ids = cmp(p.x.task_ids.join(" "), q.x.task_ids.join(" "));
      return ids !== 0 ? ids : p.n - q.n;
    })
    .map((p) => p.x);
}

/** Самая длинная цепочка зависимостей роя в задачах: контракт → часть. Сборку сервис добавляет сам, третьим звеном. */
export const SWARM_MAX_CHAIN = 2;

function scopePrefix(p: string): string {
  return p.trim().split("*")[0]!;
}

/** Пары путей двух scope, которые пересекаются (то же правило, что scopesOverlap: общее начало до «*»). */
export function overlapPaths(a: string[], b: string[]): string[] {
  const out: string[] = [];
  for (const x of a) {
    const px = scopePrefix(x);
    if (px === "" || px === "-") continue;
    for (const y of b) {
      const py = scopePrefix(y);
      if (py === "" || py === "-") continue;
      if (!px.startsWith(py) && !py.startsWith(px)) continue;
      const pair = x.trim() === y.trim() ? x.trim() : `${x.trim()} ↔ ${y.trim()}`;
      if (!out.includes(pair)) out.push(pair);
    }
  }
  return out;
}

/** Самая длинная цепочка (в задачах) из каждой задачи по зависимостям; циклы обрываются. */
function longestChains(edges: Map<string, string[]>): Map<string, string[]> {
  const memo = new Map<string, string[]>();
  const visiting = new Set<string>();
  const walk = (v: string): string[] => {
    const known = memo.get(v);
    if (known) return known;
    if (visiting.has(v)) return [v];
    visiting.add(v);
    let best: string[] = [];
    for (const w of edges.get(v) ?? []) {
      const c = walk(w);
      if (c.length > best.length) best = c;
    }
    visiting.delete(v);
    const chain = [v, ...best];
    memo.set(v, chain);
    return chain;
  };
  for (const v of [...edges.keys()].sort(cmp)) walk(v);
  return memo;
}

/**
 * Правила роя для подзадач быстрой задачи с parallel > 1 — ошибки плана:
 * подзадачи, не связанные зависимостью, не меняют одних и тех же файлов (с учётом `**`), и нет цепочек
 * длиннее SWARM_MAX_CHAIN задач. Сборочная подзадача (её добавляет сервис) не проверяется.
 */
export function swarmIssues(subtasks: PlanCheckTask[], assembleSuffix: string, appendOnly: string[] = []): PlanIssue[] {
  const own = subtasks.filter((t) => !t.id.endsWith(assembleSuffix));
  const { list, edges } = graph(own);
  const sorted = [...list].sort((a, b) => cmp(a.id, b.id));
  const reach = new Map(sorted.map((t) => [t.id, reachable(edges, t.id)]));
  const issues: PlanIssue[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    if (isFreeScope(a.scope)) continue;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (isFreeScope(b.scope)) continue;
      if (reach.get(a.id)!.has(b.id) || reach.get(b.id)!.has(a.id)) continue;
      const paths = overlapPaths(ownScope(a.scope, appendOnly), ownScope(b.scope, appendOnly));
      if (paths.length === 0) continue;
      issues.push({
        kind: "scope_overlap",
        level: "error",
        task_ids: [a.id, b.id],
        text: `рой: ${a.id} и ${b.id} идут одновременно, а меняют одни и те же файлы: ${paths.join(", ")} — разведите scope`,
      });
    }
  }
  const chains = longestChains(edges);
  // одна ошибка на цепочку: от задачи, от которой никто в плане не зависит
  const used = new Set([...edges.values()].flat());
  for (const t of sorted) {
    const chain = chains.get(t.id)!;
    if (chain.length <= SWARM_MAX_CHAIN || used.has(t.id)) continue;
    issues.push({
      kind: "chain_too_long",
      level: "error",
      task_ids: [...chain],
      text: `рой: цепочка зависимостей длиннее ${SWARM_MAX_CHAIN}: ${[...chain].reverse().join(" → ")} — части должны зависеть только от контракта`,
    });
  }
  return issues;
}

/** Наибольшее число подзадач у быстрой задачи (по заданию lead — 2–8; больше — это уже план, а не задача). */
export const QUICK_MAX_SUBTASKS = 8;

/**
 * Проверка плана вида task (быстрая задача): ровно одна главная задача (без parent),
 * у остальных parent — эта главная задача. Возвращает главную задачу или тексты ошибок плана.
 */
export function quickTaskShape<T extends { id: string; parent_id?: string | undefined }>(
  tasks: T[],
): { main: T; subtasks: T[] } | { errors: string[] } {
  const mains = tasks.filter((t) => t.parent_id === undefined);
  if (tasks.length === 0) return { errors: ["техлид не написал ни одной задачи"] };
  if (mains.length === 0) {
    return { errors: ["нет главной задачи: у всех задач указан parent — у главной задачи поля parent быть не должно"] };
  }
  if (mains.length > 1) {
    return {
      errors: [
        `главная задача должна быть одна, а задач без parent ${mains.length}: ${mains.map((t) => t.id).sort(cmp).join(", ")} — остальные сделайте подзадачами (parent: <ID главной>)`,
      ],
    };
  }
  const main = mains[0]!;
  const subtasks = tasks.filter((t) => t !== main);
  const errors: string[] = [];
  for (const t of [...subtasks].sort((a, b) => cmp(a.id, b.id))) {
    if (t.parent_id !== main.id) {
      errors.push(`${t.id}: parent ${t.parent_id} — не главная задача; у подзадачи parent должен быть ${main.id}`);
    }
  }
  if (subtasks.length > QUICK_MAX_SUBTASKS) {
    errors.push(`подзадач ${subtasks.length}, а можно не больше ${QUICK_MAX_SUBTASKS}: такую работу лучше заводить обычным планированием`);
  }
  return errors.length > 0 ? { errors } : { main, subtasks };
}

/** ID задач с ошибками → тексты ошибок через «; ». Предупреждения не блокируют. */
export function blockedTasks(issues: PlanIssue[]): Map<string, string> {
  const acc = new Map<string, string[]>();
  for (const i of issues) {
    if (i.level !== "error") continue;
    for (const id of i.task_ids) {
      const list = acc.get(id) ?? [];
      if (!list.includes(i.text)) list.push(i.text);
      acc.set(id, list);
    }
  }
  const out = new Map<string, string>();
  for (const id of [...acc.keys()].sort(cmp)) out.set(id, acc.get(id)!.join("; "));
  return out;
}

/** Зависимости раньше зависящих, при равенстве — по ID; задачи, которые цикл не даёт упорядочить, — в конце по ID. */
export function orderByDeps<T extends { id: string; depends_on: string[] }>(tasks: T[]): T[] {
  const { list, edges } = graph(tasks);
  const byId = new Map(list.map((t) => [t.id, t]));
  const waiting = new Map<string, number>();
  const users = new Map<string, string[]>();
  for (const [id, deps] of edges) {
    waiting.set(id, deps.length);
    for (const d of deps) users.set(d, [...(users.get(d) ?? []), id]);
  }
  const ready = [...waiting].filter(([, n]) => n === 0).map(([id]) => id);
  const out: T[] = [];
  const placed = new Set<string>();
  while (ready.length > 0) {
    ready.sort(cmp);
    const id = ready.shift()!;
    out.push(byId.get(id)!);
    placed.add(id);
    for (const u of users.get(id) ?? []) {
      const n = waiting.get(u)! - 1;
      waiting.set(u, n);
      if (n === 0) ready.push(u);
    }
  }
  const rest = list.filter((t) => !placed.has(t.id)).sort((a, b) => cmp(a.id, b.id));
  // повторы ID во входе сохраняются за первым вхождением
  const extra = tasks.filter((t) => !list.includes(t));
  return [...out, ...rest, ...extra];
}
