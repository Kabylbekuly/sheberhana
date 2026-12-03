import { afterEach, expect, test, vi } from "vitest";
import * as api from "./kb.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import {
  kbPage,
  kbProposalView,
  kbQuestion,
  kbSearchResult,
  kbTree,
  kbTreeItem,
  kbVersion,
  plan,
} from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const GRAPH = {
  nodes: [
    { key: "page:3", kind: "page", id: "3", label: "Что строим", subtitle: null, status: null, page_kind: "overview",
      link_kind: null, with_links: false, degree: 1 },
    { key: "ghost:page:нет", kind: "ghost", id: "нет", label: "нет", subtitle: null, status: null, page_kind: null,
      link_kind: "page", with_links: false, degree: 1 },
  ],
  edges: [{ kind: "link", from: "page:3", to: "ghost:page:нет" }],
};

/** Ответ с узлами-хабами и рёбрами связей (`hubs`, `deps`). */
const GRAPH_FULL = {
  nodes: [
    { key: "task:SPR-1-WEB-A", kind: "task", id: "SPR-1-WEB-A", label: "Кнопка", subtitle: null, status: "work", page_kind: null,
      link_kind: null, with_links: false, degree: 2, area: "WEB", sprint: 1, created: "2026-11-20 09:00:00", merged: null,
      cost: 1.5, roadmap_kind: null },
    { key: "milestone:4", kind: "milestone", id: "4", label: "Первый релиз", subtitle: "v0.1", status: null, page_kind: null,
      link_kind: null, with_links: false, degree: 1, roadmap_kind: "version" },
    { key: "file:app/web", kind: "file", id: "app/web", label: "app/web", subtitle: null, status: null, page_kind: null,
      link_kind: null, with_links: false, degree: 1 },
  ],
  edges: [
    { kind: "milestone", from: "milestone:4", to: "task:SPR-1-WEB-A" },
    { kind: "touches", from: "task:SPR-1-WEB-A", to: "file:app/web" },
  ],
};

function decided(status: "accepted" | "rejected") {
  const { current: _c, diff: _d, stale: _s, ...proposal } = kbProposalView();
  return { ...proposal, status, decided: "2026-11-21 09:00:00" };
}

checkCases([
  ["getKbTree", () => api.getKbTree(1), "GET", `${P}/kb`, undefined, kbTree()],
  ["getKbTrash", () => api.getKbTrash(1), "GET", `${P}/kb/trash`, undefined, [kbTreeItem({ deleted: "2026-11-21 09:00:00" })]],
  ["searchKb", () => api.searchKb(1, "план а"), "GET", `${P}/kb/search?q=%D0%BF%D0%BB%D0%B0%D0%BD%20%D0%B0`, undefined,
    [kbSearchResult()]],
  ["createKbStarter", () => api.createKbStarter(1), "POST", `${P}/kb/starter`, {}, [kbPage()]],
  ["createKbPage", () => api.createKbPage(1, { title: "Новая", kind: "free", parent_id: 3 }), "POST", `${P}/kb/pages`,
    { title: "Новая", kind: "free", parent_id: 3 }, kbPage({ title: "Новая", kind: "free", parent_id: 3 })],
  ["getKbPage", () => api.getKbPage(1, 3), "GET", `${P}/kb/pages/3`, undefined, { ...kbPage(), links: [], backlinks: [] }],
  ["getTaskLinks", () => api.getTaskLinks(1, "SPR-1-WEB-A"), "GET", `${P}/tasks/SPR-1-WEB-A/links`, undefined,
    { links: [{ kind: "page", target: "Решения", label: null, to_id: "5", title: "Решения", status: null, subtitle: null }],
      backlinks: [{ from_kind: "task", from_id: "SPR-2-WEB-B", title: "Вторая", status: "work", context: "см. [[SPR-1-WEB-A]]" }] }],
  ["updateKbPage", () => api.updateKbPage(1, 3, { body: "Текст", base_version: 2 }), "PATCH", `${P}/kb/pages/3`,
    { body: "Текст", base_version: 2 }, kbPage({ body: "Текст", version: 3 })],
  ["deleteKbPage", () => api.deleteKbPage(1, 3), "DELETE", `${P}/kb/pages/3`, undefined,
    kbPage({ deleted: "2026-11-21 09:00:00" })],
  ["restoreKbPage", () => api.restoreKbPage(1, 3), "POST", `${P}/kb/pages/3/restore`, {}, kbPage()],
  ["listKbVersions", () => api.listKbVersions(1, 3), "GET", `${P}/kb/pages/3/versions`, undefined,
    [{ ...kbVersion(), body: undefined }].map(({ body: _b, ...v }) => v)],
  ["getKbVersion", () => api.getKbVersion(1, 3, 1), "GET", `${P}/kb/pages/3/versions/1`, undefined, kbVersion()],
  ["revertKbPage", () => api.revertKbPage(1, 3, 1), "POST", `${P}/kb/pages/3/versions/1/revert`, {}, kbPage({ version: 3 })],
  ["listKbQuestions", () => api.listKbQuestions(1), "GET", `${P}/kb/questions`, undefined, [kbQuestion()]],
  ["listKbQuestions статус", () => api.listKbQuestions(1, "open"), "GET", `${P}/kb/questions?status=open`, undefined,
    [kbQuestion()]],
  ["createKbQuestion", () => api.createKbQuestion(1, { text: "Нужен ли вход?", page_id: 3 }), "POST", `${P}/kb/questions`,
    { text: "Нужен ли вход?", page_id: 3 }, kbQuestion()],
  ["answerKbQuestion", () => api.answerKbQuestion(1, 7, { answer: "Да" }), "POST", `${P}/kb/questions/7/answer`,
    { answer: "Да" }, kbQuestion({ status: "answered", answer: "Да", answered_by: "owner", answered: "2026-11-21 09:00:00" })],
  ["listPlanKbProposals", () => api.listPlanKbProposals(1, 5), "GET", `${P}/plans/5/kb`, undefined, [kbProposalView()]],
  ["acceptKbProposal", () => api.acceptKbProposal(1, 11), "POST", `${P}/kb/proposals/11/accept`, {},
    { proposal: decided("accepted"), page: kbPage() }],
  ["rejectKbProposal", () => api.rejectKbProposal(1, 11), "POST", `${P}/kb/proposals/11/reject`, {},
    { proposal: decided("rejected"), page: null }],
  ["draftKb", () => api.draftKb(1, { idea: "Трекер" }), "POST", `${P}/kb/draft`, { idea: "Трекер" },
    plan({ kind: "kb_draft", status: "running" })],
  ["fillKb", () => api.fillKb(1, { sections: ["api", "web"], budget_usd: 2 }), "POST", `${P}/kb/fill`,
    { sections: ["api", "web"], budget_usd: 2 }, plan({ kind: "kb_fill", status: "running" })],
  ["estimateKbFill", () => api.estimateKbFill(1, { sections: ["api", "web"], model: "m" }), "GET",
    `${P}/kb/fill/estimate?sections=api,web&model=m`, undefined,
    { engine: "claude", model: "m", sections: 2, per_section_usd: 0.5, total_usd: 1, source: "catalog", default_budget_usd: null }],
  ["acceptAllKbProposals", () => api.acceptAllKbProposals(1, 5), "POST", `${P}/kb/proposals/accept-all`, { plan_id: 5 },
    { accepted: [], failed: [] }],
  ["getGraph", () => api.getGraph(1), "GET", `${P}/graph`, undefined, GRAPH],
  ["getGraph виды и несвязанные", () => api.getGraph(1, { kinds: ["page", "ghost"], orphans: true }), "GET",
    `${P}/graph?kinds=page,ghost&orphans=1`, undefined, GRAPH],
  ["getGraph хабы и зависимости", () => api.getGraph(1, { kinds: ["task"], hubs: ["milestone", "file"], deps: true }), "GET",
    `${P}/graph?kinds=task&hubs=milestone,file&deps=1`, undefined, GRAPH_FULL],
  ["getGraph пустой список хабов не уходит в запрос", () => api.getGraph(1, { hubs: [], deps: false }), "GET",
    `${P}/graph`, undefined, GRAPH],
]);

test("ключи запросов базы знаний", () => {
  expect(qk.kb(1)).toEqual(["kb", 1]);
  expect(qk.kbTree(1)).toEqual(["kb", 1, "tree"]);
  expect(qk.kbTrash(1)).toEqual(["kb", 1, "trash"]);
  expect(qk.kbPage(1, 3)).toEqual(["kb", 1, "page", 3]);
  expect(qk.kbVersions(1, 3)).toEqual(["kb", 1, "page", 3, "versions"]);
  expect(qk.kbVersion(1, 3, 2)).toEqual(["kb", 1, "page", 3, "versions", 2]);
  expect(qk.kbSearch(1, "x")).toEqual(["kb", 1, "search", "x"]);
  expect(qk.kbQuestions(1)).toEqual(["kb", 1, "questions"]);
  expect(qk.planKb(1, 5)).toEqual(["plans", 1, 5, "kb"]);
  expect(qk.planKb(1, 5).slice(0, 2)).toEqual(qk.plans(1));
  expect(qk.graph(1, { orphans: true })).toEqual(["kb", 1, "graph", { orphans: true }]);
  expect(qk.graph(1).slice(0, 2)).toEqual(qk.kb(1));
});

test("getGraph: ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/projects/1/graph": { nodes: [{ key: "page:1", kind: "лист" }], edges: [] } });
  await expect(api.getGraph(1)).rejects.toThrow();
});
