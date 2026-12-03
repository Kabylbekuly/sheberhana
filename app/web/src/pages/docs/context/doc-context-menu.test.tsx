import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DocLink, DocMarginLink, DocVariant, WorkDoc } from "@sheberhana/shared";

import { FakeSocket, json, mockApi, renderAt, sent } from "../../../test/helpers.tsx";
import { project } from "../../../test/fixtures.ts";
import { AUTOSAVE_DELAY_MS } from "../editor/useDocEditor.ts";
import type { PlacedLink } from "../margin/useDocMargin.ts";
import { discussTextOf, pasteRange, readContextSnapshot, tasksForPara } from "./DocContextMenu.tsx";

vi.mock("@/components/app", async (original) => ({
  ...(await original<object>()),
  isMac: () => mac,
}));

let mac = true;

const T0 = "2026-12-02 10:00:00";
const DOC = "/api/projects/1/docs/5";
const SUGGEST = `${DOC}/suggest`;
const CHOOSE = `${DOC}/choose`;
const BODY = "Первый абзац\n\nВторой абзац\n\nТретий абзац";

const V_TASK: DocVariant = { kind: "task", title: "Сделать кнопку", summary: "Одна задача сайта", area: "WEB", priority: "P1" };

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

function marginLink(over: Partial<DocMarginLink> = {}): DocMarginLink {
  const id = over.id ?? 1;
  const taskId = over.task_id === undefined ? "SPR-56-WEB-BTN" : over.task_id;
  return {
    id,
    project_id: 1,
    page_id: 5,
    anchor: over.anchor ?? (taskId ?? `link-${id}`),
    kind: "task",
    status: taskId ? "created" : "queued",
    plan_id: null,
    task_id: taskId,
    author: "owner",
    author_name: "Владелец",
    excerpt: "Второй абзац",
    variant: V_TASK,
    error: null,
    created: T0,
    updated: T0,
    task:
      over.task === undefined
        ? taskId
          ? { id: taskId, title: "Кнопка в шапке", status: "new", owner: null }
          : null
        : over.task,
    ...over,
  };
}

function docLink(variant: DocVariant): DocLink {
  return {
    id: 12,
    project_id: 1,
    page_id: 5,
    anchor: "link-12",
    kind: variant.kind === "append" ? "append" : "task",
    status: "queued",
    plan_id: null,
    task_id: variant.task_id ?? null,
    author: "owner",
    author_name: "Владелец",
    excerpt: "Второй абзац",
    variant,
    error: null,
    created: T0,
    updated: T0,
  };
}

function setupApi(opts: { body?: string; links?: DocMarginLink[]; viewer?: boolean; extra?: Record<string, unknown> } = {}) {
  const doc = workDoc({ body: opts.body ?? BODY });
  return mockApi({
    "GET /api/health": opts.viewer
      ? () => json({ error: "forbidden", message: "только владельцу" }, 403)
      : { ok: true, service: "sheberhana", version: "0.2.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    ...(opts.viewer
      ? {
          "GET /api/me": {
            actor: { kind: "user", user_id: 2, name: "Аня" },
            user: {
              id: 2,
              name: "Аня",
              telegram_user_id: 77,
              telegram_username: "anya",
              disabled: false,
              created: T0,
              is_owner: false,
            },
            projects: [{ id: 1, name: "alpha", role: "viewer" }],
          },
        }
      : {}),
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/docs": [],
    [`GET ${DOC}`]: doc,
    [`PUT ${DOC}`]: async (req: Request) => {
      const payload = (await req.json()) as { body: string; base_version: number };
      return json(workDoc({ body: payload.body, version: payload.base_version + 1 }));
    },
    [`GET ${DOC}/margin`]: { links: opts.links ?? [] },
    "GET /api/projects/1/tasks": [],
    "GET /api/tasks": [],
    "GET /api/projects/1/runners": [],
    [`POST ${SUGGEST}`]: { variants: [V_TASK], run_id: 3 },
    [`POST ${CHOOSE}`]: async (req: Request) => {
      const payload = (await req.json()) as { variant: DocVariant };
      return json({ link: docLink(payload.variant), anchor: "link-12" });
    },
    ...opts.extra,
  });
}

function mockClipboard(overrides: Partial<{ writeText: (t: string) => Promise<void>; readText: () => Promise<string> }> = {}) {
  const writeText = vi.fn(overrides.writeText ?? (async () => {}));
  const readText = vi.fn(overrides.readText ?? (async () => ""));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText, readText },
  });
  return { writeText, readText };
}

async function openDoc(expectedBody = BODY): Promise<HTMLTextAreaElement> {
  const box = (await screen.findByRole("textbox", { name: "Текст документа" })) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe(expectedBody));
  return box;
}

function openContextMenuAt(box: HTMLTextAreaElement, start: number, end = start) {
  box.focus();
  box.setSelectionRange(start, end);
  fireEvent.contextMenu(box, { clientX: 120, clientY: 80 });
}

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
  mac = true;
  mockClipboard();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
});

describe("readContextSnapshot и tasksForPara", () => {
  test("определяет абзац, выделение и пустую строку", () => {
    expect(readContextSnapshot(BODY, 17, 17)).toEqual({
      selStart: 17,
      selEnd: 17,
      selectedText: "",
      para: 1,
      hasTaskTarget: true,
    });
    expect(readContextSnapshot(BODY, 0, 6)).toEqual({
      selStart: 0,
      selEnd: 6,
      selectedText: "Первый",
      para: 0,
      hasTaskTarget: true,
    });
    expect(readContextSnapshot("", 0, 0)).toEqual({
      selStart: 0,
      selEnd: 0,
      selectedText: "",
      para: null,
      hasTaskTarget: false,
    });
    // Пустая строка между абзацами без выделения — цели для задач нет.
    const blank = "Первый\n\n\nВторой";
    expect(readContextSnapshot(blank, 7, 7)).toEqual({
      selStart: 7,
      selEnd: 7,
      selectedText: "",
      para: null,
      hasTaskTarget: false,
    });
  });

  test("tasksForPara берёт уникальные задачи с task_id и безопасно работает с именами прототипа", () => {
    const placed: PlacedLink[] = [
      { para: 1, link: marginLink({ id: 1, task_id: null, task: null }) },
      { para: 1, link: marginLink({ id: 2, task_id: "constructor", task: { id: "constructor", title: "Первая", status: "new", owner: null } }) },
      { para: 1, link: marginLink({ id: 3, task_id: "constructor", task: { id: "constructor", title: "Дубль", status: "new", owner: null } }) },
      { para: 1, link: marginLink({ id: 4, task_id: "toString", task: null, variant: { kind: "task", title: "Без задачи", summary: "" } }) },
      { para: 0, link: marginLink({ id: 5, task_id: "SPR-1-OTHER" }) },
    ];
    expect(tasksForPara(placed, 1)).toEqual([
      { id: "constructor", title: "Первая" },
      { id: "toString", title: "Без задачи" },
    ]);
    expect(tasksForPara(placed, null)).toEqual([]);
  });
});

describe("discussTextOf", () => {
  test("выделение — оно само; без выделения — текст абзаца; вне абзаца или пробелы — пусто", () => {
    expect(discussTextOf(BODY, { selectedText: "абзац\n\nВторой", para: 0 })).toBe("абзац\n\nВторой");
    expect(discussTextOf(BODY, { selectedText: "", para: 1 })).toBe("Второй абзац");
    expect(discussTextOf(BODY, { selectedText: "  ", para: 2 })).toBe("Третий абзац");
    expect(discussTextOf(BODY, { selectedText: "", para: null })).toBe("");
    expect(discussTextOf(BODY, { selectedText: "", para: 9 })).toBe("");
  });
});

describe("pasteRange", () => {
  const snap = { selStart: 4, selEnd: 8 };

  test("текст не менялся — место из снимка, даже если курсор поля сейчас в другом месте", () => {
    expect(pasteRange({ value: "0123456789", selectionStart: 1, selectionEnd: 1 }, snap, "0123456789")).toEqual([4, 8]);
  });

  test("текст поменялся — текущее выделение поля; смещения не выходят за длину текста", () => {
    expect(pasteRange({ value: "ab0123456789", selectionStart: 2, selectionEnd: 3 }, snap, "0123456789")).toEqual([2, 3]);
    expect(pasteRange({ value: "abc", selectionStart: 9, selectionEnd: 5 }, snap, "0123456789")).toEqual([3, 3]);
  });
});

describe("DocPage: контекстное меню", () => {
  test("правый клик в абзаце без метки: нужные пункты и нет «Дописать в задачу»; на панели форматирования меню не открывается", async () => {
    setupApi();
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    // Правый клик на панели форматирования не должен открывать меню документа.
    const boldBtn = await screen.findByRole("button", { name: "Жирный" });
    fireEvent.contextMenu(boldBtn);
    expect(screen.queryByRole("menu")).toBeNull();

    const pos = BODY.indexOf("Второй абзац") + 2;
    openContextMenuAt(box, pos);

    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((el) => el.textContent)).toEqual([
      "Предложить задачу⌘K",
      "Сделать задачей сразу",
      "Обсудить в чате",
      "Копировать⌘C",
      "Вставить⌘V",
    ]);
    expect(within(menu).getByRole("menuitem", { name: "Обсудить в чате" }).getAttribute("aria-disabled")).toBeNull();
    expect(within(menu).queryByText(/Дописать в/)).toBeNull();
    // Без выделения «Копировать» неактивно, остальные активны.
    expect(within(menu).getByRole("menuitem", { name: "Копировать" }).getAttribute("aria-disabled")).toBe("true");
    expect(within(menu).getByRole("menuitem", { name: "Предложить задачу" }).getAttribute("aria-disabled")).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Вставить" }).getAttribute("aria-disabled")).toBeNull();
  });

  test("не-Mac показывает Ctrl+K / Ctrl+C / Ctrl+V; пустой абзац без выделения отключает пункты задач", async () => {
    mac = false;
    setupApi({ body: "" });
    renderAt("/p/1/docs/5");
    const box = await openDoc("");

    openContextMenuAt(box, 0);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Предложить задачу" }).textContent).toBe("Предложить задачуCtrl+K");
    expect(within(menu).getByRole("menuitem", { name: "Копировать" }).textContent).toBe("КопироватьCtrl+C");
    expect(within(menu).getByRole("menuitem", { name: "Вставить" }).textContent).toBe("ВставитьCtrl+V");
    expect(within(menu).getByRole("menuitem", { name: "Предложить задачу" }).getAttribute("aria-disabled")).toBe("true");
    expect(within(menu).getByRole("menuitem", { name: "Сделать задачей сразу" }).getAttribute("aria-disabled")).toBe("true");
    // пустой абзац — обсуждать нечего
    expect(within(menu).getByRole("menuitem", { name: "Обсудить в чате" }).getAttribute("aria-disabled")).toBe("true");
    expect(within(menu).getByRole("menuitem", { name: "Копировать" }).getAttribute("aria-disabled")).toBe("true");
    expect(within(menu).getByRole("menuitem", { name: "Вставить" }).getAttribute("aria-disabled")).toBeNull();
  });

  test("правый клик в абзаце с одной меткой задачи: есть «Дописать в <ID>», выбор шлёт choose с kind: append и этим task_id", async () => {
    const bodyWithAnchor = "Первый абзац\n\nВторой абзац <!--sheber:SPR-56-WEB-BTN-->\n\nТретий абзац";
    const { calls } = setupApi({
      body: bodyWithAnchor,
      links: [
        marginLink({ id: 1, anchor: "SPR-56-WEB-BTN", task_id: "SPR-56-WEB-BTN" }),
        marginLink({ id: 2, anchor: "link-2", task_id: null, task: null }),
      ],
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    await screen.findByText("SPR-56-WEB-BTN");

    const pos = BODY.indexOf("Второй абзац") + 3;
    openContextMenuAt(box, pos);

    const menu = await screen.findByRole("menu");
    const appendItem = within(menu).getByRole("menuitem", { name: "Дописать в SPR-56-WEB-BTN" });
    fireEvent.click(appendItem);

    await waitFor(() => expect(sent(calls, "POST", CHOOSE)).toHaveLength(1));
    expect(sent(calls, "POST", CHOOSE)[0]!.body).toEqual({
      text: "Второй абзац",
      variant: { kind: "append", task_id: "SPR-56-WEB-BTN", title: "Кнопка в шапке", summary: "" },
    });
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  test("несколько меток задач у абзаца: подменю «Дописать в задачу…» со списком «ID — заголовок»", async () => {
    const bodyWithAnchors = "Первый абзац\n\nВторой абзац <!--sheber:SPR-56-A--> <!--sheber:SPR-56-B-->\n\nТретий абзац";
    const { calls } = setupApi({
      body: bodyWithAnchors,
      links: [
        marginLink({ id: 1, anchor: "SPR-56-A", task_id: "SPR-56-A", task: { id: "SPR-56-A", title: "Первая задача", status: "new", owner: null } }),
        marginLink({ id: 2, anchor: "SPR-56-B", task_id: "SPR-56-B", task: { id: "SPR-56-B", title: "Вторая задача", status: "work", owner: null } }),
      ],
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    await screen.findByText("SPR-56-A");

    const pos = BODY.indexOf("Второй абзац") + 2;
    openContextMenuAt(box, pos);

    const menu = await screen.findByRole("menu");
    const subTrigger = within(menu).getByRole("menuitem", { name: "Дописать в задачу…" });
    subTrigger.focus();
    fireEvent.keyDown(subTrigger, { key: "ArrowRight" });

    const second = await screen.findByRole("menuitem", { name: "SPR-56-B — Вторая задача" });
    expect(screen.getByRole("menuitem", { name: "SPR-56-A — Первая задача" })).toBeTruthy();
    fireEvent.click(second);

    await waitFor(() => expect(sent(calls, "POST", CHOOSE)).toHaveLength(1));
    expect(sent(calls, "POST", CHOOSE)[0]!.body).toEqual({
      text: "Второй абзац",
      variant: { kind: "append", task_id: "SPR-56-B", title: "Вторая задача", summary: "" },
    });
  });

  test("«Предложить задачу» шлёт suggest с абзацем/выделением и открывает панель; «Сделать задачей сразу» шлёт choose с kind: task", async () => {
    const { calls } = setupApi();
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    // Без выделения — абзац под курсором.
    const pos = BODY.indexOf("Второй абзац") + 2;
    openContextMenuAt(box, pos);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Предложить задачу" }));

    await waitFor(() => expect(sent(calls, "POST", SUGGEST)).toHaveLength(1));
    expect(sent(calls, "POST", SUGGEST)[0]!.body).toEqual({ text: "Второй абзац", before: "Первый абзац" });
    expect(await screen.findByRole("listbox", { name: "Варианты" })).toBeTruthy();

    // С выделением через два абзаца — «Сделать задачей сразу» шлёт choose с kind: task.
    const selStart = BODY.indexOf("Второй");
    const selEnd = BODY.length;
    openContextMenuAt(box, selStart, selEnd);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Сделать задачей сразу" }));

    await waitFor(() => expect(sent(calls, "POST", CHOOSE)).toHaveLength(1));
    expect(sent(calls, "POST", CHOOSE)[0]!.body).toEqual({
      text: "Второй абзац\n\nТретий абзац",
      variant: { kind: "task", title: "Второй абзац", summary: "" },
    });
  });

  test("«Копировать» пишет выделение в буфер; «Вставить» вставляет текст буфера на место курсора и он уходит в сохранение", async () => {
    const { calls } = setupApi();
    const { writeText, readText } = mockClipboard({
      readText: async () => " (вставка)",
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    // Копировать выделение.
    const start = BODY.indexOf("Второй");
    const end = start + "Второй абзац".length;
    openContextMenuAt(box, start, end);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Копировать" }));

    expect(writeText).toHaveBeenCalledWith("Второй абзац");
    await waitFor(() => {
      expect(document.activeElement).toBe(box);
      expect(box.selectionStart).toBe(start);
      expect(box.selectionEnd).toBe(end);
    });

    // Вставить на место курсора и проверить автосохранение.
    vi.useFakeTimers();
    const caret = BODY.indexOf("Первый абзац") + "Первый абзац".length;
    openContextMenuAt(box, caret);
    fireEvent.click(screen.getByRole("menuitem", { name: "Вставить" }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(readText).toHaveBeenCalledTimes(1);
    const expected = "Первый абзац (вставка)\n\nВторой абзац\n\nТретий абзац";
    expect(box.value).toBe(expected);
    // replaceRange ставит курсор после перерисовки React — в следующем кадре.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(caret + " (вставка)".length);
    expect(box.selectionEnd).toBe(caret + " (вставка)".length);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });
    expect(sent(calls, "PUT", DOC).map((c) => c.body)).toEqual([{ body: expected, base_version: 2 }]);
  });

  test("ошибка доступа к буферу обмена показывает видимое сообщение, а не молчит", async () => {
    setupApi();
    mockClipboard({
      readText: async () => {
        throw new Error("нет доступа к буферу");
      },
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    openContextMenuAt(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));

    expect(await screen.findByText("Не удалось вставить")).toBeTruthy();
    expect(await screen.findByText("нет доступа к буферу")).toBeTruthy();
    expect(box.value).toBe(BODY);
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  test("пустой буфер: «Вставить» не трогает текст и не стирает выделение", async () => {
    setupApi();
    const { readText } = mockClipboard({ readText: async () => "" });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    const start = BODY.indexOf("Второй");
    openContextMenuAt(box, start, start + "Второй".length);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(box.value).toBe(BODY);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe(start);
    expect(box.selectionEnd).toBe(start + "Второй".length);
  });

  test("readText бросает синхронно: видимая ошибка, текст и выделение на месте", async () => {
    setupApi();
    mockClipboard({
      readText: () => {
        throw new Error("буфер сломан");
      },
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    openContextMenuAt(box, 0, 6);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));

    expect(await screen.findByText("Не удалось вставить")).toBeTruthy();
    expect(await screen.findByText("буфер сломан")).toBeTruthy();
    expect(box.value).toBe(BODY);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe(6);
  });

  test("отказ буфера при копировании показывает «Не удалось скопировать», выделение остаётся", async () => {
    setupApi();
    const { writeText } = mockClipboard({
      writeText: async () => {
        throw new Error("запись в буфер запрещена");
      },
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    openContextMenuAt(box, 0, 6);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Копировать" }));

    expect(writeText).toHaveBeenCalledWith("Первый");
    expect(await screen.findByText("Не удалось скопировать")).toBeTruthy();
    expect(await screen.findByText("запись в буфер запрещена")).toBeTruthy();
    expect(box.value).toBe(BODY);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe(6);
  });

  test("браузер без writeText/readText: «Буфер обмена недоступен» и при копировании, и при вставке", async () => {
    setupApi();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {} });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    openContextMenuAt(box, 0, 6);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Копировать" }));
    expect(await screen.findByText("Не удалось скопировать")).toBeTruthy();
    expect(await screen.findByText("Буфер обмена недоступен")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    openContextMenuAt(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));
    expect(await screen.findByText("Не удалось вставить")).toBeTruthy();
    expect(box.value).toBe(BODY);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe(3);
    expect(box.selectionEnd).toBe(3);
  });

  test("«Вставить» поверх выделения заменяет выделенный кусок", async () => {
    setupApi();
    mockClipboard({ readText: async () => "Новый" });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    const start = BODY.indexOf("Второй");
    openContextMenuAt(box, start, start + "Второй".length);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));

    const expected = "Первый абзац\n\nНовый абзац\n\nТретий абзац";
    await waitFor(() => expect(box.value).toBe(expected));
    await waitFor(() => {
      expect(document.activeElement).toBe(box);
      expect(box.selectionStart).toBe(start + "Новый".length);
      expect(box.selectionEnd).toBe(start + "Новый".length);
    });
  });

  test("текст правили, пока браузер отдавал буфер: вставка идёт на текущее место курсора, а не по старым смещениям", async () => {
    setupApi();
    let release: (text: string) => void = () => {};
    mockClipboard({
      readText: () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    });
    renderAt("/p/1/docs/5");
    const box = await openDoc();

    // Меню открыто на выделенном «Второй»; до ответа буфера пользователь дописал текст в начало документа.
    const start = BODY.indexOf("Второй");
    openContextMenuAt(box, start, start + "Второй".length);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const edited = `Вступление. ${BODY}`;
    fireEvent.change(box, { target: { value: edited } });
    await waitFor(() => expect(box.value).toBe(edited));
    const caret = "Вступление.".length;
    box.setSelectionRange(caret, caret);

    await act(async () => {
      release(" Ещё.");
      await Promise.resolve();
    });

    // Старые смещения (start..start+6) в новом тексте попали бы внутрь «Первый абзац» и затёрли бы его.
    await waitFor(() => expect(box.value).toBe(`Вступление. Ещё. ${BODY}`));
  });

  describe("смена документа, пока браузер отдаёт буфер", () => {
    const DOC6 = "/api/projects/1/docs/6";

    function setupTwoDocs(body6: string) {
      const put6 = vi.fn();
      const api = setupApi({
        extra: {
          [`GET ${DOC6}`]: workDoc({ id: 6, title: "Чужой документ", body: body6 }),
          [`PUT ${DOC6}`]: async (req: Request) => {
            const payload = (await req.json()) as { body: string; base_version: number };
            put6(payload.body);
            return json(workDoc({ id: 6, body: payload.body, version: payload.base_version + 1 }));
          },
          [`GET ${DOC6}/margin`]: { links: [] },
        },
      });
      return { ...api, put6 };
    }

    function heldClipboard() {
      let release: (text: string) => void = () => {};
      const { readText } = mockClipboard({
        readText: () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      });
      return { readText, release: (text: string) => release(text) };
    }

    async function shownDoc(id: number, body: string): Promise<HTMLTextAreaElement> {
      await waitFor(() => expect(document.querySelector(`[data-doc-id="${id}"]`)).not.toBeNull());
      return openDoc(body);
    }

    test("другой документ уже в кэше (поле то же самое): вставка в него не попадает и не сохраняется", async () => {
      // Тот же текст, что и в исходном документе: сверка текста поля разницу не увидит — только номер документа.
      const { calls, put6 } = setupTwoDocs(BODY);
      const clip = heldClipboard();
      const { router } = renderAt("/p/1/docs/6");
      await shownDoc(6, BODY);
      await act(async () => {
        await router.navigate("/p/1/docs/5");
      });
      const box = await shownDoc(5, BODY);

      openContextMenuAt(box, 3);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));
      await waitFor(() => expect(clip.readText).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      await act(async () => {
        await router.navigate("/p/1/docs/6");
      });
      const other = await shownDoc(6, BODY);
      // Поле без key пережило смену документа — тот самый случай из замечания.
      expect(other).toBe(box);

      await act(async () => {
        clip.release(" (вставка)");
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(other.value).toBe(BODY);
      await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_DELAY_MS + 100));
      expect(put6).not.toHaveBeenCalled();
      expect(sent(calls, "PUT", DOC)).toHaveLength(0);
      expect(other.value).toBe(BODY);
    });

    test("другой документ грузится заново (поле новое): вставка в него не попадает и не сохраняется", async () => {
      const body6 = "Чужой текст";
      const { calls, put6 } = setupTwoDocs(body6);
      const clip = heldClipboard();
      const { router } = renderAt("/p/1/docs/5");
      const box = await openDoc();

      openContextMenuAt(box, 3);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));
      await waitFor(() => expect(clip.readText).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      await act(async () => {
        await router.navigate("/p/1/docs/6");
      });
      const other = await shownDoc(6, body6);
      other.focus();
      other.setSelectionRange(0, 0);

      await act(async () => {
        clip.release(" (вставка)");
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(other.value).toBe(body6);
      await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_DELAY_MS + 100));
      expect(put6).not.toHaveBeenCalled();
      expect(sent(calls, "PUT", DOC)).toHaveLength(0);
      expect(other.value).toBe(body6);
    });

    test("документ тот же: вставка после ожидания буфера по-прежнему проходит", async () => {
      setupTwoDocs("Чужой текст");
      const clip = heldClipboard();
      renderAt("/p/1/docs/5");
      const box = await openDoc();

      openContextMenuAt(box, 3);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Вставить" }));
      await waitFor(() => expect(clip.readText).toHaveBeenCalledTimes(1));

      await act(async () => {
        clip.release("!");
        await Promise.resolve();
      });
      await waitFor(() => expect(box.value).toBe(`${BODY.slice(0, 3)}!${BODY.slice(3)}`));
    });
  });

  test("наблюдатель видит только «Копировать»", async () => {
    const { writeText } = mockClipboard();
    setupApi({ viewer: true });
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    await waitFor(() => expect(box.readOnly).toBe(true));

    openContextMenuAt(box, 0, 6);
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toBe("Копировать⌘C");
    expect(within(menu).queryByRole("menuitem", { name: "Вставить" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Предложить задачу" })).toBeNull();
    // чаты — только владельцу: человеку со своим входом «Обсудить в чате» не показываем
    expect(within(menu).queryByRole("menuitem", { name: "Обсудить в чате" })).toBeNull();

    fireEvent.click(items[0]!);
    expect(writeText).toHaveBeenCalledWith("Первый");
  });

  test("клавиатура: Shift+F10 открывает меню, ↓ + Enter выбирает пункт, Esc закрывает и возвращает фокус и выделение в textarea", async () => {
    const { calls } = setupApi();
    renderAt("/p/1/docs/5");
    const box = await openDoc();
    const user = userEvent.setup();

    // Открытие через Shift+F10 и закрытие по Esc с сохранением фокуса и выделения.
    const selStart = BODY.indexOf("Второй");
    const selEnd = selStart + 6;
    box.focus();
    box.setSelectionRange(selStart, selEnd);
    fireEvent.keyDown(box, { key: "F10", shiftKey: true });

    expect(await screen.findByRole("menu")).toBeTruthy();
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(selStart);
    expect(box.selectionEnd).toBe(selEnd);

    // Открытие и выбор второго пункта («Сделать задачей сразу») стрелкой ↓ + Enter.
    openContextMenuAt(box, selStart, selEnd);
    await screen.findByRole("menu");
    // После работы с клавиатурой Radix сразу ставит фокус на первый пункт.
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Предложить задачу⌘K"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Сделать задачей сразу");
    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(sent(calls, "POST", CHOOSE)).toHaveLength(1));
    expect(sent(calls, "POST", CHOOSE)[0]!.body).toEqual({
      text: "Второй абзац",
      variant: { kind: "task", title: "Второй абзац", summary: "" },
    });
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(selStart);
    expect(box.selectionEnd).toBe(selEnd);
  });
});
