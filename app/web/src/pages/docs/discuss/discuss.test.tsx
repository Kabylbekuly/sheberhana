import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { docQuoteDraft, type ChatView, type WorkDoc } from "@sheberhana/shared";

import { FakeSocket, json, mockApi, renderAt, sent } from "../../../test/helpers.tsx";
import { agent, project } from "../../../test/fixtures.ts";
import { parseParaParam } from "./useParaFocus.ts";

const T0 = "2026-12-03 10:00:00";
const DOC = "/api/projects/1/docs/5";
const CHATS = "/api/projects/1/chats";
const BODY = "Первый абзац\n\nВторой абзац\nс продолжением\n\nТретий абзац";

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

function chatView(id: number): ChatView {
  return {
    id,
    project_id: 1,
    title: "Обсуждение: План релиза",
    agent_id: null,
    archived: false,
    created: T0,
    updated: T0,
    agent_name: null,
    engine: null,
    model: null,
    spent_usd: 0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setupApi(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.2.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/docs": [],
    [`GET ${DOC}`]: workDoc(),
    [`GET ${DOC}/margin`]: { links: [] },
    "GET /api/projects/1/docs/6": workDoc({ id: 6, title: "Другой", body: "Чужой абзац" }),
    "GET /api/projects/1/docs/6/margin": { links: [] },
    "GET /api/projects/1/tasks": [],
    "GET /api/tasks": [],
    "GET /api/projects/1/runners": [],
    [`POST ${CHATS}`]: () => json({ id: 9, project_id: 1, title: "Обсуждение: План релиза", agent_id: null, archived: false, created: T0, updated: T0 }),
    // страница нового чата
    "GET /api/agents": [agent({ id: 3, name: "dev-1", model: "opus" })],
    "GET /api/projects/1/chat-settings": { agent_id: null, main_agent_id: 3 },
    "GET /api/roles": [],
    "GET /api/models": [],
    [`GET ${CHATS}`]: [],
    [`GET ${CHATS}/9`]: chatView(9),
    [`GET ${CHATS}/9/messages`]: { items: [], next_before: null },
    [`GET ${CHATS}/9/turn`]: { chat_id: 9, state: "idle", run_id: null, queued: 0 },
    [`GET ${CHATS}/9/links`]: { links: [], confirms: [] },
    [`GET ${CHATS}/9/roles`]: [],
    [`GET ${CHATS}/9/critique`]: { chat_id: 9, running: [] },
    ...extra,
  });
}

async function openDoc(expected = BODY): Promise<HTMLTextAreaElement> {
  const box = (await screen.findByRole("textbox", { name: "Текст документа" })) as HTMLTextAreaElement;
  await waitFor(() => expect(box.value).toBe(expected));
  return box;
}

function discussFromMenu(box: HTMLTextAreaElement, start: number, end = start) {
  box.focus();
  box.setSelectionRange(start, end);
  fireEvent.contextMenu(box, { clientX: 120, clientY: 80 });
}

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
});

describe("parseParaParam", () => {
  test("целое ≥ 0 в пределах абзацев; остальное — null", () => {
    expect(parseParaParam("0", 3)).toBe(0);
    expect(parseParaParam("2", 3)).toBe(2);
    expect(parseParaParam("3", 3)).toBeNull();
    expect(parseParaParam("-1", 3)).toBeNull();
    expect(parseParaParam("1.5", 3)).toBeNull();
    expect(parseParaParam("1e1", 3)).toBeNull();
    expect(parseParaParam(" 1", 3)).toBeNull();
    expect(parseParaParam("", 3)).toBeNull();
    expect(parseParaParam("constructor", 3)).toBeNull();
    expect(parseParaParam("99999999999999999999", 3)).toBeNull();
    expect(parseParaParam(null, 3)).toBeNull();
  });
});

describe("«Обсудить в чате» из контекстного меню", () => {
  test("новый чат с названием документа, переход, цитата абзаца черновиком в поле ввода; сообщение не отправлено", async () => {
    const { calls } = setupApi();
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    discussFromMenu(box, BODY.indexOf("с продолжением") + 2);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));

    await waitFor(() => expect(sent(calls, "POST", CHATS)).toHaveLength(1));
    expect(sent(calls, "POST", CHATS)[0]!.body).toEqual({ title: "Обсуждение: План релиза" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/c/9"));

    const draft = docQuoteDraft({ pid: 1, docId: 5, title: "План релиза", para: 1, text: "Второй абзац\nс продолжением" });
    expect(draft.startsWith("Из документа [«План релиза»](/p/1/docs/5?para=1), абзац 2:")).toBe(true);
    const field = (await screen.findByRole("textbox", { name: "Сообщение" })) as HTMLTextAreaElement;
    await waitFor(() => expect(field.value).toBe(draft));
    // состояние перехода стёрто — перезагрузка не вернёт черновик
    await waitFor(() => expect(router.state.location.state).toBeNull());
    expect(field.value).toBe(draft);
    expect(sent(calls, "POST", `${CHATS}/9/messages`)).toHaveLength(0);
  });

  test("с выделением в цитату уходит выделенный текст", async () => {
    setupApi();
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    const from = BODY.indexOf("абзац\nс");
    discussFromMenu(box, from, from + "абзац".length);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));

    const field = (await screen.findByRole("textbox", { name: "Сообщение" })) as HTMLTextAreaElement;
    expect(router.state.location.pathname).toBe("/p/1/c/9");
    await waitFor(() =>
      expect(field.value).toBe(docQuoteDraft({ pid: 1, docId: 5, title: "План релиза", para: 1, text: "абзац" })),
    );
  });

  test("нет основной модели (409): видимая ошибка, остаёмся в документе; повтор снова доступен", async () => {
    const { calls } = setupApi({
      [`POST ${CHATS}`]: () => json({ error: "conflict", message: "не выбрана основная модель проекта" }, 409),
    });
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    discussFromMenu(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));

    expect(await screen.findByText("Чат не создан")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/p/1/docs/5");

    discussFromMenu(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));
    await waitFor(() => expect(sent(calls, "POST", CHATS)).toHaveLength(2));
  });

  test("пока чат создаётся, повторный выбор не плодит чатов", async () => {
    const answer = deferred<Response>();
    const { calls } = setupApi({ [`POST ${CHATS}`]: () => answer.promise });
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    discussFromMenu(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));
    await waitFor(() => expect(sent(calls, "POST", CHATS)).toHaveLength(1));
    discussFromMenu(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));

    await act(async () => {
      answer.resolve(json({ id: 9, project_id: 1, title: "Обсуждение: План релиза", agent_id: null, archived: false, created: T0, updated: T0 }));
      await answer.promise;
    });
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/c/9"));
    expect(sent(calls, "POST", CHATS)).toHaveLength(1);
  });

  test("пока чат создавался, открыли другой документ — не уводим в чат", async () => {
    const answer = deferred<Response>();
    const { calls } = setupApi({ [`POST ${CHATS}`]: () => answer.promise });
    const { router } = renderAt("/p/1/docs/5");
    const box = await openDoc();

    discussFromMenu(box, 3);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Обсудить в чате" }));
    await waitFor(() => expect(sent(calls, "POST", CHATS)).toHaveLength(1));

    await act(() => router.navigate("/p/1/docs/6"));
    await openDoc("Чужой абзац");
    await act(async () => {
      answer.resolve(json({ id: 9, project_id: 1, title: "Обсуждение: План релиза", agent_id: null, archived: false, created: T0, updated: T0 }));
      await answer.promise;
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(router.state.location.pathname).toBe("/p/1/docs/6");
  });
});

describe("ссылка назад: ?para=<n>", () => {
  test("документ открывается с фокусом и курсором в начале абзаца", async () => {
    setupApi();
    renderAt("/p/1/docs/5?para=2");
    const box = await openDoc();
    await waitFor(() => expect(document.activeElement).toBe(box));
    const at = BODY.indexOf("Третий абзац");
    expect(box.selectionStart).toBe(at);
    expect(box.selectionEnd).toBe(at);
  });

  test("прокрутка к абзацу: отметка в зеркале на месте абзаца, scrollIntoView один раз, зеркало убрано", async () => {
    // в jsdom scrollIntoView нет — подставляем, чтобы ветка прокрутки выполнилась
    const seen: { mark: Element; mirrorText: string; inDom: boolean; opts: unknown }[] = [];
    const scroll = vi.fn(function (this: Element, opts?: unknown) {
      seen.push({ mark: this, mirrorText: this.parentElement?.textContent ?? "", inDom: this.isConnected, opts });
    });
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scroll, configurable: true, writable: true });
    try {
      setupApi();
      renderAt("/p/1/docs/5?para=2");
      const box = await openDoc();
      await waitFor(() => expect(document.activeElement).toBe(box));
      expect(scroll).toHaveBeenCalledTimes(1);
      const at = BODY.indexOf("Третий абзац");
      expect(seen[0]!.inDom).toBe(true);
      expect(seen[0]!.mirrorText).toBe(`${BODY.slice(0, at)}${String.fromCharCode(0x200b)}`);
      expect(seen[0]!.opts).toEqual({ block: "center" });
      // зеркало снято после прокрутки
      expect(seen[0]!.mark.isConnected).toBe(false);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  test("курсор ставится один раз: дальше владелец двигает его сам", async () => {
    setupApi({ [`PUT ${DOC}`]: (req: Request) => req.json().then((b: { body: string }) => json(workDoc({ body: b.body, version: 3 }))) });
    renderAt("/p/1/docs/5?para=1");
    const box = await openDoc();
    await waitFor(() => expect(box.selectionStart).toBe(BODY.indexOf("Второй")));
    box.setSelectionRange(0, 0);
    fireEvent.change(box, { target: { value: `${BODY}!` } });
    await waitFor(() => expect(box.value).toBe(`${BODY}!`));
    expect(box.selectionStart).not.toBe(BODY.indexOf("Второй"));
  });

  test.each(["7", "-1", "abc", "1.5", ""])("неверный para=%s — документ открывается как обычно", async (raw) => {
    setupApi();
    renderAt(`/p/1/docs/5?para=${raw}`);
    const box = await openDoc();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.activeElement).not.toBe(box);
    expect(box.value).toBe(BODY);
  });
});
