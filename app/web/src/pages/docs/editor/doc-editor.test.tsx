import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { WorkDoc } from "@sheberhana/shared";

import { connectEvents } from "../../../events.ts";
import { FakeSocket, json, mockApi, newClient, renderAt, sent } from "../../../test/helpers.tsx";
import { project } from "../../../test/fixtures.ts";
import { MERGE_CONFLICT_MARK } from "../text/merge.ts";
import { resolvePending } from "../text/anchors.ts";
import {
  AUTOSAVE_DELAY_MS,
  insertParagraphAfter,
  useDocEditor,
  type DocEditorHandle,
} from "./useDocEditor.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECT = project({ id: 1, name: "alpha" });
const T0 = "2026-12-02 10:00:00";

function workDoc(over: Partial<WorkDoc> = {}): WorkDoc {
  return {
    id: 5,
    project_id: 1,
    title: "План релиза",
    body: "Первый абзац <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац <!--sheber:link-7-->",
    version: 2,
    updated: T0,
    updated_by: "owner",
    updated_by_name: "Владелец",
    ...over,
  };
}

function personMe(role: "member" | "viewer") {
  return {
    actor: { kind: "user", user_id: 2, name: "Аня" },
    user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", disabled: false, created: T0, is_owner: false },
    projects: [{ id: 1, name: "alpha", role }],
  };
}

function baseApi(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [PROJECT],
    "GET /api/projects/1/docs": [],
    ...extra,
  });
}

beforeEach(() => {
  localStorage.clear();
  FakeSocket.reset();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
});

async function openEditor(): Promise<HTMLTextAreaElement> {
  return (await screen.findByRole("textbox", { name: "Текст документа" })) as HTMLTextAreaElement;
}

describe("insertParagraphAfter", () => {
  test("вставляет абзац после указанного и сдвигает якоря ниже него", () => {
    const res = insertParagraphAfter(
      "Первый\n\nВторой\n\nТретий",
      [
        { key: "A", para: 0 },
        { key: "B", para: 1 },
        { key: "C", para: 2 },
      ],
      0,
      "Уточнение?",
    );
    expect(res.text).toBe("Первый\n\nУточнение?\n\nВторой\n\nТретий");
    expect(res.anchors).toEqual([
      { key: "A", para: 0 },
      { key: "B", para: 2 },
      { key: "C", para: 3 },
    ]);
  });

  test("вставка в пустой текст и в конец с переводом строки", () => {
    expect(insertParagraphAfter("", [], 0, "Вопрос?")).toEqual({ text: "Вопрос?", anchors: [] });
    const tail = insertParagraphAfter("Первый\n", [{ key: "A", para: 0 }], 0, "Второй");
    expect(tail.text).toBe("Первый\n\nВторой\n");
    expect(tail.anchors).toEqual([{ key: "A", para: 0 }]);
  });
});

describe("DocPage / DocEditor", () => {
  test("ввод → через 500 мс один PUT с base_version и якорями на месте", async () => {
    const initial = workDoc();
    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": initial,
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        const body = (await req.json()) as { body: string; base_version: number };
        return json(workDoc({ body: body.body, version: body.base_version + 1 }));
      },
    });

    renderAt("/p/1/docs/5");
    const box = await openEditor();

    expect(screen.getByRole("heading", { level: 1, name: "План релиза" })).toBeTruthy();
    expect(box.value).toBe("Первый абзац\n\nВторой абзац");
    expect(box.value).not.toContain("<!--sheber:");
    expect(screen.getByRole("status").textContent).toContain("сохранено · версия 2");

    vi.useFakeTimers();

    fireEvent.change(box, { target: { value: "Первый абзац!\n\nВторой абзац" } });
    expect(screen.getByRole("status").textContent).toContain("сохраняю…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(0);

    fireEvent.change(box, { target: { value: "Первый абзац, дополнен\n\nВторой абзац" } });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS - 1);
    });
    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    const puts = sent(calls, "PUT", "/api/projects/1/docs/5");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toEqual({
      body: "Первый абзац, дополнен <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац <!--sheber:link-7-->",
      base_version: 2,
    });
    expect(screen.getByRole("status").textContent).toContain("сохранено · версия 3");
  });

  test("одна запись в полёте: правки во время сохранения уходят следующим PUT с новой base_version", async () => {
    const initial = workDoc({ body: "Начало", version: 1 });
    let releaseFirst: (() => void) | null = null;
    let putCount = 0;

    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": initial,
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        putCount += 1;
        const payload = (await req.json()) as { body: string; base_version: number };
        if (putCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return json(workDoc({ body: payload.body, version: payload.base_version + 1 }));
      },
    });

    renderAt("/p/1/docs/5");
    const box = await openEditor();

    vi.useFakeTimers();

    fireEvent.change(box, { target: { value: "Начало 1" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });
    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(1);

    // Пока первый PUT в полёте — правим снова и ждём больше 500 мс: второй PUT не должен стартовать параллельно.
    fireEvent.change(box, { target: { value: "Начало 12" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS + 100);
    });
    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(1);

    // Завершаем первый PUT — сразу уходит второй с обновлённой base_version: 2.
    await act(async () => {
      releaseFirst?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    const puts = sent(calls, "PUT", "/api/projects/1/docs/5");
    expect(puts).toHaveLength(2);
    expect(puts[0]!.body).toEqual({ body: "Начало 1", base_version: 1 });
    expect(puts[1]!.body).toEqual({ body: "Начало 12", base_version: 2 });
    expect(screen.getByRole("status").textContent).toContain("сохранено · версия 3");
  });

  test("409 с правкой другого абзаца → перечитывает и сохраняет слитое с новой версией без плашки", async () => {
    let serverDoc = workDoc({
      body: "Первый абзац <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац",
      version: 2,
    });
    let firstPut = true;

    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": () => json(serverDoc),
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        const payload = (await req.json()) as { body: string; base_version: number };
        if (firstPut) {
          firstPut = false;
          // На другом устройстве поменяли второй абзац до версии 3.
          serverDoc = workDoc({
            body: "Первый абзац <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац (с телефона)",
            version: 3,
          });
          return json({ error: "conflict", message: "версия устарела" }, 409);
        }
        serverDoc = workDoc({ body: payload.body, version: payload.base_version + 1 });
        return json(serverDoc);
      },
    });

    renderAt("/p/1/docs/5");
    const box = await openEditor();

    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: "Первый абзац (моё)\n\nВторой абзац" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });

    const puts = sent(calls, "PUT", "/api/projects/1/docs/5");
    expect(puts).toHaveLength(2);
    expect(puts[0]!.body).toEqual({
      body: "Первый абзац (моё) <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац",
      base_version: 2,
    });
    expect(puts[1]!.body).toEqual({
      body: "Первый абзац (моё) <!--sheber:SPR-1-WEB-A-->\n\nВторой абзац (с телефона)",
      base_version: 3,
    });
    expect(box.value).toBe("Первый абзац (моё)\n\nВторой абзац (с телефона)");
    expect(screen.getByRole("status").textContent).toContain("сохранено · версия 4");
    expect(document.querySelector("[data-slot=doc-conflict]")).toBeNull();
  });

  test("409 с правкой того же абзаца → сохраняет обе версии и показывает плашку конфликта", async () => {
    let serverDoc = workDoc({
      body: "Первый абзац\n\nВторой абзац",
      version: 2,
    });
    let firstPut = true;

    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": () => json(serverDoc),
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        const payload = (await req.json()) as { body: string; base_version: number };
        if (firstPut) {
          firstPut = false;
          serverDoc = workDoc({
            body: "Первый абзац\n\nВторой абзац — версия коллеги",
            version: 3,
          });
          return json({ error: "conflict", message: "версия устарела" }, 409);
        }
        serverDoc = workDoc({ body: payload.body, version: payload.base_version + 1 });
        return json(serverDoc);
      },
    });

    renderAt("/p/1/docs/5");
    const box = await openEditor();

    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: "Первый абзац\n\nВторой абзац — моя версия" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });

    const puts = sent(calls, "PUT", "/api/projects/1/docs/5");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.body).toEqual({
      body: `Первый абзац\n\nВторой абзац — моя версия\n\n${MERGE_CONFLICT_MARK}\n\nВторой абзац — версия коллеги`,
      base_version: 3,
    });
    expect(box.value).toContain("Второй абзац — моя версия");
    expect(box.value).toContain("Второй абзац — версия коллеги");
    expect(box.value).toContain(MERGE_CONFLICT_MARK);

    const banner = screen.getByText("Документ меняли с другого устройства — проверьте отмеченный абзац");
    expect(banner).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("сохранено · версия 4");

    fireEvent.click(screen.getByRole("button", { name: "Понятно" }));
    expect(document.querySelector("[data-slot=doc-conflict]")).toBeNull();
  });

  test("ошибка сохранения показывается в строке состояния и повторяется при следующей правке", async () => {
    let fail = true;
    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": workDoc({ body: "Текст", version: 2 }),
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        if (fail) return json({ error: "internal", message: "база занята" }, 500);
        const payload = (await req.json()) as { body: string; base_version: number };
        return json(workDoc({ body: payload.body, version: payload.base_version + 1 }));
      },
    });

    renderAt("/p/1/docs/5");
    const box = await openEditor();

    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: "Текст 1" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });

    expect(screen.getByRole("status").textContent).toContain("не сохранено: база занята");
    expect(box.value).toBe("Текст 1");

    fail = false;
    fireEvent.change(box, { target: { value: "Текст 12" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });

    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(2);
    expect(screen.getByRole("status").textContent).toContain("сохранено · версия 3");
  });

  test("наблюдатель: textarea readOnly, подпись «только чтение», PUT не уходит", async () => {
    const { calls } = baseApi({
      "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
      "GET /api/me": personMe("viewer"),
      "GET /api/projects/1/docs/5": workDoc({ body: "Только чтение <!--sheber:SPR-1-WEB-A-->", version: 2 }),
    });

    renderAt("/p/1/docs/5");
    const box = await openEditor();

    await waitFor(() => expect(box.readOnly).toBe(true));
    expect(screen.getByRole("status").textContent).toContain("только чтение");
    expect(box.value).toBe("Только чтение");

    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: "Попытка правки" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS * 2);
    });

    expect(box.value).toBe("Только чтение");
    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(0);
  });

  test("чужое kb.changed: без своих правок обновляет текст, со своими не затирает ввод", async () => {
    let serverDoc = workDoc({ body: "Версия 2 <!--sheber:SPR-1-WEB-A-->", version: 2 });
    baseApi({
      "GET /api/projects/1/docs/5": () => json(serverDoc),
    });

    const client = newClient();
    const disconnect = connectEvents(client, { WebSocketImpl: FakeSocket });
    const sock = FakeSocket.last();
    sock.open();

    try {
      renderAt("/p/1/docs/5", { client });
      const box = await openEditor();
      expect(box.value).toBe("Версия 2");

      // Пришло чужое изменение, своих несохранённых правок нет — перечитываем и показываем v3.
      serverDoc = workDoc({ body: "Версия 3 с другого устройства <!--sheber:SPR-1-WEB-A-->", version: 3 });
      await act(async () => {
        sock.emit({ type: "kb.changed", project_id: 1, page_id: 5 });
      });

      await waitFor(() => expect(box.value).toBe("Версия 3 с другого устройства"));
      expect(screen.getByRole("status").textContent).toContain("сохранено · версия 3");

      // Теперь есть своя несохранённая правка — чужое kb.changed не должно её перезаписать.
      vi.useFakeTimers();
      fireEvent.change(box, { target: { value: "Моя несохранённая правка" } });
      serverDoc = workDoc({ body: "Версия 4", version: 4 });

      await act(async () => {
        sock.emit({ type: "kb.changed", project_id: 1, page_id: 5 });
        await Promise.resolve();
      });

      expect(box.value).toBe("Моя несохранённая правка");
    } finally {
      disconnect();
    }
  });

  test("уход со страницы с несохранёнными правками сохраняет сразу без ожидания 500 мс", async () => {
    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": workDoc({ body: "Старый текст <!--sheber:link-2-->", version: 2 }),
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        const payload = (await req.json()) as { body: string; base_version: number };
        return json(workDoc({ body: payload.body, version: payload.base_version + 1 }));
      },
    });

    const { router } = renderAt("/p/1/docs/5");
    const box = await openEditor();

    vi.useFakeTimers();
    fireEvent.change(box, { target: { value: "Новый текст перед уходом" } });
    expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(0);

    await act(async () => {
      await router.navigate("/p/1/docs");
    });

    const puts = sent(calls, "PUT", "/api/projects/1/docs/5");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toEqual({
      body: "Новый текст перед уходом <!--sheber:link-2-->",
      base_version: 2,
    });
  });

  test("методы хука useDocEditor: addAnchor, replaceAnchors и insertAfterPara сохраняют якоря и текст", async () => {
    const { calls } = baseApi({
      "GET /api/projects/1/docs/5": workDoc({
        body: "Первый абзац <!--sheber:link-7-->\n\nВторой абзац",
        version: 2,
      }),
      "PUT /api/projects/1/docs/5": async (req: Request) => {
        const payload = (await req.json()) as { body: string; base_version: number };
        return json(workDoc({ body: payload.body, version: payload.base_version + 1 }));
      },
    });

    let latest: DocEditorHandle | null = null;
    function Harness() {
      const editor = useDocEditor(1, 5);
      latest = editor;
      return <textarea ref={editor.textareaRef} aria-label="Текст документа" value={editor.text} onChange={(e) => editor.setText(e.target.value)} />;
    }

    const client = newClient();
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(latest?.doc?.id).toBe(5));

    vi.useFakeTimers();
    act(() => {
      latest!.addAnchor("link-9", 1);
      latest!.replaceAnchors((prev) => resolvePending(prev, [{ id: 7, task_id: "SPR-54-WEB-X" }]));
      latest!.insertAfterPara(0, "Уточнение: какой формат?");
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    });

    const puts = sent(calls, "PUT", "/api/projects/1/docs/5");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toEqual({
      body: "Первый абзац <!--sheber:SPR-54-WEB-X-->\n\nУточнение: какой формат?\n\nВторой абзац <!--sheber:link-9-->",
      base_version: 2,
    });
  });
});
