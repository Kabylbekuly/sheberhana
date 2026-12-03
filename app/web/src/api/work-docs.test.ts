import { afterEach, expect, test, vi } from "vitest";
import type {
  DocChooseResult,
  DocEntry,
  DocLink,
  DocMargin,
  DocSuggestResult,
  DocVariant,
  WorkDoc,
  WorkDocListItem,
} from "@sheberhana/shared";
import * as api from "./work-docs.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { kbPage } from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const T0 = "2026-12-02 10:00:00";

const DOC: WorkDoc = {
  id: 5,
  project_id: 1,
  title: "План релиза",
  body: "Добавить кнопку сохранения",
  version: 2,
  updated: T0,
  updated_by: "owner",
  updated_by_name: "Владелец",
};

const LIST_ITEM: WorkDocListItem = {
  id: 1,
  project_id: 1,
  title: "Входящие",
  version: 1,
  updated: T0,
  updated_by: "owner",
  updated_by_name: "Владелец",
  links: 3,
  excerpt: "Реализовать экспорт",
  tasks: { total: 2, work: 1, done: 1 },
};

const VARIANT: DocVariant = {
  kind: "task",
  title: "Кнопка сохранения",
  summary: "Добавить кнопку на страницу документа",
  area: "WEB",
  priority: "P1",
  estimate_min: 20,
  tasks: 1,
};

const LINK: DocLink = {
  id: 12,
  project_id: 1,
  page_id: 5,
  anchor: "SPR-54-WEB-BTN",
  kind: "task",
  status: "created",
  plan_id: 7,
  task_id: "SPR-54-WEB-BTN",
  author: "owner",
  author_name: "Владелец",
  excerpt: "Добавить кнопку сохранения",
  variant: VARIANT,
  error: null,
  created: T0,
  updated: T0,
};

const MARGIN: DocMargin = {
  links: [
    {
      ...LINK,
      task: { id: "SPR-54-WEB-BTN", title: "Кнопка сохранения", status: "work", owner: "auto-1" },
    },
    {
      ...LINK,
      id: 13,
      anchor: "link-13",
      status: "queued",
      plan_id: null,
      task_id: null,
      task: null,
    },
  ],
};

const SUGGEST: DocSuggestResult = {
  variants: [
    VARIANT,
    { kind: "clarify", title: "Уточнить", summary: "Нужно уточнение", question: "Где разместить кнопку?" },
  ],
  run_id: 42,
};

const CHOOSE: DocChooseResult = {
  link: { ...LINK, id: 14, anchor: "link-14", status: "queued", plan_id: null, task_id: null },
  anchor: "link-14",
};

checkCases([
  ["listWorkDocs", () => api.listWorkDocs(1), "GET", `${P}/docs`, undefined, [LIST_ITEM]],
  ["createWorkDoc", () => api.createWorkDoc(1, { title: "План релиза" }), "POST", `${P}/docs`, { title: "План релиза" }, DOC],
  ["getWorkDoc", () => api.getWorkDoc(1, 5), "GET", `${P}/docs/5`, undefined, DOC],
  [
    "saveWorkDoc",
    () => api.saveWorkDoc(1, 5, { body: "Новый текст", base_version: 2, title: "План v2" }),
    "PUT",
    `${P}/docs/5`,
    { body: "Новый текст", base_version: 2, title: "План v2" },
    { ...DOC, body: "Новый текст", title: "План v2", version: 3 },
  ],
  ["getDocMargin", () => api.getDocMargin(1, 5), "GET", `${P}/docs/5/margin`, undefined, MARGIN],
  [
    "suggestDoc",
    () => api.suggestDoc(1, 5, { text: "Добавить кнопку", before: "Контекст" }),
    "POST",
    `${P}/docs/5/suggest`,
    { text: "Добавить кнопку", before: "Контекст" },
    SUGGEST,
  ],
  [
    "chooseDocVariant",
    () => api.chooseDocVariant(1, 5, { text: "Добавить кнопку", variant: VARIANT }),
    "POST",
    `${P}/docs/5/choose`,
    { text: "Добавить кнопку", variant: VARIANT },
    CHOOSE,
  ],
]);

const ENTRY: DocEntry = {
  id: 7,
  project_id: 1,
  parent_id: null,
  title: "Архитектура",
  view: "page",
  kind: "free",
  position: 0,
  version: 3,
  updated: T0,
  updated_by: "owner",
  updated_by_name: "Владелец",
  excerpt: "",
  links: 0,
  tasks: { total: 0, work: 0, done: 0 },
};

const TRASHED = kbPage({ id: 5, title: "План релиза", kind: "free", deleted: T0 });

test("listDocEntries и deleteWorkDoc", async () => {
  const { calls } = mockApi({
    "GET /api/projects/1/docs/entries": [ENTRY],
    "DELETE /api/projects/1/docs/5": TRASHED,
  });
  expect(await api.listDocEntries(1)).toEqual([ENTRY]);
  expect((await api.deleteWorkDoc(1, 5)).id).toBe(5);
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/projects/1/docs/entries", "DELETE /api/projects/1/docs/5"]);
  expect(qk.docEntries(1).slice(0, 2)).toEqual(["kb", 1]);
});

test("ключи запросов документов", () => {
  expect(qk.workDocs(1)).toEqual(["docs", 1]);
  expect(qk.workDoc(1, 5)).toEqual(["docs", 1, 5]);
  expect(qk.docMargin(1, 5)).toEqual(["docs", 1, 5, "margin"]);
  expect(qk.workDoc(1, 5).slice(0, 2)).toEqual(qk.workDocs(1));
  expect(qk.docMargin(1, 5).slice(0, 3)).toEqual(qk.workDoc(1, 5));
});

test("ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/projects/1/docs": [{ id: 1, title: "Без полей" }] });
  await expect(api.listWorkDocs(1)).rejects.toThrow();
});
