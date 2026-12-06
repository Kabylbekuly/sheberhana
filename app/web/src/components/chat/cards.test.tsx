import { afterEach, describe, expect, test, vi } from "vitest";
import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ChatLinkTask, ChatLinkView, ChatLinksView, ChatMessage, McpRequest } from "@sheberhana/shared";

import { ChatCard, ChatFeed, describeChatAction } from "@/components/chat";
import { applyEvent } from "../../events.ts";
import { json, mockApi, newClient, sent, type ApiCall } from "../../test/helpers.tsx";
import { planApproveResult, task } from "../../test/fixtures.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LINKS = "/api/projects/1/chats/5/links";

function linkTask(over: Partial<ChatLinkTask> = {}): ChatLinkTask {
  return { id: "SPR-1-WEB-A", title: "Кнопка входа", status: "draft", area: "WEB", complexity: null, ...over };
}

function link(over: Partial<ChatLinkView> = {}): ChatLinkView {
  return {
    id: 7,
    chat_id: 5,
    project_id: 1,
    kind: "task",
    status: "linked",
    message_ids: [40],
    excerpt: "",
    request_message_id: null,
    task_id: "SPR-1-WEB-A",
    plan_id: null,
    card_message_id: 50,
    error: "",
    created: "2026-12-03 12:00:00",
    updated: "2026-12-03 12:00:00",
    task: linkTask(),
    plan: null,
    ...over,
  };
}

function view(over: Partial<ChatLinksView> = {}): ChatLinksView {
  return { links: [], confirms: [], ...over };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return {
    chat_id: 5,
    author: "owner",
    role_key: null,
    model: null,
    kind: "message",
    text: "Привет",
    run_id: null,
    created: "2026-12-03 12:05:00",
    ...over,
  };
}

function wrap(node: ReactNode, client: QueryClient = newClient()) {
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/p/1/c/5"]}>
          <Routes>
            <Route path="/p/:pid/c/:id" element={node} />
            <Route path="/p/:pid/tasks/:tid" element={<p>страница задачи</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

const card = (c: unknown) => JSON.stringify(c);
const posts = (calls: ApiCall[]) => calls.filter((c) => c.method !== "GET");

describe("describeChatAction", () => {
  test("известные инструменты — человеческим языком, неизвестный — имя и аргументы без project_id", () => {
    expect(describeChatAction("start_task", { project_id: 1, task_id: "SPR-1-A" })).toBe("Запустить задачу SPR-1-A");
    expect(describeChatAction("mark_ready", { project_id: 1, task_ids: ["SPR-1-A", "SPR-1-B"] })).toBe("В очередь: SPR-1-A, SPR-1-B");
    expect(describeChatAction("answer_task", { project_id: 1, task_id: "SPR-1-A", option: 2 })).toBe(
      "Ответить на вопрос SPR-1-A: вариант 2",
    );
    expect(describeChatAction("archive_task", { project_id: 1, task_id: "SPR-1-A", reason: "дубль" })).toBe(
      'archive_task {"task_id":"SPR-1-A","reason":"дубль"}',
    );
    expect(describeChatAction("start_task", { project_id: 1 })).toBe("start_task");
  });

  test("update_project — «Изменить настройки проекта» и каждое поле с текстом целиком, списки через запятую", () => {
    expect(
      describeChatAction("update_project", {
        project_id: 1,
        rules: "1. Тесты рядом с кодом.\n2. Без any.",
        stack: ["TypeScript", "React"],
        goal: "",
        links: [{ title: "Репозиторий", url: "https://example.com" }],
      }),
    ).toBe(
      "Изменить настройки проекта\n\nПравила:\n1. Тесты рядом с кодом.\n2. Без any.\n\nСтек:\nTypeScript, React\n\nТекущая цель:\n(пусто)\n\nСсылки:\nhttps://example.com",
    );
    expect(describeChatAction("update_project", { project_id: 1 })).toBe("update_project");
  });
});

describe("ChatCard", () => {
  test("загрузка, ошибка вида и нераспознанная карточка — тихо, без падения", async () => {
    mockApi({ [`GET ${LINKS}`]: () => json({ error: "нет" }, 500) });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 7 })} />);
    expect(screen.getByText("Загрузка карточки…")).toBeTruthy();
    expect(await screen.findByText("Не удалось загрузить карточку")).toBeTruthy();
    cleanup();

    const { calls } = mockApi({});
    wrap(<ChatCard pid={1} chatId={5} card="{не json" />);
    expect(screen.getByText("Карточка, которую сайт не умеет показать")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  test("связи нет в виде — тихая строка", async () => {
    mockApi({ [`GET ${LINKS}`]: view() });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 7 })} />);
    expect(await screen.findByText("Задача из чата недоступна")).toBeTruthy();
  });
});

describe("TaskCard", () => {
  test("черновик пишется — спиннер; не вышло — причина; кнопки нет", async () => {
    mockApi({
      [`GET ${LINKS}`]: view({
        links: [
          link({ status: "drafting", task: null, task_id: null }),
          link({ id: 8, status: "failed", task: null, task_id: null, error: "модель не создала черновик" }),
        ],
      }),
    });
    wrap(
      <>
        <ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 7 })} />
        <ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 8 })} />
      </>,
    );
    expect(await screen.findByText("Модель пишет черновик…")).toBeTruthy();
    expect(screen.getByText("Не вышло: модель не создала черновик")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("черновик публикуется одной кнопкой «Создать» — ровно один POST, после — статус «в очереди» и кнопки нет", async () => {
    const user = userEvent.setup();
    let current = view({ links: [link()] });
    const { calls } = mockApi({
      [`GET ${LINKS}`]: () => json(current),
      "POST /api/projects/1/tasks/ready": () => {
        current = view({ links: [link({ task: linkTask({ status: "new" }) })] });
        return json([task({ id: "SPR-1-WEB-A", status: "new" })]);
      },
    });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 7 })} />);
    const btn = await screen.findByRole("button", { name: "Создать" });
    expect(document.querySelector("[data-status=draft]")).toBeTruthy();
    await user.click(btn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Создать" })).toBeNull());
    expect(posts(calls)).toEqual([{ method: "POST", url: "/api/projects/1/tasks/ready", body: { ids: ["SPR-1-WEB-A"] } }]);
    expect(document.querySelector("[data-status=new]")).toBeTruthy();
  });

  test("статус меняется по событию task.changed без перезагрузки", async () => {
    let current = view({ links: [link({ task: linkTask({ status: "new" }) })] });
    mockApi({ [`GET ${LINKS}`]: () => json(current) });
    const { client } = wrap(<ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 7 })} />);
    await waitFor(() => expect(document.querySelector("[data-status=new]")).toBeTruthy());
    current = view({ links: [link({ task: linkTask({ status: "work" }) })] });
    applyEvent(client, { type: "task.changed", project_id: 1, task: task({ id: "SPR-1-WEB-A", status: "work" }) });
    await waitFor(() => expect(document.querySelector("[data-status=work]")).toBeTruthy());
    expect(document.querySelector("[data-status=new]")).toBeNull();
  });

  test("ссылка на задачу открывает задачу (панелью поверх чата)", async () => {
    const user = userEvent.setup();
    mockApi({ [`GET ${LINKS}`]: view({ links: [link({ task: linkTask({ status: "work" }) })] }) });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "task", link_id: 7 })} />);
    const a = await screen.findByRole("link", { name: "Кнопка входа" });
    expect(a.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
    expect(a.hasAttribute("data-panel-task")).toBe(true);
    await user.click(a);
    expect(await screen.findByText("страница задачи")).toBeTruthy();
  });
});

describe("PlanCard", () => {
  const planLink = (status: "running" | "ready" | "approved", tasks: ChatLinkTask[] = []) =>
    link({ kind: "plan", task: null, task_id: null, plan_id: 3, plan: { id: 3, status, title: "Вход по ссылке", tasks } });

  test("идёт планирование — без кнопок; задачи плана ссылками со статусом", async () => {
    mockApi({
      [`GET ${LINKS}`]: view({
        links: [
          planLink("approved", [linkTask({ status: "new" }), linkTask({ id: "SPR-1-WEB-B", title: "Форма", status: "work" })]),
          link({ id: 8, kind: "plan", status: "planning", task: null, task_id: null }),
        ],
      }),
    });
    wrap(
      <>
        <ChatCard pid={1} chatId={5} card={card({ type: "plan", link_id: 7 })} />
        <ChatCard pid={1} chatId={5} card={card({ type: "plan", link_id: 8 })} />
      </>,
    );
    expect(await screen.findByText("Вход по ссылке")).toBeTruthy();
    expect(screen.getByText("утверждён")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Форма" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-B");
    expect(screen.getByText("Идёт планирование…")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("готовый план утверждается одной кнопкой — один POST, после кнопки нет", async () => {
    const user = userEvent.setup();
    let current = view({ links: [planLink("ready")] });
    const { calls } = mockApi({
      [`GET ${LINKS}`]: () => json(current),
      "POST /api/projects/1/plans/3/approve": () => {
        current = view({ links: [planLink("approved")] });
        return json(planApproveResult());
      },
    });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "plan", link_id: 7 })} />);
    expect(await screen.findByText("ждёт утверждения")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Утвердить" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Утвердить" })).toBeNull());
    expect(posts(calls).map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/projects/1/plans/3/approve"]);
    expect(screen.getByText("утверждён")).toBeTruthy();
  });
});

describe("ConfirmCard", () => {
  const pending = view({
    confirms: [
      {
        key_id: 3,
        requests: [
          { id: 11, tool: "start_task", args: { project_id: 1, task_id: "SPR-1-A" }, status: "pending", result: "" },
          { id: 12, tool: "mark_ready", args: { project_id: 1, task_ids: ["SPR-1-B"] }, status: "pending", result: "" },
          { id: 13, tool: "answer_task", args: { project_id: 1, task_id: "SPR-1-C", option: 1 }, status: "pending", result: "" },
        ],
      },
    ],
  });
  const decided = (id: number, status: McpRequest["status"], result: string): McpRequest => ({
    id,
    key_id: 3,
    key_name: "чат 5",
    tool: "x",
    args: {},
    project_id: 1,
    status,
    result,
    created: "2026-12-03 12:00:00",
    decided: "2026-12-03 12:01:00",
  });
  /** Вид после решения: статусы и итоги из ответа. */
  const after = (done: McpRequest[]): ChatLinksView => ({
    ...pending,
    confirms: pending.confirms.map((c) => ({
      ...c,
      requests: c.requests.map((r) => {
        const d = done.find((x) => x.id === r.id);
        return d ? { ...r, status: d.status, result: d.result } : r;
      }),
    })),
  });

  test("несколько действий — одна карточка, одна кнопка «Разрешить»; одно нажатие — один POST; после — итоги, кнопок нет", async () => {
    const user = userEvent.setup();
    let current = pending;
    const done = [
      decided(11, "approved", "исполнитель запущен"),
      decided(12, "approved", "в очереди"),
      decided(13, "failed", "задача не на паузе"),
    ];
    const { calls } = mockApi({
      [`GET ${LINKS}`]: () => json(current),
      "POST /api/projects/1/chats/5/confirms/3/approve": () => {
        current = after(done);
        return json(done);
      },
    });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "confirm", key_id: 3 })} />);
    expect(await screen.findByText("Запустить задачу SPR-1-A")).toBeTruthy();
    expect(screen.getByText("В очередь: SPR-1-B")).toBeTruthy();
    expect(screen.getByText("Ответить на вопрос SPR-1-C: вариант 1")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Разрешить" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Разрешить" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Разрешить" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Отклонить" })).toBeNull();
    expect(posts(calls).map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/projects/1/chats/5/confirms/3/approve"]);
    expect(screen.getByText("исполнитель запущен")).toBeTruthy();
    expect(screen.getByText("задача не на паузе")).toBeTruthy();
    expect(screen.getByText("не вышло")).toBeTruthy();
  });

  test("«Отклонить» — один POST reject; уже решённое подтверждение рисуется без кнопок", async () => {
    const user = userEvent.setup();
    let current = pending;
    const done = [11, 12, 13].map((id) => decided(id, "rejected", ""));
    const { calls } = mockApi({
      [`GET ${LINKS}`]: () => json(current),
      "POST /api/projects/1/chats/5/confirms/3/reject": () => {
        current = after(done);
        return json(done);
      },
    });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "confirm", key_id: 3 })} />);
    await user.click(await screen.findByRole("button", { name: "Отклонить" }));
    await waitFor(() => expect(screen.getAllByText("отклонено")).toHaveLength(3));
    expect(screen.queryByRole("button")).toBeNull();
    expect(posts(calls).map((c) => c.url)).toEqual(["/api/projects/1/chats/5/confirms/3/reject"]);
  });

  test("ошибка решения — сообщение, кнопки остаются", async () => {
    const user = userEvent.setup();
    mockApi({
      [`GET ${LINKS}`]: pending,
      "POST /api/projects/1/chats/5/confirms/3/approve": () => json({ error: "ключ не из чата" }, 404),
    });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "confirm", key_id: 3 })} />);
    await user.click(await screen.findByRole("button", { name: "Разрешить" }));
    expect(await screen.findByText("Не удалось передать решение")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Разрешить" })).toBeTruthy();
  });
});

describe("QuestionCard", () => {
  const asked = (status: ChatLinkTask["status"] = "hold") =>
    view({
      links: [link({ task: linkTask({ status, question: { question: "Какой формат даты?", options: ["ISO", "Русский"] } }) })],
    });

  test("варианты кнопками, свободного поля нет; одно нажатие — один POST с option; после — «Отвечено», кнопок нет", async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      [`GET ${LINKS}`]: asked(),
      "POST /api/projects/1/tasks/SPR-1-WEB-A/answer": task({ id: "SPR-1-WEB-A", status: "new" }),
    });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "question", task_id: "SPR-1-WEB-A", event_id: 9 })} />);
    expect(await screen.findByText("Какой формат даты?")).toBeTruthy();
    expect(document.querySelector("textarea, input")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Русский" }));
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    expect(posts(calls)).toEqual([{ method: "POST", url: "/api/projects/1/tasks/SPR-1-WEB-A/answer", body: { option: 2 } }]);
    expect(screen.getByText(/Отвечено/)).toBeTruthy();
  });

  test("задача уже не на паузе — «Отвечено» без кнопок", async () => {
    mockApi({ [`GET ${LINKS}`]: asked("work") });
    wrap(<ChatCard pid={1} chatId={5} card={card({ type: "question", task_id: "SPR-1-WEB-A", event_id: 9 })} />);
    expect(await screen.findByText("Отвечено")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("в ленте прежняя карточка вопроса по той же задаче — «Отвечено», кнопки только у последней", async () => {
    mockApi({ [`GET ${LINKS}`]: asked() });
    const messages = [
      msg({ id: 60, author: "system", kind: "card", text: card({ type: "question", task_id: "SPR-1-WEB-A", event_id: 4 }) }),
      msg({ id: 61, author: "system", kind: "card", text: card({ type: "question", task_id: "SPR-1-WEB-A", event_id: 9 }) }),
    ];
    wrap(<ChatFeed messages={messages} />);
    const items = await waitFor(() => {
      const li = document.querySelectorAll("li[data-kind=card]");
      expect(li[1]!.querySelector("[data-part=card-options]")).toBeTruthy();
      return li;
    });
    expect(within(items[0] as HTMLElement).getByText("Отвечено")).toBeTruthy();
    expect(within(items[0] as HTMLElement).queryByRole("button")).toBeNull();
    expect(within(items[1] as HTMLElement).getAllByRole("button")).toHaveLength(2);
  });
});

describe("ChatFeed: карточки и выделение", () => {
  test("kind card — карточка (не Markdown с JSON), один запрос вида на чат; битая — тихая строка", async () => {
    const { calls } = mockApi({ [`GET ${LINKS}`]: view({ links: [link({ task: linkTask({ status: "work" }) })] }) });
    const messages = [
      msg({ id: 1, text: "Сделай вход" }),
      msg({ id: 2, author: "system", kind: "card", text: card({ type: "task", link_id: 7 }) }),
      msg({ id: 3, author: "system", kind: "card", text: card({ type: "task", link_id: 7 }) }),
      msg({ id: 4, author: "system", kind: "card", text: '{"type":"нечто"}' }),
    ];
    wrap(<ChatFeed messages={messages} />);
    expect(await screen.findAllByRole("link", { name: "Кнопка входа" })).toHaveLength(2);
    expect(document.body.textContent).not.toContain('"link_id"');
    expect(screen.getByText("Карточка, которую сайт не умеет показать")).toBeTruthy();
    expect(sent(calls, "GET", LINKS)).toHaveLength(1);
  });

  test("без пропсов выделения флажков нет", () => {
    mockApi({});
    wrap(<ChatFeed messages={[msg({ id: 1 }), msg({ id: 2, author: "agent:1" })]} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  test("выделение: флажки у владельца и модели, не у системных и карточек; щелчок — onToggleSelect(id)", async () => {
    const user = userEvent.setup();
    mockApi({ [`GET ${LINKS}`]: view({ links: [link({ task: linkTask({ status: "work" }) })] }) });
    const onToggle = vi.fn();
    const messages = [
      msg({ id: 1, text: "Сделай вход" }),
      msg({ id: 2, author: "agent:1", text: "Готов черновик" }),
      msg({ id: 3, author: "system", kind: "system", text: "Ход остановлен" }),
      msg({ id: 4, author: "system", kind: "card", text: card({ type: "task", link_id: 7 }) }),
    ];
    wrap(<ChatFeed messages={messages} selectable selectedIds={[2]} onToggleSelect={onToggle} />);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect(boxes.map((b) => b.getAttribute("aria-checked"))).toEqual(["false", "true"]);
    expect(document.querySelector("li[data-id='2']")?.getAttribute("data-selected")).toBe("true");
    await user.click(boxes[0]!);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(1);
    expect(document.querySelector("li[data-id='3'] [role=checkbox]")).toBeNull();
    expect(document.querySelector("li[data-id='4'] [role=checkbox]")).toBeNull();
  });
});
