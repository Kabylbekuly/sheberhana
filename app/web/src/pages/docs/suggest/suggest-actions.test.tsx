import { useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WORK_DOC_EXCERPT_MAX } from "@sheberhana/shared";
import { json, mockApi, sent } from "../../../test/helpers.tsx";
import type { DocEditorHandle } from "../editor/useDocEditor.ts";
import { useSuggest } from "./useSuggest.ts";
import { SuggestPanel } from "./SuggestPanel.tsx";

const DOC = "/api/projects/1/docs/5";
const BODY = "Первый абзац\n\n- [ ] Сделать кнопку\nОписание\n\nПоследний абзац";
const addAnchor = vi.fn();
function chosen(anchor: string) {
  return { anchor, link: {
    id: 1, project_id: 1, page_id: 5, anchor, kind: "task", status: "queued",
    plan_id: null, task_id: null, author: "owner", author_name: "Владелец",
    excerpt: "Текст", variant: { kind: "task", title: "Кнопка", summary: "" }, error: null,
    created: "2026-12-02 10:00:00", updated: "2026-12-02 10:00:00",
  } };
}

function Harness({ readOnly = false, body = BODY }) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const suggest = useSuggest(1, 5, { textareaRef, readOnly, addAnchor, insertAfterPara: vi.fn() } as unknown as DocEditorHandle);
  return <>
    <textarea aria-label="Текст" ref={textareaRef} defaultValue={body} />
    <button onClick={suggest.suggestHere}>Предложить</button>
    <button onClick={suggest.quickTask}>Сразу</button>
    <button onClick={() => suggest.appendTo("SPR-1-X", "Заголовок")}>Дописать</button>
    <SuggestPanel suggest={suggest} />
  </>;
}

function setup(options = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  render(<QueryClientProvider client={qc}><Harness {...options} /></QueryClientProvider>);
  const box = screen.getByRole("textbox") as HTMLTextAreaElement;
  box.focus();
  box.setSelectionRange(17, 17);
  return { box, invalidate };
}

function click(name: string) {
  const button = screen.getByRole("button", { name });
  button.focus();
  fireEvent.click(button);
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); addAnchor.mockClear(); });

test("suggestHere использует курсор после ухода фокуса и фокусирует готовый список повторно", async () => {
  const { calls } = mockApi({ [`POST ${DOC}/suggest`]: { variants: [{ kind: "task", title: "Кнопка", summary: "" }], run_id: 1 } });
  setup();
  click("Предложить");
  const list = await screen.findByRole("listbox");
  expect(document.activeElement).toBe(list);
  expect(sent(calls, "POST", `${DOC}/suggest`)[0]?.body).toEqual({ text: "- [ ] Сделать кнопку\nОписание", before: "Первый абзац" });
  click("Предложить");
  expect(document.activeElement).toBe(list);
  expect(sent(calls, "POST", `${DOC}/suggest`)).toHaveLength(1);
});

test("quickTask без suggest: ожидание, защита от двойного клика, заголовок, якорь после сдвига абзаца", async () => {
  let resolve!: (res: Response) => void;
  const { calls } = mockApi({ [`POST ${DOC}/choose`]: () => new Promise<Response>((r) => { resolve = r; }) });
  const { box, invalidate } = setup();
  click("Сразу");
  expect(screen.getByText(/создаю задачу/)).toBeTruthy();
  click("Сразу");
  await waitFor(() => expect(sent(calls, "POST", `${DOC}/choose`)).toHaveLength(1));
  expect(sent(calls, "POST", `${DOC}/choose`)[0]?.body).toEqual({ text: "- [ ] Сделать кнопку\nОписание", variant: { kind: "task", title: "Сделать кнопку", summary: "" } });
  fireEvent.change(box, { target: { value: `Новый абзац\n\n${BODY}` } });
  resolve(json(chosen("a1")));
  await waitFor(() => expect(addAnchor).toHaveBeenCalledWith("a1", 2));
  expect(invalidate).toHaveBeenCalled();
  expect(sent(calls, "POST", `${DOC}/suggest`)).toHaveLength(0);
  expect(screen.queryByText(/создаю задачу/)).toBeNull();
});

test("appendTo отправляет ID и только абзац под курсором при выделении нескольких", async () => {
  const { calls } = mockApi({ [`POST ${DOC}/choose`]: chosen("a2") });
  const { box } = setup();
  box.setSelectionRange(17, BODY.length);
  click("Дописать");
  await waitFor(() => expect(addAnchor).toHaveBeenCalledWith("a2", 1));
  expect(sent(calls, "POST", `${DOC}/choose`)[0]?.body).toEqual({ text: "- [ ] Сделать кнопку\nОписание", variant: { kind: "append", task_id: "SPR-1-X", title: "Заголовок", summary: "" } });
});

test.each(["Предложить", "Сразу", "Дописать"])("наблюдатель: %s без запросов", (name) => {
  const { calls } = mockApi({});
  setup({ readOnly: true });
  click(name);
  expect(screen.getByText("наблюдатель только читает")).toBeTruthy();
  expect(calls).toHaveLength(0);
});

test.each(["Предложить", "Сразу", "Дописать"])("пустой абзац: %s без запросов", (name) => {
  const { calls } = mockApi({});
  setup({ body: "" });
  click(name);
  expect(screen.getByText("поставьте курсор в абзац — техлид предложит по нему варианты")).toBeTruthy();
  expect(calls).toHaveLength(0);
});

test("слишком длинный кусок не отправляется", () => {
  const { calls } = mockApi({});
  setup({ body: "я".repeat(WORK_DOC_EXCERPT_MAX + 1) });
  click("Сразу");
  expect(screen.getByText(/кусок длиннее/)).toBeTruthy();
  expect(calls).toHaveLength(0);
});

test.each(["# ", "- ", "1. ", "- [ ] ", "- [x] "])("quickTask очищает префикс %s и обрезает заголовок", async (prefix) => {
  const { calls } = mockApi({ [`POST ${DOC}/choose`]: chosen("title") });
  setup({ body: `${prefix}${"я".repeat(220)}\nОписание` });
  click("Сразу");
  await waitFor(() => expect(addAnchor).toHaveBeenCalled());
  expect(sent(calls, "POST", `${DOC}/choose`)[0]?.body).toMatchObject({ variant: { title: "я".repeat(200) } });
});

test("quickTask подставляет заголовок «Задача», если в абзаце только маркеры чек-листа", async () => {
  const { calls } = mockApi({ [`POST ${DOC}/choose`]: chosen("fallback") });
  const { box } = setup({ body: "- [ ]\n- [x] " });
  box.setSelectionRange(0, 0);
  click("Сразу");
  await waitFor(() => expect(addAnchor).toHaveBeenCalledWith("fallback", 0));
  expect(sent(calls, "POST", `${DOC}/choose`)[0]?.body).toEqual({
    text: "- [ ]\n- [x] ",
    variant: { kind: "task", title: "Задача", summary: "" },
  });
});

test("клик по строке «создаю задачу» прямого действия не открывает панель, а для вариантов — открывает", async () => {
  let resolveDirect!: (res: Response) => void;
  let resolveVariant!: (res: Response) => void;
  let chooseCalls = 0;
  mockApi({
    [`POST ${DOC}/suggest`]: { variants: [{ kind: "task", title: "Кнопка", summary: "" }], run_id: 1 },
    [`POST ${DOC}/choose`]: () => new Promise<Response>((r) => {
      chooseCalls += 1;
      if (chooseCalls === 1) resolveDirect = r;
      else resolveVariant = r;
    }),
  });
  setup();

  click("Сразу");
  const directRow = screen.getByRole("button", { name: /создаю задачу/ });
  fireEvent.click(directRow);
  expect(screen.queryByRole("region", { name: "Варианты техлида" })).toBeNull();
  expect(document.querySelector('[data-slot="doc-suggest"]')).toBeNull();
  expect(screen.getByRole("button", { name: /создаю задачу/ })).toBeTruthy();
  resolveDirect(json(chosen("direct-reopen")));
  await waitFor(() => expect(screen.queryByRole("button", { name: /создаю задачу/ })).toBeNull());

  click("Предложить");
  await screen.findByRole("listbox");
  fireEvent.click(screen.getByRole("option"));
  click("Закрыть варианты");
  expect(screen.queryByRole("region", { name: "Варианты техлида" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /создаю задачу/ }));
  expect(screen.getByRole("region", { name: "Варианты техлида" })).toBeTruthy();
  expect(screen.getByText("создаю задачу…")).toBeTruthy();
  resolveVariant(json(chosen("variant-reopen")));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Варианты техлида" })).toBeNull());
});

test("quickTask берёт выделенные абзацы и ставит якорь в последний", async () => {
  const { calls } = mockApi({ [`POST ${DOC}/choose`]: chosen("selection") });
  const { box } = setup();
  box.setSelectionRange(0, BODY.length);
  click("Сразу");
  await waitFor(() => expect(addAnchor).toHaveBeenCalledWith("selection", 2));
  expect(sent(calls, "POST", `${DOC}/choose`)[0]?.body).toMatchObject({ text: BODY, variant: { title: "Первый абзац" } });
});

test.each(["Сразу", "Дописать"])("ошибка %s видна, якорь не добавлен", async (name) => {
  mockApi({ [`POST ${DOC}/choose`]: () => json({ error: "conflict", message: "Очередь занята" }, 409) });
  setup();
  click(name);
  expect(await screen.findByText("Очередь занята")).toBeTruthy();
  expect(addAnchor).not.toHaveBeenCalled();
  expect(screen.queryByText(/создаю задачу/)).toBeNull();
});
