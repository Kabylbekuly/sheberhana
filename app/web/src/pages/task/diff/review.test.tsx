import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ReturnComment, Task, TaskDiff } from "@sheberhana/shared";
import { qk } from "../../../api.ts";
import { json, mockApi, newClient } from "../../../test/helpers.tsx";
import { task } from "../../../test/fixtures.ts";
import { DiffPanel, canReview } from "./DiffPanel.tsx";
import { clearDrafts, draftsKey, loadDrafts, saveDrafts, useReturnDrafts } from "./drafts.ts";
import { lineKinds, lineNumbers } from "./patch.ts";

vi.mock("sonner", async (orig) => ({
  ...(await orig<typeof import("sonner")>()),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const ID = "SPR-1-WEB-ADD_X";
const API = `/api/projects/1/tasks/${ID}`;
const KEY = `sheberhana.return-drafts.1.${ID}`;

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  " const x = 1;",
  "-const y = 2;",
  "+const y = 3;",
  "diff --git a/old.md b/docs/new.md",
  "similarity index 90%",
  "rename from old.md",
  "rename to docs/new.md",
  "--- a/old.md",
  "+++ b/docs/new.md",
  "@@ -3 +3 @@",
  "-старое",
  "+новое",
  "",
].join("\n");

const DIFF: TaskDiff = {
  id: ID,
  source: "branch",
  base: "main",
  head: "task/SPR-1-WEB-ADD_X",
  files: [
    { path: "src/a.ts", status: "modified", added: 1, removed: 1 },
    { path: "docs/new.md", old_path: "old.md", status: "renamed", added: 1, removed: 1 },
  ],
  patch: PATCH,
  truncated: false,
};

const C1: ReturnComment = { path: "src/a.ts", line: 2, side: "new", text: "нужна константа" };
const C2: ReturnComment = { path: "docs/new.md", line: 3, side: "old", text: "зачем убрали" };

function show(over: Partial<Task> = { status: "done" }, routes: Record<string, unknown> = {}) {
  const api = mockApi({ [`GET ${API}/diff`]: DIFF, ...routes });
  const client = newClient();
  const utils = render(
    <QueryClientProvider client={client}>
      <DiffPanel pid={1} taskId={ID} task={task({ id: ID, ...over })} />
    </QueryClientProvider>,
  );
  return { ...utils, client, api };
}

const stored = () => JSON.parse(localStorage.getItem(KEY) ?? "null") as unknown;
const list = () => screen.getByRole("list", { name: "Неотправленные замечания" });
const sendBtn = () => screen.getByRole("button", { name: "Вернуть с замечанием" }) as HTMLButtonElement;

beforeEach(() => {
  localStorage.clear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("lineNumbers: два ханка — контекст с обоими номерами, add только new, del только old", () => {
  const lines = [
    "diff --git a/x.ts b/x.ts",
    "--- a/x.ts",
    "+++ b/x.ts",
    "@@ -1,3 +1,4 @@",
    " a",
    "-b",
    "+B",
    "+B2",
    " c",
    "\\ No newline at end of file",
    "@@ -10,2 +11,2 @@ function f() {",
    " k",
    "-l",
    "+L",
  ];
  expect(lineNumbers(lines, lineKinds(lines))).toEqual([
    {},
    {},
    {},
    {},
    { old: 1, new: 1 },
    { old: 2 },
    { new: 2 },
    { new: 3 },
    { old: 3, new: 4 },
    {},
    {},
    { old: 10, new: 11 },
    { old: 11 },
    { new: 12 },
  ]);
});

test("lineNumbers: переименование — счёт от заголовка без длины; неразборчивый заголовок — без номеров", () => {
  const lines = [
    "diff --git a/old.md b/docs/new.md",
    "similarity index 90%",
    "rename from old.md",
    "rename to docs/new.md",
    "--- a/old.md",
    "+++ b/docs/new.md",
    "@@ -3 +3 @@",
    "-старое",
    "+новое",
    "@@@ -1,2 -1,2 +1,3 @@@",
    " x",
  ];
  expect(lineNumbers(lines, lineKinds(lines)).slice(6)).toEqual([{}, { old: 3 }, { new: 3 }, {}, {}]);
});

test("черновик: сохранить, прочитать, очистить; битый JSON и чужой вид — пустой черновик", () => {
  expect(draftsKey(1, ID)).toBe(KEY);
  expect(loadDrafts(1, ID)).toEqual({ text: "", comments: [] });
  saveDrafts(1, ID, { text: "общее", comments: [C1] });
  expect(stored()).toEqual({ text: "общее", comments: [C1] });
  expect(loadDrafts(1, ID)).toEqual({ text: "общее", comments: [C1] });
  expect(loadDrafts(2, ID)).toEqual({ text: "", comments: [] });
  clearDrafts(1, ID);
  expect(localStorage.getItem(KEY)).toBeNull();

  localStorage.setItem(KEY, "{не json");
  expect(loadDrafts(1, ID)).toEqual({ text: "", comments: [] });
  localStorage.setItem(KEY, JSON.stringify({ text: 5, comments: [C1, { path: "", line: 0, side: "x", text: "" }, "мусор"] }));
  expect(loadDrafts(1, ID)).toEqual({ text: "", comments: [C1] });
  localStorage.setItem(KEY, "[]");
  expect(loadDrafts(1, ID)).toEqual({ text: "", comments: [] });
});

test("useReturnDrafts: добавить, заменить, удалить, общий текст; два хука и событие storage синхронны", () => {
  const a = renderHook(() => useReturnDrafts(1, ID));
  const b = renderHook(() => useReturnDrafts(1, ID));
  act(() => a.result.current.setComment(C1));
  act(() => a.result.current.setComment(C2));
  expect(b.result.current.draft.comments).toEqual([C1, C2]);
  act(() => b.result.current.setComment({ ...C1, text: "иначе" }));
  expect(a.result.current.draft.comments).toEqual([C2, { ...C1, text: "иначе" }]);
  act(() => a.result.current.setText("общее"));
  expect(b.result.current.draft.text).toBe("общее");
  act(() => a.result.current.removeComment(C2));
  expect(stored()).toEqual({ text: "общее", comments: [{ ...C1, text: "иначе" }] });

  // другая вкладка браузера изменила хранилище
  act(() => {
    localStorage.setItem(KEY, JSON.stringify({ text: "из другой вкладки", comments: [] }));
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  });
  expect(a.result.current.draft).toEqual({ text: "из другой вкладки", comments: [] });
  act(() => b.result.current.clear());
  expect(a.result.current.draft).toEqual({ text: "", comments: [] });
  expect(localStorage.getItem(KEY)).toBeNull();
});

test("canReview: только готовая и не влитая", () => {
  expect(canReview(task({ status: "done" }))).toBe(true);
  expect(canReview(task({ status: "done", merged: "2026-11-20 10:00" }))).toBe(false);
  expect(canReview(task({ status: "work" }))).toBe(false);
  expect(canReview(undefined)).toBe(false);
});

test("готовая невлитая: у строк кода кнопки с номером строки, у заголовков — нет", async () => {
  show();
  await screen.findByRole("region", { name: "Приёмка" });
  await screen.findByRole("button", { name: "Замечание к строке 1" });
  const names = [...document.querySelectorAll("[data-diff-code] button")].map((b) => b.getAttribute("aria-label"));
  expect(names).toEqual([
    "Замечание к строке 1",
    "Замечание к удалённой строке 2",
    "Замечание к строке 2",
    "Замечание к удалённой строке 3",
    "Замечание к строке 3",
  ]);
  // текст строки тот же, что и без приёмки
  const line = document.querySelector<HTMLElement>('[data-diff-block][data-path="src/a.ts"] [data-line="new:2"]')!;
  expect(line.textContent).toBe("+const y = 3;");
  expect(line.dataset.kind).toBe("add");
  expect(sendBtn().disabled).toBe(true);
  expect(screen.queryByRole("list", { name: "Неотправленные замечания" })).toBeNull();
  expect(document.querySelector("[data-review-preview]")).toBeNull();
});

test("замечание к строке: поле под строкой, «Сохранить» — оно в списке, под строкой и в localStorage", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Замечание к строке 2" }));
  const field = screen.getByRole("textbox", { name: "Замечание к src/a.ts:2" });
  const save = screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(field, { target: { value: "  нужна константа " } });
  fireEvent.click(save);

  expect(stored()).toEqual({ text: "", comments: [C1] });
  expect(within(list()).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["src/a.ts:2 — нужна константа"]);
  expect(screen.queryByRole("textbox", { name: "Замечание к src/a.ts:2" })).toBeNull();
  const line = document.querySelector<HTMLElement>('[data-diff-block][data-path="src/a.ts"] [data-line="new:2"]')!;
  expect(line.hasAttribute("data-commented")).toBe(true);
  expect(line.nextElementSibling!.textContent).toContain("нужна константа");
  expect(document.querySelector("[data-review-preview]")!.textContent).toBe(
    "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: замечания к строкам\n- src/a.ts:2 — нужна константа",
  );
  expect(sendBtn().disabled).toBe(false);

  // «Отмена» ничего не сохраняет; удалённая строка — сторона old
  fireEvent.click(screen.getByRole("button", { name: "Замечание к строке 1" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Замечание к src/a.ts:1" }), { target: { value: "черновик" } });
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
  expect(screen.queryByRole("textbox", { name: "Замечание к src/a.ts:1" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Замечание к удалённой строке 3" }));
  const old = screen.getByRole("textbox", { name: "Замечание к docs/new.md:3 (удалённая строка)" });
  fireEvent.change(old, { target: { value: "зачем убрали" } });
  fireEvent.keyDown(old, { key: "Enter", ctrlKey: true });
  expect(stored()).toEqual({ text: "", comments: [C1, C2] });
  expect(within(list()).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "docs/new.md:3 (удалённая строка) — зачем убрали",
    "src/a.ts:2 — нужна константа",
  ]);
});

test("замечания переживают перезагрузку, удаляются по одному, переход ведёт к строке", async () => {
  saveDrafts(1, ID, { text: "общее", comments: [C1, C2] });
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  onTestFinished(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });
  show();
  await screen.findByRole("button", { name: "Замечание к строке 2" });
  expect(within(list()).getAllByRole("listitem")).toHaveLength(2);
  expect((screen.getByLabelText("Общее замечание") as HTMLTextAreaElement).value).toBe("общее");
  expect(document.querySelectorAll("[data-commented]")).toHaveLength(2);

  fireEvent.click(within(list()).getByRole("button", { name: "src/a.ts:2" }));
  const line = document.querySelector<HTMLElement>('[data-diff-block][data-path="src/a.ts"] [data-line="new:2"]')!;
  await waitFor(() => expect(scroll.mock.contexts).toContain(line));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Замечание к строке 2" }));

  fireEvent.click(screen.getByRole("button", { name: "Удалить замечание к docs/new.md:3 (удалённая строка)" }));
  expect(stored()).toEqual({ text: "общее", comments: [C1] });
  expect(within(list()).getAllByRole("listitem")).toHaveLength(1);
  expect(document.querySelectorAll("[data-commented]")).toHaveLength(1);

  // правка и удаление под строкой
  fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
  const field = screen.getByRole("textbox", { name: "Замечание к src/a.ts:2" }) as HTMLTextAreaElement;
  expect(field.value).toBe("нужна константа");
  fireEvent.change(field, { target: { value: "вынеси в константу" } });
  fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(stored()).toEqual({ text: "общее", comments: [{ ...C1, text: "вынеси в константу" }] });
  fireEvent.click(screen.getByRole("button", { name: "Убрать замечание к src/a.ts:2" }));
  expect(stored()).toEqual({ text: "общее", comments: [] });
  expect(screen.queryByRole("list", { name: "Неотправленные замечания" })).toBeNull();
});

test("«Вернуть с замечанием» шлёт точное тело, чистит черновик и обновляет задачу и «Сегодня»", async () => {
  saveDrafts(1, ID, { text: "", comments: [C1, C2] });
  const { api, client } = show({ status: "done" }, { [`POST ${API}/return`]: task({ id: ID, status: "new" }) });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  fireEvent.change(await screen.findByLabelText("Общее замечание"), { target: { value: " Поправь\nи проверь " } });
  expect(document.querySelector("[data-review-preview]")!.textContent).toBe(
    "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: Поправь\n  и проверь\n- docs/new.md:3 (удалённая строка) — зачем убрали\n- src/a.ts:2 — нужна константа",
  );
  fireEvent.click(sendBtn());
  await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([
    { method: "POST", url: `${API}/return`, body: { text: "Поправь\nи проверь", comments: [C1, C2] } },
  ]);
  expect(toast.success).toHaveBeenCalledWith("Возвращена исполнителю с замечаниями", { description: ID });
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["dashboard"] }));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.task(1, ID) });
  expect((screen.getByLabelText("Общее замечание") as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByRole("list", { name: "Неотправленные замечания" })).toBeNull();
});

test("возврат не удался — ошибка, черновик остаётся", async () => {
  saveDrafts(1, ID, { text: "поправь", comments: [C1] });
  show({ status: "done" }, { [`POST ${API}/return`]: () => json({ error: "conflict", message: "задача уже влита" }, 409) });
  await screen.findByLabelText("Общее замечание");
  fireEvent.click(sendBtn());
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  expect(vi.mocked(toast.error).mock.calls[0]).toEqual(["Не удалось вернуть задачу", { description: "задача уже влита" }]);
  expect(stored()).toEqual({ text: "поправь", comments: [C1] });
  await waitFor(() => expect(sendBtn().disabled).toBe(false));
});

test("«Влить» — с подтверждением, шлёт merge с id задачи и сообщает итог", async () => {
  const { api } = show(
    { status: "done" },
    { "POST /api/projects/1/merge": [{ id: ID, result: "merged", sha: "abc1234", message: "влита в main" }] },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Влить" }));
  expect(api.calls.some((c) => c.method === "POST")).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain(`Влить ${ID}?`);
  fireEvent.click(within(dialog).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Влита", { description: "влита в main" }));
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([
    { method: "POST", url: "/api/projects/1/merge", body: { id: ID } },
  ]);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test("«Влить»: итог не merged — ошибка в окне, черновик на месте", async () => {
  saveDrafts(1, ID, { text: "", comments: [C1] });
  show({ status: "done" }, { "POST /api/projects/1/merge": [{ id: ID, result: "bounced", message: "конфликт в src/a.ts" }] });
  fireEvent.click(await screen.findByRole("button", { name: "Влить" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Неотправленные замечания исполнителю не уйдут");
  fireEvent.click(within(dialog).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  expect(vi.mocked(toast.error).mock.calls[0]).toEqual(["Не удалось влить", { description: "конфликт в src/a.ts" }]);
  expect(toast.success).not.toHaveBeenCalled();
  expect(screen.getByRole("alertdialog").textContent).toContain("конфликт в src/a.ts");
  expect(stored()).toEqual({ text: "", comments: [C1] });
});

test.each([
  ["влитая", { status: "done", merged: "2026-11-20 10:00" }],
  ["в работе", { status: "work" }],
  ["на проверке", { status: "review" }],
] as const)("задача %s: ни блока приёмки, ни кнопок у строк, дифф как раньше", async (_name, over) => {
  saveDrafts(1, ID, { text: "общее", comments: [C1] });
  show(over);
  await screen.findByRole("list");
  expect(screen.queryByRole("region", { name: "Приёмка" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Влить" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Вернуть с замечанием" })).toBeNull();
  expect(document.querySelectorAll("[data-diff-code] button")).toHaveLength(0);
  expect(document.querySelector("[data-commented]")).toBeNull();
  const first = document.querySelector<HTMLElement>("[data-diff-block]")!;
  expect([...first.querySelectorAll<HTMLElement>("[data-kind]")].map((el) => el.textContent)).toEqual(PATCH.split("\n").slice(0, 8));
});

test("блок приёмки виден и пока дифф грузится", () => {
  show({ status: "done" }, { [`GET ${API}/diff`]: () => new Promise<Response>(() => {}) });
  expect(screen.getByRole("region", { name: "Приёмка" })).toBeTruthy();
  expect(screen.getByRole("status")).toBeTruthy();
});
