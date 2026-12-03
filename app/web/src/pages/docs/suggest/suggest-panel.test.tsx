import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DocLink, DocVariant, WorkDoc } from "@sheberhana/shared";

import { FakeSocket, json, mockApi, renderAt, sent } from "../../../test/helpers.tsx";
import { project } from "../../../test/fixtures.ts";
import { excerptAt, locatePara, quoteOf } from "./useSuggest.ts";

const T0 = "2026-12-02 10:00:00";
const DOC = "/api/projects/1/docs/5";
const SUGGEST = `${DOC}/suggest`;
const CHOOSE = `${DOC}/choose`;
const BODY = "Первый абзац\n\nВторой абзац\n\nТретий абзац";

const V_TASK: DocVariant = { kind: "task", title: "Сделать кнопку", summary: "Одна задача сайта", area: "WEB", priority: "P1", estimate_min: 30 };
const V_BIG: DocVariant = { kind: "task", title: "Разбить на части", summary: "Несколько задач", area: "SERVER", tasks: 5 };
const V_ASK: DocVariant = { kind: "clarify", title: "Уточнить срок", summary: "", question: "К какому числу нужно?" };

function workDoc(over: Partial<WorkDoc> = {}): WorkDoc {
  return {
    id: 5,
    project_id: 1,
    title: "План релиза",
    body: BODY,
    version: 2,
    updated: T0,
    updated_by: "owner",
    updated_by_name: "Владелец",
    ...over,
  };
}

function docLink(variant: DocVariant): DocLink {
  return {
    id: 12,
    project_id: 1,
    page_id: 5,
    anchor: "link-12",
    kind: "task",
    status: "queued",
    plan_id: null,
    task_id: null,
    author: "owner",
    author_name: "Владелец",
    excerpt: "Второй абзац",
    variant,
    error: null,
    created: T0,
    updated: T0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/docs": [],
    [`GET ${DOC}`]: workDoc(),
    [`PUT ${DOC}`]: async (req: Request) => {
      const body = (await req.json()) as { body: string; base_version: number };
      return json(workDoc({ body: body.body, version: body.base_version + 1 }));
    },
    [`GET ${DOC}/margin`]: { links: [] },
    "GET /api/projects/1/tasks": [],
    "GET /api/tasks": [],
    "GET /api/projects/1/runners": [],
    [`POST ${SUGGEST}`]: { variants: [V_TASK, V_BIG, V_ASK], run_id: 3 },
    [`POST ${CHOOSE}`]: async (req: Request) => {
      const body = (await req.json()) as { variant: DocVariant };
      return json({ link: docLink(body.variant), anchor: "link-12" });
    },
    ...extra,
  });
}

async function openDoc(): Promise<HTMLTextAreaElement> {
  const box = (await screen.findByRole("textbox", { name: "Текст документа" })) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe(BODY));
  return box;
}

/** Курсор в середину абзаца с этим текстом и ⌘K (в jsdom не macOS — Ctrl+K). */
function pressK(box: HTMLTextAreaElement, paraText: string, key: "k" | "Enter" = "k") {
  const at = box.value.indexOf(paraText) + 3;
  box.focus();
  box.setSelectionRange(at, at);
  fireEvent.keyDown(box, key === "k" ? { key: "k", code: "KeyK", ctrlKey: true } : { key: "Enter", code: "Enter", ctrlKey: true });
  return at;
}

const panel = () => document.querySelector<HTMLElement>('[data-slot="doc-suggest"]');
const lastPut = (calls: { method: string; url: string; body: unknown }[]) =>
  (sent(calls, "PUT", DOC).at(-1)?.body as { body: string } | undefined)?.body;

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
});

describe("функции ⌘K", () => {
  test("excerptAt: абзац под курсором, текст выше — контекстом; выделение берёт абзацы целиком", () => {
    expect(excerptAt(BODY, 17, 17)).toEqual({ para: 1, text: "Второй абзац", paraText: "Второй абзац", before: "Первый абзац" });
    expect(excerptAt(BODY, 3, 17)).toEqual({ para: 1, text: "Первый абзац\n\nВторой абзац", paraText: "Второй абзац", before: "" });
    expect(excerptAt("\n\n", 0, 0)).toBeNull();
  });

  test("locatePara: абзац находится по тексту, если номера сдвинулись", () => {
    const entry = { para: 1, paraText: "Второй абзац" };
    expect(locatePara(BODY, entry)).toBe(1);
    expect(locatePara(`Новый\n\n${BODY}`, entry)).toBe(2);
    expect(locatePara("Первый абзац\n\nПереписан", entry)).toBe(1);
    expect(locatePara("Один", entry)).toBe(0);
  });

  test("quoteOf: одна строка, длинное — с многоточием", () => {
    expect(quoteOf("  раз\nдва  ")).toBe("раз два");
    expect(quoteOf("а".repeat(80))).toBe(`${"а".repeat(60)}…`);
  });
});

describe("DocPage: панель ⌘K", () => {
  test("⌘K на втором абзаце шлёт его текст; пока ждём — ввод работает; «2» выбирает второй вариант и ставит якорь в свой абзац", async () => {
    const answer = deferred<Response>();
    const { calls } = api({ [`POST ${SUGGEST}`]: () => answer.promise });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    pressK(box, "Второй абзац");

    // панель открыта сразу, до ответа; палитра команд не открылась
    expect(panel()).not.toBeNull();
    expect(within(panel()!).getByText(/техлид думает/)).toBeTruthy();
    expect(within(panel()!).getByText("«Второй абзац»")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(sent(calls, "POST", SUGGEST)).toHaveLength(1));
    expect(sent(calls, "POST", SUGGEST)[0]!.body).toEqual({ text: "Второй абзац", before: "Первый абзац" });

    // пока ждём — фокус в тексте, писать можно: абзац сверху сдвигает номера
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: `Новое начало\n\n${BODY}` } });
    expect(box.value).toBe(`Новое начало\n\n${BODY}`);
    expect(panel()).not.toBeNull();

    await act(async () => {
      answer.resolve(json({ variants: [V_TASK, V_BIG, V_ASK], run_id: 3 }));
      await answer.promise;
    });

    const list = await screen.findByRole("listbox", { name: "Варианты" });
    await waitFor(() => expect(document.activeElement).toBe(list));
    const options = within(list).getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(within(options[0]!).getByText("Сделать кнопку")).toBeTruthy();
    expect(within(options[0]!).getByText("WEB")).toBeTruthy();
    expect(within(options[0]!).getByText("P1")).toBeTruthy();
    expect(within(options[0]!).getByText("30 мин")).toBeTruthy();
    expect(within(options[1]!).getByText("уйдёт черновиком на утверждение")).toBeTruthy();
    expect(within(options[0]!).queryByText("уйдёт черновиком на утверждение")).toBeNull();

    fireEvent.keyDown(list, { key: "2" });

    await waitFor(() => expect(sent(calls, "POST", CHOOSE)).toHaveLength(1));
    expect(sent(calls, "POST", CHOOSE)[0]!.body).toEqual({ text: "Второй абзац", variant: V_BIG });
    await waitFor(() => expect(panel()).toBeNull());
    expect(document.activeElement).toBe(box);
    await waitFor(
      () => expect(lastPut(calls)).toBe("Новое начало\n\nПервый абзац\n\nВторой абзац <!--sheber:link-12-->\n\nТретий абзац"),
      { timeout: 3000 },
    );
    // поля перечитаны после выбора
    await waitFor(() => expect(sent(calls, "GET", `${DOC}/margin`).length).toBeGreaterThanOrEqual(2));
  });

  test("⌘Enter открывает панель так же; ↑↓ и Enter выбирают; «уточнить» вставляет вопрос без запроса", async () => {
    const { calls } = api();
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    pressK(box, "Второй абзац", "Enter");
    const list = await screen.findByRole("listbox", { name: "Варианты" });
    await waitFor(() => expect(document.activeElement).toBe(list));

    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(within(list).getAllByRole("option")[2]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(list, { key: "Enter" });

    await waitFor(() => expect(box.value).toBe("Первый абзац\n\nВторой абзац\n\n> Вопрос техлида: К какому числу нужно?\n\nТретий абзац"));
    expect(panel()).toBeNull();
    expect(sent(calls, "POST", CHOOSE)).toHaveLength(0);
    expect(document.activeElement).toBe(box);
  });

  test("Esc возвращает фокус и курсор; курсор в другом абзаце оставляет кнопку готовых вариантов", async () => {
    const answer = deferred<Response>();
    const { calls } = api({ [`POST ${SUGGEST}`]: () => answer.promise });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    const at = pressK(box, "Второй абзац");
    expect(panel()).not.toBeNull();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(screen.getByText("техлид думает: «Второй абзац»")).toBeTruthy();
    box.setSelectionRange(3, 3);

    await act(async () => {
      answer.resolve(json({ variants: [V_TASK, V_ASK], run_id: null }));
      await answer.promise;
    });
    const ready = await screen.findByRole("button", { name: "Показать варианты для «Второй абзац»" });
    expect(ready.textContent).toBe("Показать варианты");
    expect(ready.parentElement!.className).toContain("animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none");
    expect(ready.parentElement!.className).toContain("ring-primary");
    await waitFor(() => expect(ready.parentElement!.className).not.toContain("ring-primary"), { timeout: 3000 });
    // ответ пришёл при закрытой панели — фокус у текста не отняли
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(box);

    // ⌘K на том же абзаце — те же варианты, запрос не повторяется
    pressK(box, "Второй абзац");
    let list = await screen.findByRole("listbox", { name: "Варианты" });
    await waitFor(() => expect(document.activeElement).toBe(list));
    expect(sent(calls, "POST", SUGGEST)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Показать варианты для «Второй абзац»" })).toBeNull();

    fireEvent.keyDown(list, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(at);
    expect(box.selectionEnd).toBe(at);

    // и по клику на строку
    fireEvent.click(screen.getByRole("button", { name: "Показать варианты для «Второй абзац»" }));
    list = await screen.findByRole("listbox", { name: "Варианты" });
    await waitFor(() => expect(document.activeElement).toBe(list));
    expect(sent(calls, "POST", SUGGEST)).toHaveLength(1);
    const user = userEvent.setup();
    for (const key of ["{Enter}", " "]) {
      fireEvent.keyDown(list, { key: "Escape" });
      screen.getByRole("button", { name: "Показать варианты для «Второй абзац»" }).focus();
      await user.keyboard(key);
      list = await screen.findByRole("listbox", { name: "Варианты" });
      expect(document.activeElement).toBe(list);
      expect(sent(calls, "POST", SUGGEST)).toHaveLength(1);
    }
  });

  test.each(["k", "Enter"] as const)("ответ раскрывает панель без потери фокуса; повторный Ctrl+%s переводит в список", async (key) => {
    const answer = deferred<Response>();
    const { calls } = api({ [`POST ${SUGGEST}`]: () => answer.promise });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    const at = pressK(box, "Второй абзац");
    fireEvent.keyDown(box, { key: "Escape" });
    await act(async () => {
      answer.resolve(json({ variants: [V_TASK], run_id: null }));
      await answer.promise;
    });
    const list = await screen.findByRole("listbox", { name: "Варианты" });
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(at);
    expect(screen.getByText(/Перейти к вариантам/)).toBeTruthy();
    pressK(box, "Второй абзац", key);
    expect(document.activeElement).toBe(list);
    expect(sent(calls, "POST", SUGGEST)).toHaveLength(1);
  });

  test("ответ не раскрывает панель, если фокус вне текста", async () => {
    const answer = deferred<Response>();
    api({ [`POST ${SUGGEST}`]: () => answer.promise });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    pressK(box, "Второй абзац");
    fireEvent.keyDown(box, { key: "Escape" });
    screen.getByRole("button", { name: "Убрать варианты" }).focus();
    const focused = document.activeElement;
    await act(async () => {
      answer.resolve(json({ variants: [V_TASK], run_id: null }));
      await answer.promise;
    });
    expect(await screen.findByRole("button", { name: "Показать варианты для «Второй абзац»" })).toBeTruthy();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(focused);
  });

  test("⌘K в тексте не открывает палитру команд, вне текста — открывает", async () => {
    api();
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    pressK(box, "Первый абзац");
    await screen.findByRole("listbox", { name: "Варианты" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  test("ошибка вариантов (409) — текст причины и «Повторить»; ошибка выбора — текст в панели, якорь не вставляется", async () => {
    let suggestCalls = 0;
    const { calls } = api({
      [`POST ${SUGGEST}`]: () => {
        suggestCalls += 1;
        return suggestCalls === 1
          ? json({ error: "conflict", message: "техлид занят: лимит запусков" }, 409)
          : json({ variants: [V_TASK], run_id: 4 });
      },
      [`POST ${CHOOSE}`]: () => json({ error: "conflict", message: "очередь техлида переполнена" }, 409),
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    pressK(box, "Третий абзац");
    expect(await within(panel()!).findByText("техлид занят: лимит запусков")).toBeTruthy();
    expect(document.activeElement).toBe(box);

    fireEvent.click(within(panel()!).getByRole("button", { name: "Повторить" }));
    const list = await screen.findByRole("listbox", { name: "Варианты" });
    fireEvent.keyDown(list, { key: "1" });

    expect(await within(panel()!).findByText("очередь техлида переполнена")).toBeTruthy();
    expect(screen.getByRole("listbox", { name: "Варианты" })).toBeTruthy();
    expect(box.value).toBe(BODY);
    expect(sent(calls, "PUT", DOC)).toHaveLength(0);
  });

  test("наблюдатель: подсказка вместо панели, запроса нет", async () => {
    const { calls } = api({
      "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
      "GET /api/me": {
        actor: { kind: "user", user_id: 2, name: "Аня" },
        user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", disabled: false, created: T0, is_owner: false },
        projects: [{ id: 1, name: "alpha", role: "viewer" }],
      },
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    await waitFor(() => expect(box.readOnly).toBe(true));

    pressK(box, "Второй абзац");

    expect(await screen.findByText("наблюдатель только читает")).toBeTruthy();
    expect(panel()).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent(calls, "POST", SUGGEST)).toHaveLength(0);
  });

  test("«Обсудить в чате» у владельца: новый чат с абзацем открытого запроса, варианты и выбор не тронуты", async () => {
    const { calls } = api({
      "POST /api/projects/1/chats": () => json({ id: 9, project_id: 1, title: "Обсуждение: План релиза", agent_id: null, archived: false, created: T0, updated: T0 }),
    });
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    pressK(box, "Второй абзац");
    await screen.findByRole("listbox", { name: "Варианты" });
    const discuss = within(panel()!).getByRole("button", { name: "Обсудить в чате" });
    // варианты на месте, выбора не было
    expect(within(panel()!).getAllByRole("option")).toHaveLength(3);
    expect(sent(calls, "POST", CHOOSE)).toHaveLength(0);

    fireEvent.click(discuss);
    await waitFor(() => expect(sent(calls, "POST", "/api/projects/1/chats")).toHaveLength(1));
    expect(sent(calls, "POST", "/api/projects/1/chats")[0]!.body).toEqual({ title: "Обсуждение: План релиза" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/c/9"));
    expect(sent(calls, "POST", CHOOSE)).toHaveLength(0);
    expect(sent(calls, "POST", "/api/projects/1/chats/9/messages")).toHaveLength(0);
  });

  test("«Обсудить в чате» пока чат создаётся: кнопка выключена и aria-busy, повторный клик второй чат не заводит", async () => {
    let release: (() => void) | null = null;
    const { calls } = api({
      "POST /api/projects/1/chats": () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(json({ id: 9, project_id: 1, title: "Обсуждение: План релиза", agent_id: null, archived: false, created: T0, updated: T0 }));
        }),
    });
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    pressK(box, "Второй абзац");
    await screen.findByRole("listbox", { name: "Варианты" });
    const discuss = () => within(panel()!).getByRole("button", { name: "Обсудить в чате" }) as HTMLButtonElement;
    expect(discuss().disabled).toBe(false);
    expect(discuss().getAttribute("aria-busy")).toBeNull();

    fireEvent.click(discuss());
    await waitFor(() => expect(discuss().disabled).toBe(true));
    expect(discuss().getAttribute("aria-busy")).toBe("true");
    fireEvent.click(discuss());
    expect(sent(calls, "POST", "/api/projects/1/chats")).toHaveLength(1);

    await waitFor(() => expect(release).not.toBeNull());
    release!();
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/c/9"));
    expect(sent(calls, "POST", "/api/projects/1/chats")).toHaveLength(1);
  });

  test("человек со своим входом (участник): панель ⌘K работает, «Обсудить в чате» нет", async () => {
    api({
      "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
      "GET /api/me": {
        actor: { kind: "user", user_id: 2, name: "Аня" },
        user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", disabled: false, created: T0, is_owner: false },
        projects: [{ id: 1, name: "alpha", role: "member" }],
      },
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    // ответ «кто я» уже пришёл: участник пишет, поле не только для чтения
    await waitFor(() => expect(document.querySelector("[data-slot=doc-suggest-hint]")).toBeNull());
    await screen.findByRole("button", { name: /Предложить задачу/ });

    pressK(box, "Второй абзац");
    await screen.findByRole("listbox", { name: "Варианты" });
    expect(within(panel()!).queryByRole("button", { name: "Обсудить в чате" })).toBeNull();
  });
});
