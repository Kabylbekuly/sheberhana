import { GraphFullNodeKindSchema, TaskStatusSchema } from "@sheberhana/shared";
import type {
  GraphFullNode as GraphNode,
  GraphFullNodeKind,
  GraphHubKind,
  ProjectGraphFull as ProjectGraph,
  TaskStatus,
} from "@sheberhana/shared";
import { STATUS_LABEL } from "../../format.ts";
import { KIND_ONE, isHub, norm } from "./model.ts";

// Строка-запрос графа: `статус:work область:WEB -спринт:41 веха:v0.3 путь:server/ вид:задача текст`.
// Условия соединяются через «и», минус перед условием — «не». Чистые функции: разбор, проверка узла, подсказки.

export type QueryKey = "status" | "area" | "sprint" | "milestone" | "path" | "kind";

/** Как ключ пишется в запросе. */
export const KEY_NAME: Record<QueryKey, string> = {
  status: "статус",
  area: "область",
  sprint: "спринт",
  milestone: "веха",
  path: "путь",
  kind: "вид",
};

const KEYS = Object.keys(KEY_NAME) as QueryKey[];

// Имя ключа приходит из ввода: ищем через Map, а не в объекте — у объекта в прототипе есть
// `constructor`, `toString`, `__proto__`, и такие слова сошли бы за известный ключ.
const KEY_BY_NAME: ReadonlyMap<string, QueryKey> = new Map(KEYS.flatMap((k): [string, QueryKey][] => [[KEY_NAME[k], k], [k, k]]));
const KEY_LIST = KEYS.map((k) => KEY_NAME[k]).join(", ");

/** Одно условие запроса. У `text` значение — кусок подписи; у остальных — уже проверенное и приведённое значение. */
export interface QueryTerm {
  key: QueryKey | "text";
  value: string;
  /** Минус перед условием: узел не должен подходить. */
  not: boolean;
}

export interface ParsedQuery {
  terms: QueryTerm[];
  /** Что в запросе не понято (неизвестный ключ, нет такого статуса): такие условия пропущены. */
  hints: string[];
}

export const EMPTY_QUERY: ParsedQuery = { terms: [], hints: [] };

const STATUSES: readonly TaskStatus[] = TaskStatusSchema.options;
const KINDS: readonly GraphFullNodeKind[] = GraphFullNodeKindSchema.options;

/** Как вид узла пишется в запросе. */
export const KIND_VALUE: Record<GraphFullNodeKind, string> = { ...KIND_ONE, ghost: "призрак" };

function statusOf(value: string): TaskStatus | null {
  const v = norm(value);
  return STATUSES.find((s) => s === v || norm(STATUS_LABEL[s]) === v) ?? null;
}

function kindOf(value: string): GraphFullNodeKind | null {
  const v = norm(value);
  if (v === "файл") return "file";
  return KINDS.find((k) => k === v || KIND_VALUE[k] === v) ?? null;
}

/** Слова запроса: по пробелам, кавычки держат пробел внутри значения (`веха:"Первый релиз"`). */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && /\s/.test(ch)) {
      if (cur !== "") out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur !== "") out.push(cur);
  return out;
}

/** Разобрать строку-запрос. Непонятные условия не ломают запрос: они пропускаются и попадают в `hints`. */
export function parseQuery(text: string): ParsedQuery {
  const terms: QueryTerm[] = [];
  const hints: string[] = [];
  for (const raw of tokenize(text)) {
    const not = raw.startsWith("-");
    const token = not ? raw.slice(1) : raw;
    if (token === "") continue;
    const colon = token.indexOf(":");
    if (colon <= 0) {
      const value = norm(token);
      if (value !== "") terms.push({ key: "text", value, not });
      continue;
    }
    const name = norm(token.slice(0, colon));
    const value = token.slice(colon + 1).trim();
    const key = KEY_BY_NAME.get(name);
    if (key === undefined) {
      hints.push(`Неизвестный ключ «${token.slice(0, colon)}». Есть: ${KEY_LIST}.`);
      continue;
    }
    if (value === "") {
      hints.push(`После «${KEY_NAME[key]}:» нужно значение.`);
      continue;
    }
    if (key === "status") {
      const s = statusOf(value);
      if (s === null) hints.push(`Нет статуса «${value}». Есть: ${STATUSES.join(", ")}.`);
      else terms.push({ key, value: s, not });
    } else if (key === "kind") {
      const k = kindOf(value);
      if (k === null) hints.push(`Нет вида «${value}». Есть: ${KINDS.map((x) => KIND_VALUE[x]).join(", ")}.`);
      else terms.push({ key, value: k, not });
    } else if (key === "sprint") {
      if (!/^\d+$/.test(value)) hints.push(`Спринт — это номер: «спринт:42», а не «${value}».`);
      else terms.push({ key, value: String(Number(value)), not });
    } else {
      terms.push({ key, value: norm(value), not });
    }
  }
  return { terms, hints };
}

/** Вехи узла: ключи (`v0.3`) сравниваются целиком, названия — по вхождению. */
interface Names {
  keys: string[];
  titles: string[];
}

/** То, чего нет в самом узле: вехи задач (с версией над вехой) и каталоги задач — из рёбер графа. */
export interface QueryContext {
  milestones: ReadonlyMap<string, Names>;
  paths: ReadonlyMap<string, readonly string[]>;
}

export const EMPTY_CONTEXT: QueryContext = { milestones: new Map(), paths: new Map() };

/** Собрать вехи и каталоги узлов по рёбрам `milestone` и `touches`. */
export function buildContext(graph: ProjectGraph): QueryContext {
  const byKey = new Map(graph.nodes.map((n) => [n.key, n]));
  const parent = new Map<string, string>();
  const direct = new Map<string, string[]>();
  const paths = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (e.kind === "milestone") {
      const to = byKey.get(e.to);
      if (to?.kind === "milestone") parent.set(e.to, e.from);
      else direct.set(e.to, [...(direct.get(e.to) ?? []), e.from]);
    } else if (e.kind === "touches") {
      const dir = byKey.get(e.to);
      if (dir) paths.set(e.from, [...(paths.get(e.from) ?? []), norm(dir.id)]);
    }
  }
  const chain = (key: string): Names => {
    const names: Names = { keys: [], titles: [] };
    const seen = new Set<string>();
    for (let k: string | undefined = key; k !== undefined && !seen.has(k); k = parent.get(k)) {
      seen.add(k);
      const n = byKey.get(k);
      if (!n) break;
      if (n.subtitle) names.keys.push(norm(n.subtitle));
      names.titles.push(norm(n.label));
    }
    return names;
  };
  const milestones = new Map<string, Names>();
  for (const n of graph.nodes) {
    if (n.kind === "milestone") milestones.set(n.key, chain(n.key));
  }
  for (const [task, items] of direct) {
    const all: Names = { keys: [], titles: [] };
    for (const m of items) {
      const names = chain(m);
      all.keys.push(...names.keys);
      all.titles.push(...names.titles);
    }
    milestones.set(task, all);
  }
  return { milestones, paths };
}

const pathHas = (dir: string, value: string) => `${dir}/`.includes(value);

/** Подходит ли узел под одно условие; `null` — условие к такому узлу не относится (статус у страницы). */
export function termMatches(n: GraphNode, t: QueryTerm, ctx: QueryContext): boolean | null {
  switch (t.key) {
    case "text":
      return norm(n.label).includes(t.value) || norm(n.id).includes(t.value) || (n.subtitle ? norm(n.subtitle).includes(t.value) : false);
    case "kind":
      return n.kind === t.value;
    case "status":
      return n.kind === "task" ? n.status === t.value : null;
    case "area":
      return n.kind === "task" || n.kind === "area" ? norm(n.area ?? "") === t.value : null;
    case "sprint":
      return n.kind === "task" || n.kind === "sprint" ? String(n.sprint ?? "") === t.value : null;
    case "milestone": {
      if (n.kind !== "task" && n.kind !== "milestone") return null;
      const names = ctx.milestones.get(n.key);
      if (!names) return false;
      return names.keys.includes(t.value) || names.titles.some((s) => s.includes(t.value));
    }
    case "path": {
      if (n.kind === "file") return pathHas(norm(n.id), t.value);
      if (n.kind !== "task") return null;
      return (ctx.paths.get(n.key) ?? []).some((d) => pathHas(d, t.value));
    }
  }
}

/**
 * Подходит ли узел под запрос. `maybe` — хаб, к которому часть условий не относится (`статус:work` и веха):
 * он остаётся на графе, только если рядом остался подходящий узел.
 */
export function matchNode(n: GraphNode, q: ParsedQuery, ctx: QueryContext): "yes" | "no" | "maybe" {
  let maybe = false;
  for (const t of q.terms) {
    const r = termMatches(n, t, ctx);
    if (r === null) {
      if (t.not) continue;
      if (!isHub(n.kind)) return "no";
      maybe = true;
    } else if (r === t.not) return "no";
  }
  return maybe ? "maybe" : "yes";
}

/** Какие хабы нужны запросу, чтобы его можно было проверить: вехи — для `веха:`, каталоги — для `путь:`. */
export function queryHubs(q: ParsedQuery): GraphHubKind[] {
  const hubs: GraphHubKind[] = [];
  if (q.terms.some((t) => t.key === "milestone")) hubs.push("milestone");
  if (q.terms.some((t) => t.key === "path")) hubs.push("file");
  return hubs;
}

/** Значения для подсказок: что встречается в графе проекта. */
export interface QueryVocab {
  areas: string[];
  sprints: number[];
  milestones: string[];
  paths: string[];
}

export const EMPTY_VOCAB: QueryVocab = { areas: [], sprints: [], milestones: [], paths: [] };

/** Собрать значения подсказок из графа: области и спринты задач, вехи и каталоги — если они загружены. */
export function buildVocab(graph: ProjectGraph): QueryVocab {
  const areas = new Set<string>();
  const sprints = new Set<number>();
  const milestones = new Set<string>();
  const paths = new Set<string>();
  for (const n of graph.nodes) {
    if (n.kind === "task" || n.kind === "area") {
      if (n.area) areas.add(n.area);
    }
    if ((n.kind === "task" || n.kind === "sprint") && typeof n.sprint === "number") sprints.add(n.sprint);
    if (n.kind === "milestone") milestones.add(n.subtitle || n.label);
    if (n.kind === "file") paths.add(`${n.id}/`);
  }
  return {
    areas: [...areas].sort((a, b) => a.localeCompare(b, "ru")),
    sprints: [...sprints].sort((a, b) => b - a),
    milestones: [...milestones],
    paths: [...paths].sort(),
  };
}

/** Значение в запросе: с пробелом — в кавычках. */
export function quoteValue(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

export interface Suggestion {
  /** Что показать на кнопке. */
  label: string;
  /** Запрос целиком после выбора подсказки. */
  text: string;
}

const MAX_SUGGESTIONS = 8;

/**
 * Подсказки к последнему слову запроса: пока нет двоеточия — ключи (`статус:`), после — значения ключа.
 * Пустая строка — все ключи.
 */
export function suggestQuery(text: string, vocab: QueryVocab = EMPTY_VOCAB): Suggestion[] {
  const quotes = (text.match(/"/g) ?? []).length;
  if (quotes % 2 === 1) return [];
  const cut = text.search(/\S*$/);
  const head = text.slice(0, cut);
  const last = text.slice(cut);
  const not = last.startsWith("-") ? "-" : "";
  const token = not ? last.slice(1) : last;
  const colon = token.indexOf(":");
  if (colon < 0) {
    const start = norm(token);
    return KEYS.filter((k) => KEY_NAME[k].startsWith(start) || k.startsWith(start)).map((k) => ({
      label: `${not}${KEY_NAME[k]}:`,
      text: `${head}${not}${KEY_NAME[k]}:`,
    }));
  }
  const key = KEY_BY_NAME.get(norm(token.slice(0, colon)));
  if (key === undefined) return [];
  const start = norm(token.slice(colon + 1));
  let values: string[];
  switch (key) {
    case "status":
      values = [...STATUSES];
      break;
    case "kind":
      values = KINDS.map((k) => KIND_VALUE[k]);
      break;
    case "area":
      values = vocab.areas;
      break;
    case "sprint":
      values = vocab.sprints.map(String);
      break;
    case "milestone":
      values = vocab.milestones;
      break;
    case "path":
      values = vocab.paths;
      break;
  }
  return values
    .filter((v) => norm(v).startsWith(start) && norm(v) !== start)
    .slice(0, MAX_SUGGESTIONS)
    .map((v) => {
      const term = `${not}${KEY_NAME[key]}:${quoteValue(v)}`;
      return { label: term, text: `${head}${term} ` };
    });
}
