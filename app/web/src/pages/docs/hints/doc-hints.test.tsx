import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeSocket, mockApi, renderAt, sent, json } from "../../../test/helpers.tsx";
import { project } from "../../../test/fixtures.ts";

vi.mock("@/components/app", async (original) => ({ ...await original<object>(), isMac: () => mac }));
let mac = true;
const DOC = "/api/projects/1/docs/5";
const BODY = "Первый абзац\n\nВторой абзац";
function setup(body = BODY, viewer = false) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/docs": [],
    [`GET ${DOC}`]: { id: 5, project_id: 1, title: "План", body, version: 2, updated: "2026-12-02 10:00:00", updated_by: "owner", updated_by_name: "Владелец" },
    [`GET ${DOC}/margin`]: { links: [] },
    "GET /api/projects/1/tasks": [], "GET /api/tasks": [], "GET /api/projects/1/runners": [],
    [`POST ${DOC}/suggest`]: { variants: [], run_id: 3 },
    ...(viewer ? {
      "GET /api/health": () => json({ error: "forbidden" }, 403),
      "GET /api/me": { actor: { kind: "user", user_id: 2, name: "Аня" },
        user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", created: "2026-12-02 10:00:00", disabled: false, is_owner: false },
        projects: [{ id: 1, name: "alpha", role: "viewer" }] },
    } : {}),
  });
}
const hint = () => document.querySelector('[data-slot="doc-hint"]');
async function open() {
  renderAt("/p/1/docs/5");
  return await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Текст документа" });
}
beforeEach(() => { localStorage.clear(); FakeSocket.reset(); mac = true; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); FakeSocket.reset(); });

test.each([true, false])("пустой документ и платформенная клавиша: Mac=%s", async (isMac) => {
  mac = isMac;
  setup("  \n ");
  const box = await open();
  expect(hint()?.textContent).toContain(`${isMac ? "⌘K" : "Ctrl+K"} — техлид предложит задачу`);
  expect(hint()?.textContent).toContain("поставьте курсор в абзац или выделите текст");
  expect(document.getElementById(box.getAttribute("aria-describedby")!)?.textContent).toContain("техлид предложит задачу");
});

test("пауза показывает подсказку; ввод, уход фокуса и открытая панель скрывают", async () => {
  setup();
  const box = await open();
  vi.useFakeTimers();
  act(() => { box.focus(); box.setSelectionRange(17, 17); });
  act(() => vi.advanceTimersByTime(799));
  expect(hint()).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(hint()).not.toBeNull();
  fireEvent.keyDown(box, { key: "a" });
  fireEvent.input(box, { target: { value: `${BODY}a` } });
  expect(hint()).toBeNull();
  act(() => vi.advanceTimersByTime(800));
  expect(hint()).not.toBeNull();
  act(() => box.blur());
  expect(hint()).toBeNull();
  act(() => { box.focus(); vi.advanceTimersByTime(800); });
  fireEvent.click(screen.getByRole("button", { name: /Предложить задачу/ }));
  act(() => vi.advanceTimersByTime(800));
  expect(hint()).toBeNull();
});

/** jsdom не считает раскладку: textarea на 30 px ниже колонки, абзац N в зеркале — на N·100+10 px. */
function mockLayout() {
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    const para = this.getAttribute("data-mirror-para");
    return para === null ? 0 : Number(para) * 100 + 10;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this instanceof HTMLTextAreaElement ? 50 : 20;
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
}

test.each([
  ["курсор во втором абзаце", BODY, 17, 17, "140px"],
  ["курсор в первом абзаце", BODY, 3, 3, "40px"],
  ["выделение с пустой строки до первого абзаца", `\n\n${BODY}`, 0, 5, "40px"],
  ["курсор на пустой строке до первого абзаца", `\n\n${BODY}`, 0, 0, null],
])("подсказка встаёт на верх абзаца: %s", async (_name, body, start, end, top) => {
  mockLayout();
  setup(body);
  const box = await open();
  vi.useFakeTimers();
  act(() => { box.focus(); box.setSelectionRange(start, end); });
  act(() => vi.advanceTimersByTime(800));
  if (top === null) expect(hint()).toBeNull();
  else expect((hint() as HTMLElement | null)?.style.top).toBe(top);
});

test.each(["мышь", "клавиатура"])("кнопка сохраняет абзац и открывает панель: %s", async (mode) => {
  const { calls } = setup();
  const box = await open();
  const user = userEvent.setup();
  act(() => { box.focus(); box.setSelectionRange(17, 17); });
  const button = screen.getByRole("button", { name: /Предложить задачу/ });
  if (mode === "мышь") {
    await user.click(button);
  } else {
    // Действия шапки находятся перед редактором в порядке Tab.
    for (let i = 0; i < 20 && document.activeElement !== button; i++) await user.tab({ shift: true });
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
  }
  await waitFor(() => expect(sent(calls, "POST", `${DOC}/suggest`)).toHaveLength(1));
  expect(sent(calls, "POST", `${DOC}/suggest`)[0]!.body).toEqual({ text: "Второй абзац", before: "Первый абзац" });
  expect(document.querySelector('[data-slot="doc-suggest"]')).not.toBeNull();
});

test.each(["", BODY])("наблюдатель не видит действие и подсказки (%s)", async (body) => {
  setup(body, true);
  const box = await open();
  await waitFor(() => expect(box.readOnly).toBe(true));
  expect(screen.queryByRole("button", { name: /Предложить задачу/ })).toBeNull();
  expect(hint()).toBeNull();
  expect(box.hasAttribute("aria-describedby")).toBe(false);
});
