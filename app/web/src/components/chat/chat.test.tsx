import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Agent, ChatMessage, ChatTurnState, RunStep } from "@sheberhana/shared";

import {
  ChatComposer,
  ChatFeed,
  TURN_STEPS_MAX,
  TurnProgress,
  formatAgentOption,
  formatAuthor,
  mentionAt,
} from "@/components/chat";
import { optionLabels, pickOption, selectedValue } from "../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOW = new Date(2026, 11, 3, 12, 10, 0);

function makeAgent(overrides: Partial<Agent> & { id: number; name: string }): Agent {
  return {
    role: "lead",
    engine: "claude",
    model: "opus",
    allowed_commands: [],
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ChatMessage> & { id: number }): ChatMessage {
  return {
    chat_id: 1,
    author: "owner",
    role_key: null,
    model: null,
    kind: "message",
    text: "Привет",
    run_id: null,
    created: "2026-12-03 12:05:00",
    ...overrides,
  };
}

function makeStep(index: number, overrides: Partial<RunStep> = {}): RunStep {
  return {
    kind: "read",
    text: `читает файл-${index}.ts`,
    at: `2026-12-03 12:09:0${index % 10}`,
    ...overrides,
  };
}

const AGENTS: Agent[] = [
  makeAgent({ id: 1, name: "lead", engine: "claude", model: "opus" }),
  makeAgent({ id: 2, name: "codex-arch", engine: "codex", model: "gpt-5" }),
  makeAgent({ id: 3, name: "plain", engine: "claude", model: undefined }),
  makeAgent({ id: 4, name: "old-lead", engine: "claude", model: "sonnet", archived_at: "2026-12-01 00:00:00" }),
];

describe("labels", () => {
  test("formatAuthor: владелец, агент, роль с картой и без, система", () => {
    expect(formatAuthor({ author: "owner", role_key: null, model: null }, AGENTS).label).toBe("Вы");
    expect(formatAuthor({ author: "agent:1", role_key: null, model: "opus" }, AGENTS).label).toBe("lead · opus");
    expect(formatAuthor({ author: "agent:1", role_key: null, model: null }, AGENTS).label).toBe("lead · opus");
    expect(formatAuthor({ author: "agent:99", role_key: null, model: "sonnet" }, AGENTS).label).toBe("agent:99 · sonnet");
    expect(
      formatAuthor({ author: "agent:2", role_key: "architect", model: "GPT" }, AGENTS, { architect: "Архитектор" }).label,
    ).toBe("Архитектор · GPT");
    expect(formatAuthor({ author: "agent:2", role_key: "architect", model: "GPT" }, AGENTS).label).toBe("architect · GPT");
    expect(formatAuthor({ author: "system", role_key: null, model: null }, AGENTS).kind).toBe("system");
  });

  test("formatAgentOption: «имя · движок модель» и без модели", () => {
    expect(formatAgentOption(AGENTS[0]!)).toBe("lead · claude opus");
    expect(formatAgentOption(AGENTS[2]!)).toBe("plain · claude");
    expect(formatAgentOption(AGENTS[3]!)).toBe("old-lead · claude sonnet (в архиве)");
  });
});

describe("ChatFeed", () => {
  test("отрисовывает Markdown в ответе и подписи владельца, агента, роли и системы (без Markdown)", () => {
    const messages: ChatMessage[] = [
      makeMessage({ id: 1, author: "owner", text: "Проверь **README**", created: "2026-12-03 12:00:00" }),
      makeMessage({
        id: 2,
        author: "agent:1",
        model: "opus",
        text: "# Итог\n\n- первый пункт\n- второй пункт\n\n`code()`",
        created: "2026-12-03 12:05:00",
      }),
      makeMessage({
        id: 3,
        author: "agent:2",
        role_key: "architect",
        model: "GPT",
        text: "Есть риск по схеме.",
        created: "2026-12-03 12:07:00",
      }),
      makeMessage({
        id: 4,
        author: "system",
        kind: "system",
        text: "Ход **остановлен** владельцем",
        created: "2026-12-03 12:09:30",
      }),
    ];

    render(
      <ChatFeed
        messages={messages}
        agents={AGENTS}
        roleLabels={{ architect: "Архитектор" }}
        now={NOW}
      />,
    );

    const items = screen.getByRole("log", { name: "Сообщения чата" }).querySelectorAll(":scope > li[data-part=message]");
    expect(items).toHaveLength(4);

    // 1. Владелец
    expect(items[0]!.querySelector("[data-part=author]")?.textContent).toBe("Вы");
    expect(items[0]!.querySelector("strong")?.textContent).toBe("README");
    expect(items[0]!.querySelector("time")?.textContent).toContain("10 мин назад");

    // 2. Агент + Markdown (заголовок понижен до h2, список и код)
    expect(items[1]!.querySelector("[data-part=author]")?.textContent).toBe("lead · opus");
    expect(items[1]!.querySelector("h2")?.textContent).toBe("Итог");
    expect([...items[1]!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["первый пункт", "второй пункт"]);
    expect(items[1]!.querySelector("code")?.textContent).toBe("code()");

    // 3. Роль (этап 3)
    expect(items[2]!.getAttribute("data-role")).toBe("architect");
    expect(items[2]!.querySelector("[data-part=author]")?.textContent).toBe("Архитектор · GPT");

    // 4. Система — по центру, без Markdown (звёздочки остаются текстом)
    expect(items[3]!.getAttribute("data-kind")).toBe("system");
    expect(items[3]!.className).toContain("text-center");
    expect(items[3]!.querySelector("strong")).toBeNull();
    expect(items[3]!.querySelector("[data-part=body]")?.textContent).toBe("Ход **остановлен** владельцем");
    expect(items[3]!.querySelector("time")?.textContent).toContain("только что");
  });

  test("кнопка «Раньше» видна только при hasMore, вызывает onLoadEarlier и блокируется при loadingEarlier", async () => {
    const user = userEvent.setup();
    const onLoadEarlier = vi.fn();
    const messages = [makeMessage({ id: 10, text: "Последнее" })];

    const { rerender } = render(<ChatFeed messages={messages} hasMore={false} onLoadEarlier={onLoadEarlier} />);
    expect(screen.queryByRole("button", { name: /Раньше/ })).toBeNull();

    rerender(<ChatFeed messages={messages} hasMore onLoadEarlier={onLoadEarlier} />);
    const btn = screen.getByRole("button", { name: "Раньше" });
    await user.click(btn);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);

    rerender(<ChatFeed messages={messages} hasMore loadingEarlier onLoadEarlier={onLoadEarlier} />);
    const busyBtn = screen.getByRole("button", { name: /Раньше/ });
    expect((busyBtn as HTMLButtonElement).disabled).toBe(true);
    expect(busyBtn.getAttribute("aria-busy")).toBe("true");
  });

  test("прокручивает к низу при новом сообщении только если пользователь был внизу", () => {
    const first = [makeMessage({ id: 1, text: "Первое" })];
    const { rerender } = render(<ChatFeed messages={first} />);

    const scroller = document.querySelector<HTMLDivElement>("[data-slot=chat-feed]")!;
    let scrollHeight = 500;
    const clientHeight = 200;
    Object.defineProperty(scroller, "scrollHeight", { get: () => scrollHeight, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { get: () => clientHeight, configurable: true });

    // Пользователь внизу (scrollHeight - scrollTop - clientHeight = 0 <= 48)
    scroller.scrollTop = 300;
    fireEvent.scroll(scroller);

    scrollHeight = 650;
    rerender(<ChatFeed messages={[...first, makeMessage({ id: 2, text: "Второе" })]} />);
    expect(scroller.scrollTop).toBe(650);

    // Пользователь прокрутил вверх далеко от низа (650 - 40 - 200 = 410 > 48)
    scroller.scrollTop = 40;
    fireEvent.scroll(scroller);

    scrollHeight = 800;
    rerender(
      <ChatFeed
        messages={[...first, makeMessage({ id: 2, text: "Второе" }), makeMessage({ id: 3, text: "Третье" })]}
      />,
    );
    expect(scroller.scrollTop).toBe(40);
  });

  test("состояния: загрузка, пусто и ошибка с повтором", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(<ChatFeed messages={[]} loading />);
    expect(screen.getByRole("status").textContent).toContain("Загрузка сообщений…");

    rerender(<ChatFeed messages={[]} />);
    expect(screen.getByText("Сообщений пока нет")).toBeTruthy();

    rerender(<ChatFeed messages={[]} error={new Error("сеть недоступна")} onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("сеть недоступна");
    await user.click(screen.getByRole("button", { name: "Повторить" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<ChatFeed messages={[makeMessage({ id: 1 })]} error="не загрузились старые" />);
    expect(screen.getByRole("alert").textContent).toContain("не загрузились старые");
    expect(screen.getByText("Привет")).toBeTruthy();
  });
});

describe("TurnProgress", () => {
  test("при idle и пустой очереди ничего не рисует", () => {
    const idle: ChatTurnState = { chat_id: 1, state: "idle", run_id: null, queued: 0 };
    const { container } = render(<TurnProgress turn={idle} />);
    expect(container.firstChild).toBeNull();
  });

  test("«думает…» без шагов и текста во время хода", () => {
    const running: ChatTurnState = { chat_id: 1, state: "running", run_id: 5, queued: 0 };
    render(<TurnProgress turn={running} authorLabel="lead · opus" />);

    const box = screen.getByRole("status");
    expect(box.textContent).toContain("lead · opus");
    expect(box.textContent).toContain("думает…");
    expect(box.querySelector("[data-part=queued]")).toBeNull();
  });

  test("показывает последние шаги (не больше 6), кусок текста модели и «в очереди: N»", () => {
    const running: ChatTurnState = { chat_id: 1, state: "running", run_id: 5, queued: 3 };
    const steps: RunStep[] = [
      makeStep(1),
      makeStep(2),
      makeStep(3),
      makeStep(4),
      makeStep(5),
      makeStep(6),
      makeStep(7, { kind: "read", text: "читает README.md" }),
      makeStep(8, { kind: "run", text: "запускает npm test" }),
    ];

    render(<TurnProgress turn={running} steps={steps} text="Анализирую структуру проекта…" />);

    expect(TURN_STEPS_MAX).toBe(6);
    const stepNodes = document.querySelectorAll("[data-part=turn-steps] > li");
    expect(stepNodes).toHaveLength(6);
    expect(screen.queryByText("читает файл-1.ts")).toBeNull();
    expect(screen.queryByText("читает файл-2.ts")).toBeNull();
    expect(screen.getByText("читает файл-3.ts")).toBeTruthy();
    expect(screen.getByText("читает README.md")).toBeTruthy();
    expect(screen.getByText("запускает npm test").closest("li")?.getAttribute("data-run-step")).toBe("run");

    expect(screen.queryByText("думает…")).toBeNull();
    expect(screen.getByText("Анализирую структуру проекта…")).toBeTruthy();
    expect(screen.getByText("в очереди: 3")).toBeTruthy();
  });

  test("показывает «в очереди: N» при queued > 0 даже в переходном состоянии idle", () => {
    render(<TurnProgress turn={{ state: "idle", queued: 2 }} />);
    expect(screen.getByText("в очереди: 2")).toBeTruthy();
    expect(screen.queryByText("думает…")).toBeNull();
  });
});

describe("ChatComposer", () => {
  test("Enter отправляет и очищает, Shift+Enter добавляет перенос строки, пустой текст не отправляется", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();

    render(<ChatComposer onSend={onSend} />);

    const input = screen.getByLabelText("Сообщение") as HTMLTextAreaElement;
    const sendBtn = screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;

    // Пусто и одни пробелы — не отправляется
    expect(sendBtn.disabled).toBe(true);
    await user.click(input);
    await user.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();

    await user.type(input, "   ");
    expect(sendBtn.disabled).toBe(true);
    await user.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, "Первая строка");
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    await user.type(input, "Вторая строка");
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("Первая строка\nВторая строка");
    expect(sendBtn.disabled).toBe(false);

    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("Первая строка\nВторая строка");
    expect(input.value).toBe("");
  });

  test("при отклонённом промисе onSend текст не теряется", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(() => Promise.reject(new Error("ошибка сети")));

    render(<ChatComposer onSend={onSend} />);

    const input = screen.getByLabelText("Сообщение") as HTMLTextAreaElement;
    await user.type(input, "Важное сообщение{Enter}");
    expect(onSend).toHaveBeenCalledWith("Важное сообщение");
    await waitFor(() => expect(input.value).toBe("Важное сообщение"));
  });

  test("выбор основной модели: только активные агенты «имя · движок модель», вызывает onAgentChange", async () => {
    const user = userEvent.setup();
    const onAgentChange = vi.fn();

    render(<ChatComposer onSend={vi.fn()} agents={AGENTS} agentId={1} onAgentChange={onAgentChange} />);

    const select = screen.getByRole("combobox", { name: "Основная модель" });
    const optionTexts = await optionLabels(user, select);
    expect(optionTexts).toEqual(["lead · claude opus", "codex-arch · codex gpt-5", "plain · claude"]);
    expect(selectedValue(select)).toBe("1");

    await pickOption(user, select, "2");
    expect(onAgentChange).toHaveBeenCalledWith(2);
  });

  test("кнопка «Остановить» показывается только во время хода и вызывает onStop", async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();

    const { rerender } = render(<ChatComposer onSend={vi.fn()} running={false} onStop={onStop} />);
    expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();

    rerender(<ChatComposer onSend={vi.fn()} running onStop={onStop} />);
    const stopBtn = screen.getByRole("button", { name: "Остановить" });
    await user.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test("в архиве (disabled): подсказка «Чат в архиве», ввод, модель и отправка заблокированы", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onAgentChange = vi.fn();

    render(
      <ChatComposer
        onSend={onSend}
        agents={AGENTS}
        agentId={1}
        onAgentChange={onAgentChange}
        disabled
        defaultValue="черновик"
      />,
    );

    expect(screen.getByText("Чат в архиве")).toBeTruthy();
    expect((screen.getByLabelText("Сообщение") as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("combobox", { name: "Основная модель" }) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Отправить" }));
    expect(onSend).not.toHaveBeenCalled();
  });

  test("показывает ошибку отправки через InlineError", () => {
    render(<ChatComposer onSend={vi.fn()} error={new Error("дневной лимит исчерпан")} />);
    expect(screen.getByRole("alert").textContent).toContain("дневной лимит исчерпан");
  });
});

// --- роли чата (SPR-60): подпись и вид критики, подсказка @

describe("критика ролей в ленте", () => {
  test("formatAuthor: роль — короткое название и короткое имя модели; ключ из прототипа не берётся из карты", () => {
    const labels = { architect: "Архитектор", growth: "Маркетинг / Growth" };
    expect(formatAuthor({ author: "role:architect", role_key: "architect", model: "claude-opus-5-5" }, [], labels).label).toBe(
      "Архитектор · Opus",
    );
    expect(formatAuthor({ author: "role:growth", role_key: "growth", model: "claude-fable-5-2" }, [], labels).label).toBe(
      "Маркетинг · Fable",
    );
    expect(formatAuthor({ author: "role:constructor", role_key: "constructor", model: null }, [], labels).label).toBe("constructor");
  });

  test("сообщение kind critique подписано «Архитектор · Opus», отмечено «критика» и выглядит иначе, чем ответ модели", () => {
    const messages: ChatMessage[] = [
      makeMessage({ id: 1, author: "agent:1", model: "opus", text: "Ответ модели" }),
      makeMessage({ id: 2, author: "role:architect", role_key: "architect", model: "claude-opus-5-5", kind: "critique", text: "Риск" }),
      makeMessage({ id: 3, author: "role:growth", role_key: "growth", model: "claude-fable-5-2", kind: "critique", text: "Рынок" }),
    ];
    const onToggle = vi.fn();
    render(
      <ChatFeed
        messages={messages}
        agents={AGENTS}
        roleLabels={{ architect: "Архитектор", growth: "Маркетинг / Growth" }}
        now={NOW}
        selectable
        onToggleSelect={onToggle}
      />,
    );
    const items = screen.getByRole("log", { name: "Сообщения чата" }).querySelectorAll<HTMLElement>(":scope > li[data-part=message]");
    expect(items[1]!.dataset.kind).toBe("critique");
    expect(items[1]!.querySelector("[data-part=author]")?.textContent).toBe("Архитектор · Opus");
    expect(items[2]!.querySelector("[data-part=author]")?.textContent).toBe("Маркетинг · Fable");
    expect(items[1]!.querySelector("[data-part=critique-badge]")?.textContent).toBe("критика");
    expect(items[0]!.querySelector("[data-part=critique-badge]")).toBeNull();
    expect(items[1]!.className).not.toBe(items[0]!.className);
    // критику выделяют флажком, как обычное сообщение
    const box = items[1]!.querySelector<HTMLElement>("[data-part=select]")!;
    expect(box).toBeTruthy();
    fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledWith(2);
  });
});

describe("ChatComposer: подсказка @", () => {
  const ROLES = [
    { role_key: "architect", title: "Архитектор", model: "claude-opus-5-5" },
    { role_key: "growth", title: "Маркетинг / Growth", model: "claude-fable-5-2" },
  ];
  const options = () => screen.queryAllByRole("option").map((o) => o.getAttribute("data-role"));

  test("mentionAt: @ в начале и после пробела, не внутри слова", () => {
    expect(mentionAt("@арх", 4)).toEqual({ start: 0, query: "арх" });
    expect(mentionAt("привет @", 8)).toEqual({ start: 7, query: "" });
    expect(mentionAt("почта a@b", 9)).toBeNull();
    expect(mentionAt("@арх текст", 10)).toBeNull();
  });

  test("ввод @ показывает роли чата, фильтр по набранному, клик вставляет «@архитектор »", async () => {
    const user = userEvent.setup();
    render(<ChatComposer onSend={vi.fn()} roles={ROLES} />);
    const input = screen.getByRole("textbox", { name: "Сообщение" }) as HTMLTextAreaElement;
    await user.type(input, "Глянь, ");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.type(input, "@");
    expect(options()).toEqual(["architect", "growth"]);
    expect(screen.getByRole("listbox", { name: "Роли чата" }).textContent).toContain("Архитектор · Opus");
    await user.type(input, "мар");
    expect(options()).toEqual(["growth"]);
    await user.clear(input);
    await user.type(input, "Глянь, @");
    await user.click(screen.getByRole("option", { name: /@архитектор/ }));
    expect(input.value).toBe("Глянь, @архитектор ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("стрелки выбирают, Enter вставляет и не отправляет; Esc закрывает, следующий Enter отправляет", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(<ChatComposer onSend={onSend} roles={ROLES} />);
    const input = screen.getByRole("textbox", { name: "Сообщение" }) as HTMLTextAreaElement;
    await user.type(input, "@");
    expect(screen.getByRole("option", { selected: true }).getAttribute("data-role")).toBe("architect");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { selected: true }).getAttribute("data-role")).toBe("growth");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { selected: true }).getAttribute("data-role")).toBe("architect");
    await user.keyboard("{ArrowUp}{Enter}");
    expect(input.value).toBe("@маркетинг ");
    expect(onSend).not.toHaveBeenCalled();

    await user.type(input, "и @арх");
    expect(options()).toEqual(["architect"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith("@маркетинг и @арх");
  });

  test("без ролей подсказки нет", async () => {
    const user = userEvent.setup();
    render(<ChatComposer onSend={vi.fn()} />);
    await user.type(screen.getByRole("textbox", { name: "Сообщение" }), "@");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
