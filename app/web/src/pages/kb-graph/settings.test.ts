import { beforeEach, expect, test, vi } from "vitest";
import type { GraphFullNode, ProjectGraphFull } from "@sheberhana/shared";
import { DEFAULT_DISPLAY, DEFAULT_FORCES, TOKEN_FALLBACK } from "./engine.ts";
import { buildContext, parseQuery } from "./query.ts";
import {
  BUILTIN_VIEWS,
  DEFAULT_SETTINGS,
  EMPTY_STORE,
  GROUP_COLORS,
  activeRules,
  allViews,
  collectHubs,
  graphParams,
  initialView,
  loadStore,
  moveRule,
  neededHubs,
  nodeTints,
  normalizeSettings,
  parseStore,
  presetRules,
  sameSettings,
  saveStore,
  storeKey,
  visibleGraph,
  withView,
  withoutView,
  type GraphSettings,
} from "./settings.ts";

function node(over: Partial<GraphFullNode> & Pick<GraphFullNode, "key" | "kind" | "id" | "label">): GraphFullNode {
  return { subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree: 0, ...over };
}

const s = (over: Partial<GraphSettings>): GraphSettings => ({ ...DEFAULT_SETTINGS, ...over });

const G: ProjectGraphFull = {
  nodes: [
    node({ key: "page:1", kind: "page", id: "1", label: "Что строим", degree: 1 }),
    node({ key: "task:A", kind: "task", id: "A", label: "Вход", status: "done", area: "WEB", sprint: 1, merged: "2026-11-25 10:00:00", degree: 3 }),
    node({ key: "task:B", kind: "task", id: "B", label: "Форма", status: "work", area: "WEB", sprint: 1, degree: 2 }),
    node({ key: "task:C", kind: "task", id: "C", label: "Очередь", status: "new", area: "SERVER", sprint: 2, degree: 1 }),
    node({ key: "milestone:1", kind: "milestone", id: "1", label: "Первый релиз", subtitle: "v0.1", roadmap_kind: "version", degree: 1 }),
    node({ key: "milestone:2", kind: "milestone", id: "2", label: "Вход на сайт", roadmap_kind: "milestone", degree: 3 }),
  ],
  edges: [
    { kind: "link", from: "page:1", to: "task:A" },
    { kind: "depends", from: "task:B", to: "task:A" },
    { kind: "milestone", from: "milestone:1", to: "milestone:2" },
    { kind: "milestone", from: "milestone:2", to: "task:A" },
    { kind: "milestone", from: "milestone:2", to: "task:B" },
    { kind: "milestone", from: "milestone:1", to: "task:C" },
  ],
};
const CTX = buildContext(G);
const visible = (over: Partial<Parameters<typeof visibleGraph>[1]> & { text?: string } = {}) =>
  visibleGraph(G, { query: parseQuery(over.text ?? ""), ctx: CTX, hubs: ["milestone"], merged: true, orphans: false, ...over });
const keys = (g: ProjectGraphFull) => g.nodes.map((n) => n.key);

beforeEach(() => localStorage.clear());

test("«Собрать по» → параметры запроса: виды, хабы, зависимости", () => {
  expect(graphParams(DEFAULT_SETTINGS)).toEqual({ kinds: ["page", "task", "agent", "ghost"], orphans: false });
  expect(graphParams(s({ collect: ["tasks"] }))).toEqual({ kinds: ["task"], orphans: false, deps: true });
  expect(graphParams(s({ collect: ["ideas"] }))).toEqual({ kinds: ["task"], orphans: false, hubs: ["idea", "plan"] });
  // комбинация: хабы в порядке API, независимо от порядка выбора
  expect(graphParams(s({ collect: ["files", "milestones"], orphans: true }))).toEqual({
    kinds: ["task"],
    orphans: true,
    hubs: ["milestone", "file"],
  });
  expect(graphParams(s({ collect: ["tasks", "sprints", "areas", "knowledge"], ghosts: false }))).toEqual({
    kinds: ["page", "task", "agent"],
    orphans: false,
    hubs: ["sprint", "area"],
    deps: true,
  });
  expect(graphParams(s({ collect: [] }))).toBeNull();
  expect(collectHubs(["files", "ideas"])).toEqual(["idea", "plan", "file"]);
});

test("хабы ради условий: запрос и правила групп просят вехи и каталоги", () => {
  expect(neededHubs(DEFAULT_SETTINGS)).toEqual([]);
  expect(neededHubs(s({ query: "веха:v0.1" }))).toEqual(["milestone"]);
  expect(neededHubs(s({ groups: { preset: "milestone", rules: [] } }))).toEqual(["milestone"]);
  expect(neededHubs(s({ groups: { preset: null, rules: [{ query: "путь:server/", color: "primary" }] } }))).toEqual(["file"]);
  // правила готового набора не читаются, пока он включён
  expect(neededHubs(s({ groups: { preset: "status", rules: [{ query: "путь:server/", color: "primary" }] } }))).toEqual([]);
  expect(graphParams(s({ query: "веха:v0.1" }), ["milestone"])).toEqual({
    kinds: ["page", "task", "agent", "ghost"],
    orphans: false,
    hubs: ["milestone"],
  });
});

test("видимый граф: без запроса — как пришёл", () => {
  const g = visible();
  expect(keys(g)).toEqual(keys(G));
  expect(g.edges).toHaveLength(6);
  // узлы, у которых число связей не изменилось, — те же объекты
  expect(g.nodes[1]).toBe(G.nodes[1]);
});

test("видимый граф: хабы, загруженные только ради условий, не рисуются; осиротевшие узлы уходят", () => {
  const g = visible({ hubs: [] });
  expect(keys(g)).toEqual(["page:1", "task:A", "task:B"]);
  expect(g.edges.map((e) => e.kind)).toEqual(["link", "depends"]);
  expect(g.nodes.find((n) => n.key === "task:A")!.degree).toBe(2);
  expect(keys(visible({ hubs: [], orphans: true }))).toEqual(["page:1", "task:A", "task:B", "task:C"]);
  // а условие по вехе при этом работает
  expect(keys(visible({ hubs: [], text: "веха:v0.1 -статус:done" }))).toEqual(["task:B"]);
});

test("видимый граф: «влитые» выключены — влитые задачи и их связи уходят", () => {
  const g = visible({ merged: false });
  expect(keys(g)).toEqual(["task:B", "task:C", "milestone:1", "milestone:2"]);
  expect(g.edges).toHaveLength(3);
  expect(g.nodes.find((n) => n.key === "milestone:2")!.degree).toBe(2);
});

test("видимый граф: хаб остаётся рядом с подходящим узлом — по цепочке версия → веха → задача", () => {
  expect(keys(visible({ text: "статус:work" }))).toEqual(["task:B", "milestone:1", "milestone:2"]);
  expect(keys(visible({ text: "статус:new" }))).toEqual(["task:C", "milestone:1"]);
  expect(keys(visible({ text: "статус:hold" }))).toEqual([]);
  // «не» про саму веху убирает её и её задачи
  expect(keys(visible({ text: '-веха:"вход на сайт"' }))).toEqual(["page:1", "task:C", "milestone:1"]);
});

test("готовые наборы групп: по статусу, по области, по вехе", () => {
  expect(presetRules("status", G).slice(0, 2)).toEqual([
    { query: "статус:draft", color: "status-draft" },
    { query: "статус:new", color: "status-new" },
  ]);
  expect(presetRules("area", G)).toEqual([
    { query: "область:SERVER", color: GROUP_COLORS[0] },
    { query: "область:WEB", color: GROUP_COLORS[1] },
  ]);
  // веха раньше своей версии: правило выше важнее
  expect(presetRules("milestone", G)).toEqual([
    { query: 'веха:"Вход на сайт"', color: GROUP_COLORS[0] },
    { query: "веха:v0.1", color: GROUP_COLORS[1] },
  ]);
  for (const preset of ["status", "area", "milestone"] as const) {
    for (const r of presetRules(preset, G)) expect(TOKEN_FALLBACK[r.color]).toBeTruthy();
  }
  const own = [{ query: "вход", color: "signal" }];
  expect(activeRules({ preset: null, rules: own }, G)).toBe(own);
  expect(activeRules({ preset: "area", rules: own }, G)).toHaveLength(2);
});

test("цвета групп: первое подошедшее правило; узлы без правила не красятся", () => {
  const rules = [
    { query: "статус:work", color: "warning" },
    { query: "область:WEB", color: "success" },
    { query: "", color: "signal" },
    { query: "вид:страница", color: "нет-такого" },
  ];
  expect([...nodeTints(G.nodes, rules, CTX)]).toEqual([
    ["task:A", "success"],
    ["task:B", "warning"],
  ]);
  expect([...nodeTints(G.nodes, [rules[1]!, rules[0]!], CTX)]).toEqual([
    ["task:A", "success"],
    ["task:B", "success"],
  ]);
  expect([...nodeTints(G.nodes, presetRules("milestone", G), CTX)]).toEqual([
    ["task:A", GROUP_COLORS[0]],
    ["task:B", GROUP_COLORS[0]],
    ["task:C", GROUP_COLORS[1]],
    ["milestone:1", GROUP_COLORS[1]],
    ["milestone:2", GROUP_COLORS[0]],
  ]);
  expect(nodeTints(G.nodes, [], CTX).size).toBe(0);
});

test("правила двигаются вверх и вниз", () => {
  const rules = [1, 2, 3].map((i) => ({ query: `спринт:${i}`, color: "primary" }));
  expect(moveRule(rules, 2, -1).map((r) => r.query)).toEqual(["спринт:1", "спринт:3", "спринт:2"]);
  expect(moveRule(rules, 0, 1).map((r) => r.query)).toEqual(["спринт:2", "спринт:1", "спринт:3"]);
  expect(moveRule(rules, 0, -1)).toEqual(rules);
  expect(moveRule(rules, 2, 1)).toEqual(rules);
});

test("четыре готовых вида", () => {
  expect(BUILTIN_VIEWS.map((v) => v.name)).toEqual(["Знания", "Зависимости задач", "Релизы", "Конфликты по файлам"]);
  const params = BUILTIN_VIEWS.map((v) => graphParams(v.settings, neededHubs(v.settings)));
  expect(params).toEqual([
    { kinds: ["page", "task", "agent", "ghost"], orphans: false },
    { kinds: ["task"], orphans: false, deps: true },
    { kinds: ["task"], orphans: false, hubs: ["milestone"] },
    { kinds: ["task"], orphans: false, hubs: ["file"] },
  ]);
  expect(BUILTIN_VIEWS[1]!.settings.display.arrows).toBe(true);
  expect(BUILTIN_VIEWS[3]!.settings.merged).toBe(false);
});

test("свои виды: сохранить, перезаписать, удалить; имя готового занять нельзя", () => {
  const a = withView(EMPTY_STORE, "  Мой  ", s({ query: "статус:work" }))!;
  expect(a).toEqual({ views: [{ name: "Мой", settings: s({ query: "статус:work" }) }], last: "Мой" });
  const b = withView(a, "Мой", s({ query: "статус:done" }))!;
  expect(b.views).toHaveLength(1);
  expect(b.views[0]!.settings.query).toBe("статус:done");
  expect(withView(a, "Знания", DEFAULT_SETTINGS)).toBeNull();
  expect(withView(a, "   ", DEFAULT_SETTINGS)).toBeNull();
  expect(allViews(b).map((v) => v.name)).toEqual(["Знания", "Зависимости задач", "Релизы", "Конфликты по файлам", "Мой"]);
  expect(withoutView(b, "Мой")).toEqual(EMPTY_STORE);
});

test("виды переживают перезагрузку: запись в localStorage по проекту", () => {
  const mine = s({ collect: ["milestones", "files"], forces: { ...DEFAULT_FORCES, repel: 400 } });
  saveStore(7, withView(EMPTY_STORE, "Мой", mine)!);
  expect(localStorage.getItem(storeKey(7))).toContain('"Мой"');
  const back = loadStore(7);
  expect(back.last).toBe("Мой");
  expect(back.views[0]!.settings).toEqual(mine);
  expect(sameSettings(back.views[0]!.settings, mine)).toBe(true);
  // у другого проекта — свои
  expect(loadStore(8)).toEqual(EMPTY_STORE);
});

test("набор групп вида переживает перезагрузку: по статусу, по области, по вехе, свои правила", () => {
  const own = [{ query: "область:WEB", color: "success" }];
  let store = EMPTY_STORE;
  for (const preset of ["status", "area", "milestone"] as const) {
    store = withView(store, `Набор ${preset}`, s({ groups: { preset, rules: own } }))!;
  }
  store = withView(store, "Свои", s({ groups: { preset: null, rules: own } }))!;
  saveStore(7, store);
  const back = loadStore(7);
  expect(back.views.map((v) => [v.name, v.settings.groups.preset])).toEqual([
    ["Набор status", "status"],
    ["Набор area", "area"],
    ["Набор milestone", "milestone"],
    ["Свои", null],
  ]);
  for (const v of back.views) expect(v.settings.groups.rules).toEqual(own);
  // и без хранилища: каждый набор остаётся собой
  for (const preset of ["status", "area", "milestone"] as const) {
    expect(normalizeSettings({ groups: { preset, rules: [] } }).groups).toEqual({ preset, rules: [] });
  }
});

test("хранилище недоступно: видов нет, страница не падает", () => {
  const broken = () => {
    throw new DOMException("доступ запрещён", "SecurityError");
  };
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(broken);
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(broken);
  try {
    expect(loadStore(7)).toEqual(EMPTY_STORE);
    expect(() => saveStore(7, withView(EMPTY_STORE, "Мой", DEFAULT_SETTINGS)!)).not.toThrow();
    expect(get).toHaveBeenCalled();
    expect(set).toHaveBeenCalled();
  } finally {
    get.mockRestore();
    set.mockRestore();
  }
});

test("цвет правила с именем из прототипа объекта — не цвет: правило не красит и не читается из записи", () => {
  for (const color of ["constructor", "toString", "__proto__"]) {
    expect(nodeTints(G.nodes, [{ query: "область:WEB", color }], CTX).size).toBe(0);
    expect(normalizeSettings({ groups: { preset: null, rules: [{ query: "a", color }] } }).groups.rules).toEqual([]);
  }
});

test("какой вид открыть: из адреса, иначе последний, иначе «Знания»", () => {
  const store = withView(EMPTY_STORE, "Мой", s({ query: "x" }))!;
  expect(initialView(store, "Релизы").name).toBe("Релизы");
  expect(initialView(store, null).name).toBe("Мой");
  expect(initialView(store, "Нет такого").name).toBe("Мой");
  expect(initialView(EMPTY_STORE, "Нет такого").name).toBe("Знания");
  expect(initialView({ views: [], last: "Удалённый" }, null).name).toBe("Знания");
});

test("битая запись не ломает страницу: непонятное заменяется значениями по умолчанию", () => {
  expect(parseStore("не json")).toEqual(EMPTY_STORE);
  expect(parseStore("[1]")).toEqual(EMPTY_STORE);
  expect(parseStore(null)).toEqual(EMPTY_STORE);
  const store = parseStore(
    JSON.stringify({
      last: 5,
      views: [
        { name: "Знания", settings: {} },
        { name: "", settings: {} },
        "мусор",
        {
          name: "Старый",
          settings: {
            query: 7,
            collect: ["files", "нет", "tasks"],
            groups: { preset: "цвет", rules: [{ query: "a", color: "primary" }, { query: "b", color: "розовый" }, 3] },
            display: { arrows: "да", linkWidth: 100, sizeBy: "cost" },
            forces: { repel: -5, center: "x" },
          },
        },
        { name: "Старый", settings: {} },
      ],
    }),
  );
  expect(store.last).toBeNull();
  expect(store.views.map((v) => v.name)).toEqual(["Старый"]);
  expect(store.views[0]!.settings).toEqual({
    ...DEFAULT_SETTINGS,
    collect: ["tasks", "files"],
    groups: { preset: "status", rules: [{ query: "a", color: "primary" }] },
    display: { ...DEFAULT_DISPLAY, linkWidth: 4, sizeBy: "cost" },
    forces: { ...DEFAULT_FORCES, repel: 0 },
  });
  expect(normalizeSettings(null)).toBe(DEFAULT_SETTINGS);
  expect(normalizeSettings({ groups: { preset: null, rules: [] } }).groups.preset).toBeNull();
  expect(sameSettings(DEFAULT_SETTINGS, s({ orphans: true }))).toBe(false);
});
