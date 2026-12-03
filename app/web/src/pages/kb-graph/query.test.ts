import { expect, test } from "vitest";
import type { GraphFullNode, ProjectGraphFull } from "@sheberhana/shared";
import {
  buildContext,
  buildVocab,
  matchNode,
  parseQuery,
  queryHubs,
  suggestQuery,
  termMatches,
  tokenize,
} from "./query.ts";

function node(over: Partial<GraphFullNode> & Pick<GraphFullNode, "key" | "kind" | "id" | "label">): GraphFullNode {
  return { subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree: 0, ...over };
}

const G: ProjectGraphFull = {
  nodes: [
    node({ key: "page:1", kind: "page", id: "1", label: "Что строим" }),
    node({ key: "task:A", kind: "task", id: "SPR-41-WEB-A", label: "Ёлка на главной", status: "work", area: "WEB", sprint: 41 }),
    node({ key: "task:B", kind: "task", id: "SPR-42-SERVER-B", label: "Очередь", status: "done", area: "SERVER", sprint: 42 }),
    node({ key: "task:C", kind: "task", id: "SPR-42-WEB-C", label: "Кнопка", status: "work", area: "WEB", sprint: 42 }),
    node({ key: "milestone:1", kind: "milestone", id: "1", label: "Сам себя строит", subtitle: "v0.3", roadmap_kind: "version" }),
    node({ key: "milestone:2", kind: "milestone", id: "2", label: "Граф проекта", roadmap_kind: "milestone" }),
    node({ key: "milestone:3", kind: "milestone", id: "3", label: "Первый релиз", subtitle: "v0.1", roadmap_kind: "version" }),
    node({ key: "file:app/server", kind: "file", id: "app/server", label: "app/server" }),
    node({ key: "file:app/web/src", kind: "file", id: "app/web/src", label: "app/web/src" }),
    node({ key: "sprint:42", kind: "sprint", id: "42", label: "Спринт 42", sprint: 42 }),
    node({ key: "area:WEB", kind: "area", id: "WEB", label: "WEB", area: "WEB" }),
  ],
  edges: [
    { kind: "milestone", from: "milestone:1", to: "milestone:2" },
    { kind: "milestone", from: "milestone:2", to: "task:A" },
    { kind: "milestone", from: "milestone:3", to: "task:B" },
    { kind: "touches", from: "task:B", to: "file:app/server" },
    { kind: "touches", from: "task:C", to: "file:app/web/src" },
    { kind: "in_sprint", from: "sprint:42", to: "task:C" },
  ],
};
const CTX = buildContext(G);
const keys = (text: string) => {
  const q = parseQuery(text);
  return G.nodes.filter((n) => matchNode(n, q, CTX) === "yes").map((n) => n.key);
};

test("разбор: ключи по-русски и по-английски, значения приводятся", () => {
  expect(parseQuery("статус:work область:WEB спринт:042 веха:V0.3 путь:Server/ вид:задача").terms).toEqual([
    { key: "status", value: "work", not: false },
    { key: "area", value: "web", not: false },
    { key: "sprint", value: "42", not: false },
    { key: "milestone", value: "v0.3", not: false },
    { key: "path", value: "server/", not: false },
    { key: "kind", value: "task", not: false },
  ]);
  expect(parseQuery("status:done kind:page").terms.map((t) => `${t.key}=${t.value}`)).toEqual(["status=done", "kind=page"]);
  // статус и вид можно назвать словами с экрана
  expect(parseQuery('статус:"В работе" вид:файл').terms.map((t) => t.value)).toEqual(["work", "file"]);
  expect(parseQuery("   ").terms).toEqual([]);
});

test("разбор: минус — «не», свободный текст, кавычки держат пробел", () => {
  expect(parseQuery("-статус:done Ёлка -черновик").terms).toEqual([
    { key: "status", value: "done", not: true },
    { key: "text", value: "елка", not: false },
    { key: "text", value: "черновик", not: true },
  ]);
  expect(tokenize('веха:"Первый релиз"  -область:WEB')).toEqual(["веха:Первый релиз", "-область:WEB"]);
  expect(parseQuery('веха:"Первый релиз"').terms).toEqual([{ key: "milestone", value: "первый релиз", not: false }]);
  expect(parseQuery("- -").terms).toEqual([]);
});

test("разбор: неизвестный ключ и плохое значение — подсказка, условие пропущено", () => {
  const q = parseQuery("автор:вася статус:work");
  expect(q.terms).toEqual([{ key: "status", value: "work", not: false }]);
  expect(q.hints).toEqual(["Неизвестный ключ «автор». Есть: статус, область, спринт, веха, путь, вид."]);
  expect(parseQuery("статус:летит").hints[0]).toContain("Нет статуса «летит». Есть: draft, new");
  expect(parseQuery("спринт:сорок").hints[0]).toContain("Спринт — это номер");
  expect(parseQuery("вид:дом").hints[0]).toContain("Нет вида «дом». Есть: страница, задача, агент, призрак");
  expect(parseQuery("область:").hints).toEqual(["После «область:» нужно значение."]);
  expect(parseQuery("статус:work").hints).toEqual([]);
});

test("слова из прототипа объекта — не ключи: подсказка «неизвестный ключ», подсказки значений не падают", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    const q = parseQuery(`${name}:x статус:work`);
    expect(q.terms).toEqual([{ key: "status", value: "work", not: false }]);
    expect(q.hints).toEqual([`Неизвестный ключ «${name}». Есть: статус, область, спринт, веха, путь, вид.`]);
    expect(suggestQuery(`${name}:`)).toEqual([]);
    expect(suggestQuery(`-${name}:x`, buildVocab(G))).toEqual([]);
  }
});

test("условия соединяются через «и»; условие, которое к узлу не относится, не пропускает его", () => {
  expect(keys("статус:work")).toEqual(["task:A", "task:C"]);
  expect(keys("статус:work спринт:42")).toEqual(["task:C"]);
  expect(keys("область:web")).toEqual(["task:A", "task:C", "area:WEB"]);
  expect(keys("спринт:42 -статус:done")).toEqual(["task:C", "sprint:42"]);
  expect(keys("вид:страница")).toEqual(["page:1"]);
  expect(keys("елка")).toEqual(["task:A"]);
  expect(keys("spr-42 -очередь")).toEqual(["task:C"]);
});

test("«не»: узлы, к которым условие не относится, остаются", () => {
  expect(keys("-статус:work -вид:веха -вид:каталог -вид:спринт -вид:область")).toEqual(["page:1", "task:B"]);
  expect(keys("-область:WEB вид:задача")).toEqual(["task:B"]);
});

test("веха: по ключу целиком или по названию; задача вехи подходит и под её версию", () => {
  expect(keys("веха:v0.3")).toEqual(["task:A", "milestone:1", "milestone:2"]);
  expect(keys("веха:граф")).toEqual(["task:A", "milestone:2"]);
  expect(keys('веха:"первый релиз"')).toEqual(["task:B", "milestone:3"]);
  // ключ сравнивается целиком: v0.1 — не v0
  expect(keys("веха:v0")).toEqual([]);
  expect(keys("-веха:v0.3 вид:задача")).toEqual(["task:B", "task:C"]);
});

test("путь: каталоги задачи из рёбер touches", () => {
  expect(keys("путь:server/")).toEqual(["task:B", "file:app/server"]);
  expect(keys("путь:app/web")).toEqual(["task:C", "file:app/web/src"]);
  expect(keys("путь:src/")).toEqual(["task:C", "file:app/web/src"]);
  expect(keys("путь:docs/")).toEqual([]);
});

test("хаб, к которому условие не относится, — «под вопросом»; страница — нет", () => {
  const q = parseQuery("статус:work");
  expect(matchNode(G.nodes[4]!, q, CTX)).toBe("maybe");
  expect(matchNode(G.nodes[0]!, q, CTX)).toBe("no");
  expect(termMatches(G.nodes[0]!, q.terms[0]!, CTX)).toBeNull();
  expect(matchNode(G.nodes[0]!, parseQuery(""), CTX)).toBe("yes");
  // явное «не» про сам хаб убирает его
  expect(matchNode(G.nodes[4]!, parseQuery("-веха:v0.3"), CTX)).toBe("no");
});

test("какие хабы нужны запросу", () => {
  expect(queryHubs(parseQuery("статус:work текст"))).toEqual([]);
  expect(queryHubs(parseQuery("-веха:v0.3 путь:server/"))).toEqual(["milestone", "file"]);
});

test("подсказки: ключи, пока нет двоеточия; после — значения из графа", () => {
  expect(suggestQuery("").map((s) => s.label)).toEqual(["статус:", "область:", "спринт:", "веха:", "путь:", "вид:"]);
  expect(suggestQuery("статус:work с")).toEqual([
    { label: "статус:", text: "статус:work статус:" },
    { label: "спринт:", text: "статус:work спринт:" },
  ]);
  expect(suggestQuery("-об")).toEqual([{ label: "-область:", text: "-область:" }]);
  // ключ можно начать и латиницей: подсказка — русское имя
  expect(suggestQuery("stat")).toEqual([{ label: "статус:", text: "статус:" }]);
  expect(suggestQuery("вид:задача -mil")).toEqual([{ label: "-веха:", text: "вид:задача -веха:" }]);
  expect(suggestQuery("status:w")).toEqual([{ label: "статус:work", text: "статус:work " }]);
  const vocab = buildVocab(G);
  expect(vocab).toEqual({
    areas: ["SERVER", "WEB"],
    sprints: [42, 41],
    milestones: ["v0.3", "Граф проекта", "v0.1"],
    paths: ["app/server/", "app/web/src/"],
  });
  expect(suggestQuery("статус:w", vocab)).toEqual([{ label: "статус:work", text: "статус:work " }]);
  expect(suggestQuery("вид:задача -область:", vocab).map((s) => s.text)).toEqual([
    "вид:задача -область:SERVER ",
    "вид:задача -область:WEB ",
  ]);
  expect(suggestQuery("веха:г", vocab)).toEqual([{ label: 'веха:"Граф проекта"', text: 'веха:"Граф проекта" ' }]);
  expect(suggestQuery("спринт:4", vocab).map((s) => s.label)).toEqual(["спринт:42", "спринт:41"]);
  // значение дописано — подсказывать нечего; неизвестный ключ и открытая кавычка — тоже
  expect(suggestQuery("статус:work", vocab)).toEqual([]);
  expect(suggestQuery("автор:", vocab)).toEqual([]);
  expect(suggestQuery('веха:"Граф п', vocab)).toEqual([]);
});
