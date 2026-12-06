import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import type { DocEntry } from "@sheberhana/shared";
import { setLanguageForTests } from "@/i18n";
import { mockApi, renderAt } from "../../../test/helpers.tsx";
import { project } from "../../../test/fixtures.ts";

// Пробный тест английского интерфейса (SPR-70-WEB-I18N_KB_DOCS): список документов по-английски.
// Заголовок шапки и пункт меню считаются при загрузке модуля (язык выбран до первого рендера),
// поэтому здесь проверяется то, что страница рисует при показе.

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECT = project({ id: 1, name: "alpha" });
const T0 = "2026-12-02 10:00:00";

function entry(over: Partial<DocEntry> = {}): DocEntry {
  return {
    id: 1,
    project_id: 1,
    parent_id: null,
    view: "doc",
    kind: "free",
    position: 0,
    title: "Входящие",
    version: 1,
    updated: T0,
    updated_by: "owner",
    updated_by_name: "",
    links: 0,
    excerpt: "",
    tasks: { total: 0, work: 0, done: 0 },
    ...over,
  };
}

beforeEach(async () => {
  localStorage.clear();
  await setLanguageForTests("en");
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

test("список документов по-английски: кнопка, подсказка, плашки вида и задачи из текста", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [PROJECT],
    "GET /api/projects/1/docs/entries": [
      entry({ id: 1 }),
      entry({ id: 5, title: "Release plan", excerpt: "Ship it", tasks: { total: 3, work: 1, done: 2 } }),
      entry({ id: 7, title: "Architecture", view: "page", kind: "overview", excerpt: "How it works" }),
    ],
  });
  renderAt("/p/1/docs");

  const list = await screen.findByRole("list", { name: "Documents" });
  expect(screen.getByText(/the tech lead will suggest a task from it/)).toBeTruthy();
  expect(screen.getByRole("form", { name: "New document" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "New document" })).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "New document name" }).getAttribute("placeholder")).toBe(
    "New document: type a name and press Enter",
  );
  expect(screen.getByRole("link", { name: "Trash" }).getAttribute("href")).toBe("/p/1/kb/trash");

  const byId = (id: number) => list.querySelector(`[data-doc-id="${id}"]`) as HTMLElement;
  expect(byId(1).querySelector("[data-part=view]")!.textContent).toBe("Document");
  expect(byId(1).querySelector("[data-part=excerpt]")!.textContent).toBe("empty so far");
  expect(byId(5).querySelector("[data-part=doc-tasks]")!.textContent).toBe("tasks from the text: 3 · in progress 1 · done 2");
  expect(byId(7).querySelector("[data-part=view]")!.textContent).toBe("Knowledge base · What we're building");
  expect(within(byId(5)).getByRole("button", { name: "Move to trash: Release plan" }).textContent).toBe("Move to trash");
  // на странице списка не осталось русских подписей интерфейса (название «Входящие» — данные)
  expect(list.textContent!.replace("Входящие", "")).not.toMatch(/[А-Яа-яЁё]/);
});

test("пустой список по-английски: «No documents yet»", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [PROJECT],
    "GET /api/projects/1/docs/entries": [],
  });
  renderAt("/p/1/docs");

  expect(await screen.findByText("No documents yet")).toBeTruthy();
  expect(screen.getByText("Type a name in the line above — the document opens and you can write.")).toBeTruthy();
});
