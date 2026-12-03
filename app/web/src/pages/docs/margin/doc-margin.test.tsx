import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DocMarginLink, WorkDoc } from "@sheberhana/shared";

import { connectEvents } from "../../../events.ts";
import { FakeSocket, json, mockApi, newClient, renderAt, sent } from "../../../test/helpers.tsx";
import { project, task } from "../../../test/fixtures.ts";
import { mirrorParts, stackLabels } from "./measure.ts";
import { patchMarginTask, placeLinks } from "./useDocMargin.ts";

const T0 = "2026-12-02 10:00:00";
const MARGIN = "/api/projects/1/docs/5/margin";

function workDoc(over: Partial<WorkDoc> = {}): WorkDoc {
  return {
    id: 5,
    project_id: 1,
    title: "План релиза",
    body: "Первый абзац <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац <!--sheber:link-7-->\n\nТретий абзац",
    version: 2,
    updated: T0,
    updated_by: "owner",
    updated_by_name: "Владелец",
    ...over,
  };
}

function link(over: Partial<DocMarginLink> & Pick<DocMarginLink, "id" | "anchor">): DocMarginLink {
  return {
    project_id: 1,
    page_id: 5,
    kind: "task",
    status: "created",
    plan_id: null,
    task_id: null,
    author: "owner",
    author_name: "Владелец",
    excerpt: "абзац",
    variant: { kind: "task", title: "Вариант", summary: "" },
    error: null,
    created: T0,
    updated: T0,
    task: null,
    ...over,
  };
}

const LINK_A = link({
  id: 1,
  anchor: "SPR-1-WEB-A",
  task_id: "SPR-1-WEB-A",
  task: { id: "SPR-1-WEB-A", title: "Первая", status: "new", owner: "auto-1" },
});
const LINK_PENDING = link({ id: 7, anchor: "link-7", status: "planning" });
const LINK_GONE = link({
  id: 9,
  anchor: "SPR-1-WEB-Z",
  task_id: "SPR-1-WEB-Z",
  task: { id: "SPR-1-WEB-Z", title: "Потерянная", status: "done", owner: null },
});

const TASK_A = task({ id: "SPR-1-WEB-A", title: "Первая", status: "new" });

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/docs": [],
    "GET /api/projects/1/docs/5": workDoc(),
    "PUT /api/projects/1/docs/5": async (req: Request) => {
      const body = (await req.json()) as { body: string; base_version: number };
      return json(workDoc({ body: body.body, version: body.base_version + 1 }));
    },
    [`GET ${MARGIN}`]: { links: [LINK_A, LINK_PENDING, LINK_GONE] },
    "GET /api/projects/1/tasks": [TASK_A],
    "GET /api/tasks": [TASK_A],
    "GET /api/projects/1/runners": [],
    "GET /api/projects/1/tasks?parent=SPR-1-WEB-A": [],
    "GET /api/projects/1/tasks/SPR-1-WEB-A": { ...TASK_A, body: "Описание A", events: [] },
    ...extra,
  });
}

/** Верх абзаца в зеркальном блоке: 100 px на абзац (jsdom не считает раскладку). */
function mockLayout() {
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    const para = this.getAttribute("data-mirror-para");
    return para === null ? 0 : Number(para) * 100 + 10;
  });
}

const labelAt = (para: number) => document.querySelector<HTMLElement>(`[data-slot="doc-margin-labels"] li[data-para="${para}"]`);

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

describe("функции полей", () => {
  test("mirrorParts: отметка перед каждым абзацем", () => {
    expect(mirrorParts("\nА\nБ\n\nВ")).toEqual([
      { kind: "text", text: "\n" },
      { kind: "para", para: 0 },
      { kind: "text", text: "А\nБ\n\n" },
      { kind: "para", para: 1 },
      { kind: "text", text: "В" },
    ]);
  });

  test("stackLabels: метки одного абзаца столбиком, наезжающие сдвигаются вниз", () => {
    expect(stackLabels([0, 0, 30, 200], [40, 40, 10, 10], 5)).toEqual([0, 45, 90, 200]);
  });

  test("placeLinks: ключи из прототипа не находят абзац", () => {
    const res = placeLinks([link({ id: 3, anchor: "constructor" })], [{ key: "SPR-1-WEB-A", para: 0 }]);
    expect(res.placed).toEqual([]);
    expect(res.detached.map((l) => l.id)).toEqual([3]);
  });

  test("patchMarginTask: чужая задача — тот же объект", () => {
    const m = { links: [LINK_A] };
    expect(patchMarginTask(m, task({ id: "SPR-1-WEB-Q" }))).toBe(m);
    expect(patchMarginTask(m, task({ id: "SPR-1-WEB-A", status: "work", owner: "auto-2" })).links[0]!.task).toEqual({
      id: "SPR-1-WEB-A",
      title: "Сделать X",
      status: "work",
      owner: "auto-2",
    });
  });
});

describe("DocPage: поля документа", () => {
  test("метка стоит у абзаца своего якоря и едет вместе с ним при правке выше", async () => {
    mockLayout();
    api();
    renderAt("/p/1/docs/5");
    const box = (await screen.findByRole("textbox", { name: "Текст документа" })) as HTMLTextAreaElement;
    await waitFor(() => expect(labelAt(0)).not.toBeNull());

    expect(labelAt(0)!.dataset.top).toBe("10");
    // та же карточка, что задача в чате: рамка chat-card, строка задачи, название ссылкой, ID, статус
    const card = labelAt(0)!.querySelector<HTMLElement>('[data-slot="chat-card"][data-card="task"]');
    expect(card).not.toBeNull();
    expect(card!.querySelector('[data-part="card-task"]')?.getAttribute("data-task")).toBe("SPR-1-WEB-A");
    expect(within(card!).getByRole("link", { name: "Первая" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
    expect(within(labelAt(0)!).getByText("SPR-1-WEB-A")).toBeTruthy();
    expect(within(labelAt(0)!).getByText("Новые")).toBeTruthy();
    expect(within(labelAt(0)!).getByText("auto-1")).toBeTruthy();
    expect(labelAt(1)!.dataset.top).toBe("110");
    expect(within(labelAt(1)!).getByText("техлид пишет задачу…")).toBeTruthy();

    fireEvent.change(box, { target: { value: "Новое начало\n\nПервый абзац\n\nВторой абзац\n\nТретий абзац" } });
    await waitFor(() => expect(labelAt(1)?.dataset.top).toBe("110"));
    expect(within(labelAt(1)!).getByText("SPR-1-WEB-A")).toBeTruthy();
    expect(labelAt(2)!.dataset.top).toBe("210");
  });

  test("зеркало textarea в обёртке, которая обрезает переполнение и не расширяет страницу", async () => {
    api();
    renderAt("/p/1/docs/5");
    await screen.findByRole("textbox", { name: "Текст документа" });
    await waitFor(() => expect(document.querySelector('[data-slot="doc-mirror"]')).not.toBeNull());
    const mirror = document.querySelector<HTMLElement>('[data-slot="doc-mirror"]')!;
    const clip = mirror.parentElement!;
    expect(clip.dataset.slot).toBe("doc-mirror-clip");
    expect(clip.classList).toContain("overflow-hidden");
    expect(clip.classList).toContain("absolute");
    expect(clip.classList).toContain("inset-0");
    expect(clip.classList).toContain("pointer-events-none");
    expect(clip.getAttribute("aria-hidden")).toBe("true");
    expect(clip.parentElement!.classList).toContain("relative");
  });

  test("дополнение и «задача не найдена» — той же карточкой", async () => {
    mockLayout();
    api({
      [`GET ${MARGIN}`]: {
        links: [
          { ...LINK_A, kind: "append" },
          link({ id: 7, anchor: "link-7", status: "created", task_id: "SPR-1-WEB-Q", task: null }),
        ],
      },
    });
    renderAt("/p/1/docs/5");
    await waitFor(() => expect(labelAt(1)).not.toBeNull());
    const first = labelAt(0)!.querySelector<HTMLElement>('[data-slot="chat-card"][data-card="task"]')!;
    expect(first.querySelector('[data-part="card-note"]')?.textContent).toBe("дополнение");
    const gone = labelAt(1)!.querySelector<HTMLElement>('[data-slot="chat-card"][data-card="task"]')!;
    expect(within(gone).getByText("SPR-1-WEB-Q")).toBeTruthy();
    expect(within(gone).getByText("задача не найдена")).toBeTruthy();
  });

  test("связь без якоря в тексте — в «Отвязанных»", async () => {
    api();
    renderAt("/p/1/docs/5");
    const section = (await screen.findByRole("heading", { name: "Отвязанные" })).closest("section")!;
    expect(within(section).getByText("SPR-1-WEB-Z")).toBeTruthy();
    expect(within(section).queryByText("SPR-1-WEB-A")).toBeNull();
  });

  test("task.changed меняет статус на полях без нового запроса", async () => {
    const { calls } = api();
    const client = newClient();
    const disconnect = connectEvents(client, { WebSocketImpl: FakeSocket });
    const sock = FakeSocket.last();
    sock.open();
    try {
      renderAt("/p/1/docs/5", { client });
      await waitFor(() => expect(labelAt(0)).not.toBeNull());
      expect(within(labelAt(0)!).getByText("Новые")).toBeTruthy();

      act(() => sock.emit({ type: "task.changed", project_id: 1, task: { ...TASK_A, status: "work", owner: "auto-3" } }));

      await waitFor(() => expect(within(labelAt(0)!).getByText("В работе")).toBeTruthy());
      expect(within(labelAt(0)!).queryByText("Новые")).toBeNull();
      const card = labelAt(0)!.querySelector<HTMLElement>('[data-slot="chat-card"][data-card="task"]')!;
      expect(within(card).getByText("В работе")).toBeTruthy();
      expect(within(labelAt(0)!).getByText("auto-3")).toBeTruthy();
      expect(sent(calls, "GET", MARGIN)).toHaveLength(1);
    } finally {
      disconnect();
    }
  });

  test("planning → kb.changed с task_id: якорь link-7 переписан на ID задачи и ушло сохранение", async () => {
    let links = [LINK_A, LINK_PENDING];
    const { calls } = api({ [`GET ${MARGIN}`]: () => json({ links }) });
    const client = newClient();
    const disconnect = connectEvents(client, { WebSocketImpl: FakeSocket });
    const sock = FakeSocket.last();
    sock.open();
    try {
      renderAt("/p/1/docs/5", { client });
      await waitFor(() => expect(labelAt(1)).not.toBeNull());
      expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(0);

      links = [
        LINK_A,
        {
          ...LINK_PENDING,
          status: "created",
          task_id: "SPR-1-WEB-C",
          task: { id: "SPR-1-WEB-C", title: "Третья", status: "new", owner: null },
        },
      ];
      act(() => sock.emit({ type: "kb.changed", project_id: 1, page_id: 5 }));

      await waitFor(() => expect(within(labelAt(1)!).getByText("SPR-1-WEB-C")).toBeTruthy());
      await waitFor(() => expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(1), { timeout: 3000 });
      const put = sent(calls, "PUT", "/api/projects/1/docs/5")[0]!.body as { body: string };
      expect(put.body).toBe("Первый абзац <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац <!--sheber:SPR-1-WEB-C-->\n\nТретий абзац");
    } finally {
      disconnect();
    }
  });

  test("клик по метке открывает карточку задачи панелью поверх документа", async () => {
    api();
    const user = userEvent.setup();
    const { router } = renderAt("/p/1/docs/5");
    await waitFor(() => expect(labelAt(0)).not.toBeNull());
    await user.click(within(labelAt(0)!).getByRole("link"));

    const panel = await screen.findByRole("dialog");
    expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A");
    expect(await within(panel).findByText("Описание A")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Текст документа" })).toBeTruthy();
  });
});
