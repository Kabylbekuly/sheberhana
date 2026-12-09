import { CARD_INCOMPLETE_PREFIX, COMPLEXITY_ORDER, isFreeScope, isHumanTask } from "@sheberhana/shared";
import type { Complexity, Task, TaskStatus } from "@sheberhana/shared";

export { isFreeScope, isHumanTask };

/** Отказ исполнителю взять задачу для человека (SPR-46): её берут и закрывают люди с сайта. */
export function humanTaskMessage(task: Task): string | null {
  return isHumanTask(task) ? `${task.id} — задача для человека: исполнитель её не берёт` : null;
}

export const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  // в old из draft/new/hold — «закрыта без выполнения» (board.archive); из work и review — только через паузу или возврат
  draft: ["new", "hold", "old"],
  new: ["work", "hold", "old"],
  work: ["new", "hold", "done", "review"],
  review: ["done", "new", "hold"],
  hold: ["new", "old"],
  done: ["review", "new", "old", "hold"],
  old: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

function prefixes(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const x = p.trim().split("*")[0];
    if (x !== "" && x !== "-") out.push(x);
  }
  return out;
}

export function scopesOverlap(a: string[], b: string[]): boolean {
  const pb = prefixes(b);
  for (const x of prefixes(a)) {
    for (const y of pb) {
      if (x.startsWith(y) || y.startsWith(x)) return true;
    }
  }
  return false;
}

/**
 * Влита в основную ветку. Подзадача большой задачи, влитая только в ветку родителя (merged с меткой LANDED_MARK),
 * влитой не считается: её коммиты уйдут в основную ветку вместе с родителем.
 */
export function isMerged(t: Task): boolean {
  return t.merged !== undefined && t.merged !== "" && !t.merged.startsWith(LANDED_MARK);
}

/** Метка в merged у подзадачи, влитой в ветку родителя (task/<родитель>), но ещё не в основную: «parent:<коммит>». */
export const LANDED_MARK = "parent:";

/** Подзадача закрыта и влита в ветку родителя (не в основную). */
export function isLanded(t: Task): boolean {
  return t.status === "done" && t.merged !== undefined && t.merged.startsWith(LANDED_MARK);
}

// Файлы «только дописывать» по проектам. Заполняет db/projects.ts при каждом чтении проекта, чтобы все, кто
// проверяет взятие задачи (доска, исполнители, автоплей, рой, обзор дня), видели настройку без лишних параметров.
const appendOnlyByProject = new Map<number, string[]>();

export function setAppendOnly(projectId: number, paths: string[]): void {
  if (paths.length === 0) appendOnlyByProject.delete(projectId);
  else appendOnlyByProject.set(projectId, paths.map((p) => p.trim()));
}

export function appendOnlyOf(projectId: number): string[] {
  return appendOnlyByProject.get(projectId) ?? [];
}

// Режим цепочки (chain_mode) по проектам — так же, как append_only: заполняет db/projects.ts при чтении проекта.
const chainProjects = new Set<number>();

export function setChainMode(projectId: number, on: boolean): void {
  if (on) chainProjects.add(projectId);
  else chainProjects.delete(projectId);
}

export function chainModeOf(projectId: number): boolean {
  return chainProjects.has(projectId);
}

// Большая задача (режим цепочки): родитель и подзадачи — одна единица работы. Подзадачи работают от ветки
// task/<родитель> и вливаются в неё; линзы, полная проверка и слияние в основную — один раз, у родителя.
// Исполнение — runner/epic.ts; здесь только правила взятия.

/** Подзадачи родителя без архивных. */
export function epicKids(parent: Pick<Task, "id">, all: Task[]): Task[] {
  return all.filter((t) => t.parent_id === parent.id && t.status !== "old");
}

/**
 * Родитель подзадачи как большая задача: режим цепочки, родитель есть, не в архиве и не влит. Иначе undefined —
 * подзадача идёт как обычная задача (от основной ветки, со своим слиянием).
 */
export function epicParentOf(task: Task, all: Task[]): Task | undefined {
  if (task.parent_id === undefined || !chainModeOf(task.project_id)) return undefined;
  const parent = all.find((t) => t.id === task.parent_id);
  if (!parent || parent.status === "old" || isMerged(parent)) return undefined;
  return parent;
}

/** Задача — большая задача: режим цепочки, есть подзадачи (не архивные), сама не влита. */
export function isEpicParent(task: Task, all: Task[]): boolean {
  return chainModeOf(task.project_id) && task.parent_id === undefined && !isMerged(task) && epicKids(task, all).length > 0;
}

/** Подзадачи большой задачи закрыты и в её ветке (или уже в основной): пора проверять родителя. */
export function epicComplete(parent: Task, all: Task[]): boolean {
  const kids = epicKids(parent, all);
  return kids.length > 0 && kids.every((k) => isLanded(k) || (k.status === "done" && isMerged(k)));
}

/**
 * Почему родителя не берёт исполнитель: своей работы у него нет. В режиме цепочки — никогда (подзадачи вливаются
 * в его ветку, проверку и слияние сервис ведёт сам); без режима — пока подзадачи не закрыты и не влиты.
 */
export function parentBlocker(task: Task, all: Task[]): string | null {
  const kids = epicKids(task, all);
  if (kids.length === 0) return null;
  if (chainModeOf(task.project_id)) {
    return `${task.id} — большая задача: своей работы у неё нет, подзадачи вливаются в ветку task/${task.id}, линзы и слияние — у неё самой`;
  }
  const open = kids.filter((k) => !(k.status === "done" && isMerged(k)));
  return open.length > 0 ? `${task.id} — родитель: ждёт подзадачи ${open.map((k) => k.id).join(" ")}` : null;
}

/** Подзадача большой задачи, которой принадлежит путь находки: по scope (самый длинный префикс), иначе null. */
export function findingOwner(file: string, kids: Task[]): Task | null {
  let best: Task | null = null;
  let len = -1;
  for (const k of kids) {
    for (const x of prefixes(k.scope)) {
      if ((file.startsWith(x) || x.startsWith(file)) && x.length > len) {
        best = k;
        len = x.length;
      }
    }
  }
  return best;
}

function depIds(task: Task): string[] {
  return task.depends_on.map((d) => d.trim()).filter((d) => d !== "");
}

/**
 * Закрытая невлитая задача, от ветки которой можно стартовать: проверка прошла (done), линзы не идут.
 * Подзадача и родитель большой задачи звеном цепочки не бывают: их ветки уходят в основную только вместе.
 */
export function chainReady(t: Task | undefined, all: Task[]): t is Task {
  if (t === undefined || t.status !== "done" || isMerged(t) || t.lenses_pending || isLanded(t)) return false;
  return epicParentOf(t, all) === undefined && !isEpicParent(t, all);
}

/**
 * Звено цепочки на паузе (hold, не влито): в режиме цепочки зависимые не ждут его и стартуют от его ветки
 * (последнего коммита); их слияние ждёт, пока звено доделают. Подзадача и родитель большой задачи звеном
 * обычной цепочки не бывают (для сестёр внутри одной большой задачи правило действует отдельно).
 */
export function chainPaused(t: Task | undefined, all: Task[]): t is Task {
  if (t === undefined || t.status !== "hold" || isMerged(t)) return false;
  return epicParentOf(t, all) === undefined && !isEpicParent(t, all);
}

/** Невлитые и не архивные зависимости задачи — транзитивно, в любом статусе. */
export function unmergedAncestors(task: Task, all: Task[]): Task[] {
  const byId = new Map(all.map((t) => [t.id, t]));
  const out = new Map<string, Task>();
  const stack = depIds(task);
  while (stack.length > 0) {
    const t = byId.get(stack.pop()!);
    if (!t || out.has(t.id) || t.id === task.id || t.status === "old" || isMerged(t)) continue;
    out.set(t.id, t);
    stack.push(...depIds(t));
  }
  return [...out.values()];
}

/**
 * Режим цепочки: зависимость, от ветки которой стартует задача (вершина стопки), или null.
 * Все зависимости удовлетворены (done, влитые, архивные или на паузе), невлитые — одна стопка: у вершины в предках
 * все остальные невлитые зависимости, и все её невлитые предки закрыты с прошедшей проверкой либо на паузе.
 * Для подзадачи большой задачи возвращает ID сестры на паузе (если все прочие зависимости удовлетворены и сестры
 * на паузе образуют одну стопку), иначе null (старт от ветки родителя). Зависимости в new/work/review или на разных
 * ветках — null: задача ждёт.
 */
export function chainBaseOf(task: Task, all: Task[]): string | null {
  if (!chainModeOf(task.project_id)) return null;
  const byId = new Map(all.map((t) => [t.id, t]));
  const parent = epicParentOf(task, all);
  if (parent) {
    const open: Task[] = [];
    for (const id of depIds(task)) {
      const dep = byId.get(id);
      if (!dep) return null;
      if (dep.status === "old" || (dep.status === "done" && isMerged(dep))) continue;
      if (dep.parent_id === parent.id && isLanded(dep)) continue;
      if (dep.parent_id === parent.id && dep.status === "hold" && !isMerged(dep)) {
        open.push(dep);
        continue;
      }
      return null;
    }
    for (const top of open) {
      const below = unmergedAncestors(top, all);
      if (!below.every((b) => b.parent_id === parent.id && (isLanded(b) || (b.status === "hold" && !isMerged(b))))) continue;
      const ids = new Set(below.map((t) => t.id));
      if (open.every((d) => d.id === top.id || ids.has(d.id))) return top.id;
    }
    return null;
  }
  const open: Task[] = [];
  for (const id of depIds(task)) {
    const dep = byId.get(id);
    if (!dep) return null;
    if (dep.status === "old" || (dep.status === "done" && isMerged(dep))) continue;
    if (!chainReady(dep, all) && !chainPaused(dep, all)) return null;
    open.push(dep);
  }
  for (const top of open) {
    const below = unmergedAncestors(top, all);
    if (!below.every((b) => chainReady(b, all) || chainPaused(b, all))) continue;
    const ids = new Set(below.map((t) => t.id));
    if (open.every((d) => d.id === top.id || ids.has(d.id))) return top.id;
  }
  return null;
}

/** Звенья под задачей в стопке: вершина и её невлитые предки; не цепочка — пусто. */
export function chainBelow(task: Task, all: Task[]): Task[] {
  const base = chainBaseOf(task, all);
  const top = base === null ? undefined : all.find((t) => t.id === base);
  return top ? [top, ...unmergedAncestors(top, all)] : [];
}

/** Задачи (кроме черновиков, архива и влитых), стоящие в стопке над task: её ветка у них внутри. */
export function stackedOn(task: Task, all: Task[]): Task[] {
  return all.filter(
    (d) => d.id !== task.id && d.status !== "draft" && d.status !== "old" && !isMerged(d) && chainBelow(d, all).some((b) => b.id === task.id),
  );
}

/** Заметка при закрытии промежуточного звена или подзадачи большой задачи. */
export const CHAIN_LINK_NOTE = "звено цепочки: линзы и слияние — в конце цепочки, на общий дифф от основной ветки";

const CHAIN_ACTIVE: readonly TaskStatus[] = ["new", "work", "review", "hold"];

/**
 * Промежуточное звено при закрытии: если task закроется (done), над ней в стопке встанет задача в new, work,
 * review или hold. Такому звену линзы не нужны — их запустит конец цепочки на общий дифф.
 */
export function chainMiddle(task: Task, all: Task[]): boolean {
  if (!chainModeOf(task.project_id)) return false;
  // подзадача большой задачи: линзы смотрят общий дифф родителя, когда все подзадачи в его ветке
  if (epicParentOf(task, all) !== undefined) return true;
  const closed: Task = { ...task, status: "done", merged: "", lenses_pending: false };
  const sim = all.map((t) => (t.id === task.id ? closed : t));
  if (!sim.some((t) => t.id === task.id)) sim.push(closed);
  return stackedOn(closed, sim).some((d) => CHAIN_ACTIVE.includes(d.status));
}

/** Сложность для линз конца цепочки (большой задачи): наибольшая среди задачи и звеньев под ней (её подзадач). */
export function chainComplexity(task: Task, all: Task[]): Complexity {
  let best: Complexity = task.complexity ?? "normal";
  // у большой задачи — ещё и по подзадачам: линзы смотрят их общий дифф
  const under = isEpicParent(task, all) ? epicKids(task, all) : chainBelow(task, all);
  for (const t of under) {
    const c = t.complexity ?? "normal";
    if (COMPLEXITY_ORDER.indexOf(c) > COMPLEXITY_ORDER.indexOf(best)) best = c;
  }
  return best;
}

/**
 * Галочка «Безопасность» у стопки: у задачи или (у большой задачи и конца цепочки) хотя бы у одного звена под ней —
 * линза security смотрит их общий дифф.
 */
export function chainStrictSecurity(task: Task, all: Task[]): boolean {
  if (task.strict_security === true) return true;
  const under = isEpicParent(task, all) ? epicKids(task, all) : chainBelow(task, all);
  return under.some((t) => t.strict_security === true);
}

/** Scope без путей «только дописывать»: пересечение по ним не конфликт (git сводит их union-слиянием). */
function withoutAppendOnly(scope: string[], appendOnly: string[]): string[] {
  if (appendOnly.length === 0) return scope;
  return scope.filter((p) => !appendOnly.includes(p.trim()));
}

export function scopeConflict(task: Task, all: Task[], appendOnly: string[] = appendOnlyOf(task.project_id)): string | null {
  if (isFreeScope(task.scope)) return null;
  const mine = withoutAppendOnly(task.scope, appendOnly);
  const overlaps = (t: Task) => scopesOverlap(mine, withoutAppendOnly(t.scope, appendOnly));
  // задача для человека веток и файлов не держит (SPR-46)
  const others = all.filter((t) => t.id !== task.id && !isHumanTask(t));
  // задача на проверке ещё может вернуться на доработку — её файлы тоже заняты
  for (const status of ["work", "review"] as const) {
    for (const t of others) {
      if (t.status === status && overlaps(t)) return t.id;
    }
  }
  // закрытая, но не влитая задача тоже держит свои файлы. Режим цепочки: звенья стопки под задачей — нет (она
  // стартует от их ветки), и закрытые звенья над ней — нет (звено исправляют после паузы, их ветки ждут его)
  const chain = new Set(chainBelow(task, all).map((t) => t.id));
  if (chainModeOf(task.project_id)) {
    for (const t of others) {
      if (t.status === "done" && unmergedAncestors(t, all).some((a) => a.id === task.id)) chain.add(t.id);
    }
    // подзадача большой задачи стартует от ветки родителя: в ней уже сестры, влитые туда, и сам родитель
    const parent = epicParentOf(task, all);
    if (parent) {
      chain.add(parent.id);
      for (const t of others) if (t.parent_id === parent.id && isLanded(t)) chain.add(t.id);
    }
  }
  for (const t of others) {
    if (t.status === "done" && !isMerged(t) && !chain.has(t.id) && overlaps(t)) return t.id;
  }
  return null;
}

export interface DepsState {
  waiting: string[];
  unmerged: string[];
  /** Режим цепочки: зависимости на паузе (hold), от ветки которых задача стартует без ожидания. */
  paused?: string[];
  /** Режим цепочки: зависимость, от ветки которой задача стартует; невлитые и на паузе тогда не ждут. */
  chain?: string;
}

export function depsState(task: Task, all: Task[]): DepsState {
  const waiting: string[] = [];
  const unmerged: string[] = [];
  const paused: string[] = [];
  const chain = chainBaseOf(task, all);
  // подзадача большой задачи: сестра, влитая в ветку родителя, уже под ней; задача другого родителя или без
  // родителя ждёт влития в основную ветку, как без режима цепочки
  const parent = epicParentOf(task, all);
  for (const raw of task.depends_on) {
    const id = raw.trim();
    if (id === "") continue;
    const dep = all.find((t) => t.id === id);
    if (dep && dep.status === "old") continue;
    if (dep && parent && dep.parent_id === parent.id && isLanded(dep)) continue;
    if (dep && dep.status === "done") {
      if (isMerged(dep)) continue;
      unmerged.push(id);
      if (chain !== null) continue;
    }
    if (dep && dep.status === "hold" && !isMerged(dep) && chain !== null) {
      paused.push(id);
      continue;
    }
    waiting.push(id);
  }
  return {
    waiting,
    unmerged,
    ...(paused.length > 0 ? { paused } : {}),
    ...(chain !== null ? { chain } : {}),
  };
}

export function depsMessage(task: Task, state: DepsState): string | null {
  if (state.waiting.length === 0) return null;
  if (state.unmerged.length > 0) return `${task.id} ждёт слияния ${state.unmerged.join(" ")} (sheber merge)`;
  return `${task.id} ждёт: ${state.waiting.join(" ")}`;
}

/** Причина отказа взять карточку: блокирует только пустой scope; незаполненное тело — лишь предупреждение в incomplete. */
export function incompleteMessage(task: Task): string | null {
  if (!isFreeScope(task.scope) || !task.incomplete) return null;
  return `${task.id}: ${CARD_INCOMPLETE_PREFIX}: ${task.incomplete} — заполните карточку, исполнитель возьмёт задачу`;
}

export function takeBlocker(task: Task, all: Task[], appendOnly: string[] = appendOnlyOf(task.project_id)): string | null {
  if (task.status === "draft") return `${task.id} — черновик, lead ещё заполняет её`;
  if (task.status !== "new") return `${task.id} нет в new (уже взята или не существует)`;
  const human = humanTaskMessage(task);
  if (human) return human;
  const card = incompleteMessage(task);
  if (card) return card;
  const parent = parentBlocker(task, all);
  if (parent) return parent;
  const deps = depsMessage(task, depsState(task, all));
  if (deps) return deps;
  const clash = scopeConflict(task, all, appendOnly);
  if (clash) return `${task.id} пересекается по scope с ${clash} (в работе или закрыта, но не влита)`;
  return null;
}

export function pickNext(all: Task[], opts: { area?: string; appendOnly?: string[] } = {}): Task | null {
  const key = (t: Task) => `${t.priority} ${t.id}`;
  const candidates = all
    .filter((t) => t.status === "new")
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  for (const t of candidates) {
    if (opts.area && t.area !== opts.area) continue;
    // задачу для человека исполнитель не берёт никогда — даже при пустой очереди
    if (isHumanTask(t)) continue;
    if (incompleteMessage(t)) continue;
    if (parentBlocker(t, all) !== null) continue;
    if (depsState(t, all).waiting.length > 0) continue;
    if (scopeConflict(t, all, opts.appendOnly ?? appendOnlyOf(t.project_id)) !== null) continue;
    return t;
  }
  return null;
}
