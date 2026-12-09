import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import type { LiveSession, RunFeed, Task } from "@sheberhana/shared";
import { connectEvents } from "../../events.ts";
import { FakeSocket, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { run, task } from "../../test/fixtures.ts";
import { TaskTerminal } from "./TaskTerminal.tsx";

// Окно «Терминал» задачи: живая лента последнего запуска, поле ввода, «Остановить» и «Продолжить».

const PID = 1;
const ID = "SPR-1-WEB-ADD_X";
const BASE = `/api/projects/${PID}/tasks/${ID}/live`;
const RUNS = `GET /api/projects/${PID}/runs?task=${ID}`;
const FEED = (id: number) => `GET /api/projects/${PID}/runs/${id}/feed`;

const feed = (runId: number): RunFeed => ({
  run_id: runId,
  truncated: false,
  bytes: 100,
  items: [
    { kind: "think", at: "2026-12-09 10:00:01", title: "подумал", text: "Читаю задачу", count: 1 },
    { kind: "run", at: "2026-12-09 10:00:02", title: "запустил npm test", text: "npm test", count: 1, tool: "Bash" },
    { kind: "owner", at: "2026-12-09 10:00:03", title: "стоп, делай иначе", text: "стоп, делай иначе", count: 1 },
  ],
});

let client: QueryClient;
let closeEvents: (() => void) | null = null;

function show(t: Task = task({ id: ID, status: "work" })) {
  return render(
    <QueryClientProvider client={client}>
      <TaskTerminal pid={PID} task={t} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  client = newClient();
  FakeSocket.reset();
});

afterEach(() => {
  closeEvents?.();
  closeEvents = null;
  cleanup();
  vi.unstubAllGlobals();
});

const running: LiveSession = { live: true, run_id: 7, engine: "claude", mode: "stdin", state: "running" };

test("агент работает: лента запуска с пунктом владельца, сообщение уходит в живой процесс, «Остановить» доступна", async () => {
  const { calls } = mockApi({
    [`GET ${BASE}`]: running,
    [RUNS]: [{ run: run({ id: 7, task_id: ID }), usage: null }],
    [FEED(7)]: feed(7),
    [`POST ${BASE}/input`]: { delivered: "live", session: running },
    [`POST ${BASE}/stop`]: { ...running, state: "paused", wait_until: "2026-12-09 10:30:00" },
  });
  show();
  expect(await screen.findByText("Агент работает — можно писать ему в любой момент")).toBeTruthy();
  expect(await screen.findByText("Читаю задачу")).toBeTruthy();
  const owner = document.querySelector('[data-kind="owner"]');
  expect(owner?.textContent).toContain("стоп, делай иначе");
  expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(true);

  const user = userEvent.setup();
  const box = screen.getByLabelText("Сообщение агенту");
  await user.type(box, "стоп, делай иначе");
  await user.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(sent(calls, "POST", `${BASE}/input`)).toHaveLength(1));
  expect(sent(calls, "POST", `${BASE}/input`)[0]!.body).toEqual({ text: "стоп, делай иначе" });
  expect(await screen.findByText("Отправлено агенту")).toBeTruthy();
  expect((box as HTMLTextAreaElement).value).toBe("");

  await user.click(screen.getByRole("button", { name: "Остановить" }));
  expect(await screen.findByText("Агент остановлен — ждёт «Продолжить» или сообщения до 10:30")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(false);
});

test("событие live.state обновляет окно: агент ждёт ответа, «Продолжить» снимает паузу", async () => {
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  const sock = FakeSocket.last();
  sock.open();
  const { calls } = mockApi({
    [`GET ${BASE}`]: running,
    [RUNS]: [{ run: run({ id: 7, task_id: ID }), usage: null }],
    [FEED(7)]: feed(7),
    [`POST ${BASE}/continue`]: running,
  });
  show(task({ id: ID, status: "hold" }));
  await screen.findByText("Агент работает — можно писать ему в любой момент");
  act(() => {
    sock.emit({
      type: "live.state",
      project_id: PID,
      task_id: ID,
      session: { ...running, state: "waiting", wait_until: "2026-12-09 11:15:00" },
    });
  });
  expect(await screen.findByText("Агент ждёт вашего ответа до 11:15 — процесс жив")).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "Продолжить" }));
  await waitFor(() => expect(sent(calls, "POST", `${BASE}/continue`)).toHaveLength(1));
  expect(await screen.findByText("Агент работает — можно писать ему в любой момент")).toBeTruthy();
});

test("сессии нет и задача не на паузе: писать нельзя, кнопки выключены", async () => {
  mockApi({ [`GET ${BASE}`]: { live: false }, [RUNS]: [] });
  show(task({ id: ID, status: "new" }));
  expect(await screen.findByText("Живой сессии нет: агент не запущен")).toBeTruthy();
  expect(await screen.findByText("запусков не было")).toBeTruthy();
  expect((screen.getByLabelText("Сообщение агенту") as HTMLTextAreaElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Остановить" }) as HTMLButtonElement).disabled).toBe(true);
});

test("сессия закрыта, задача на паузе: поле — ответ агенту, уходит ответом на вопрос", async () => {
  const { calls } = mockApi({
    [`GET ${BASE}`]: { live: false },
    [RUNS]: [{ run: run({ id: 8, task_id: ID, finished: "2026-12-09 10:05:00", status: "ok", exit_code: 0 }), usage: null }],
    [FEED(8)]: feed(8),
    [`POST ${BASE}/input`]: { delivered: "answer", session: { live: false } },
    [`GET /api/projects/${PID}/tasks/${ID}`]: task({ id: ID, status: "new" }),
  });
  show(task({ id: ID, status: "hold" }));
  expect(await screen.findByText("Сессия закрыта, задача на паузе: ответ продолжит ту же сессию агента")).toBeTruthy();
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Ответ агенту"), "синий");
  await user.click(screen.getByRole("button", { name: "Отправить" }));
  await waitFor(() => expect(sent(calls, "POST", `${BASE}/input`)).toHaveLength(1));
  expect(await screen.findByText("Ответ отправлен, агент продолжает ту же сессию")).toBeTruthy();
});
