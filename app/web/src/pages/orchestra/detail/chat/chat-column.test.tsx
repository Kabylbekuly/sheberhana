import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrchestraDetail, OrchestraMessage } from "@sheberhana/shared";
import { FakeSocket, json, mockApi, renderAt } from "../../../../test/helpers.tsx";
import { orchestra, orchestraDetail, orchestraMessage, project } from "../../../../test/fixtures.ts";
import { mentionAt, mentionedRoles, openOwnerQuestions } from "./chat-rules.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
};
const O = "/api/orchestras/7";

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(detail: OrchestraDetail, extra: Record<string, unknown> = {}, url = "/p/1/orchestras/7") {
  const api = mockApi({ ...BASE, [`GET ${O}`]: () => json(detail), [`GET ${O}?build=1`]: () => json(detail), ...extra });
  renderAt(url);
  await screen.findByRole("heading", { level: 2, name: "Чат" });
  return api;
}

const feed = () => screen.getByRole("log", { name: "Сообщения чата" });
const field = () => screen.getByLabelText("Сообщение в чат") as HTMLTextAreaElement;
const byKind = (kind: string) => feed().querySelectorAll(`[data-part="message"][data-kind="${kind}"]`);

/** Ответ POST сообщений: эхо тела с новым id; сообщение дописывается в `detail`, как сделал бы сервис. */
function echo(detail: OrchestraDetail, id: number) {
  return async (req: Request) => {
    const body = (await req.json()) as { text: string; to: string[]; reply_to?: number };
    const m = orchestraMessage({
      id,
      author: "owner",
      to: body.to,
      text: body.text,
      reply_to: body.reply_to ?? null,
      round: 2,
      run_id: null,
    });
    detail.messages = [...detail.messages, m];
    return json(m);
  };
}

const MESSAGES: OrchestraMessage[] = [
  orchestraMessage({ id: 30, author: "orchestrator", kind: "system", text: "Оркестр создан", round: 0 }),
  orchestraMessage({ id: 31, author: "analyst", text: "Нужен **вход** по почте", to: ["backend"] }),
  orchestraMessage({ id: 32, author: "backend", kind: "decision", text: "Делаем по коду из письма", round: 2 }),
  orchestraMessage({ id: 33, author: "analyst", kind: "task", text: "Опиши схему", to: ["backend"], round: 2 }),
  orchestraMessage({ id: 34, author: "backend", kind: "question", text: "Срок жизни кода?", to: ["owner"], blocking: true, round: 2 }),
  orchestraMessage({
    id: 35,
    author: "backend",
    kind: "question",
    text: "Какой формат письма?",
    to: ["analyst"],
    round: 2,
    task_id: "SPR-1-SERVER-ADD_LOGIN",
  }),
];

test("виды сообщений: метки, системная строка, раунды, ссылка на задачу", async () => {
  await open(orchestraDetail({ messages: MESSAGES }));
  const log = feed();
  expect(byKind("system")).toHaveLength(1);
  expect(byKind("system")[0]!.textContent).toContain("Оркестр создан");
  expect(byKind("system")[0]!.querySelector('[data-part="avatar"]')).toBeNull();

  const msg = log.querySelector('[data-id="31"]') as HTMLElement;
  expect(within(msg).getByText("Аналитик")).toBeTruthy();
  expect(msg.querySelector('[data-part="avatar"]')!.textContent).toBe("А");
  expect(msg.querySelector('[data-part="to"]')!.textContent).toContain("@backend");
  expect(msg.querySelector("strong")!.textContent).toBe("вход");

  expect(byKind("decision")[0]!.querySelector('[data-part="kind"]')!.textContent).toBe("Решение");
  expect(byKind("task")[0]!.querySelector('[data-part="kind"]')!.textContent).toBe("Поручение");
  const blocking = log.querySelector('[data-id="34"]') as HTMLElement;
  expect(blocking.querySelector('[data-part="kind"]')!.textContent).toBe("Вопрос · ждёт ответа");
  expect(blocking.querySelector('[data-part="to"]')!.textContent).toContain("владельцу");
  expect(blocking.querySelector('[data-part="avatar"]')!.textContent).toBe("БР");

  const all = log.querySelector('[data-id="32"] [data-part="to"]')!;
  expect(all.textContent).toContain("всем");

  expect(within(log).getByRole("link", { name: "SPR-1-SERVER-ADD_LOGIN" }).getAttribute("href")).toBe(
    "/p/1/tasks/SPR-1-SERVER-ADD_LOGIN",
  );
  const rounds = log.querySelectorAll('[data-part="round"]');
  expect(Array.from(rounds).map((r) => r.textContent)).toEqual(["Раунд 1", "Раунд 2"]);
});

test("пустой чат и «кто пишет»", async () => {
  await open(orchestraDetail({ stage: "team", messages: [], writing: ["backend"] }));
  expect(screen.getByText(/Сообщений пока нет/)).toBeTruthy();
  expect(screen.getByText("Пишет: Бэкенд-разработчик…")).toBeTruthy();
});

test("@роль из подсказки → `to` в теле, сообщение появляется в ленте", async () => {
  const user = userEvent.setup();
  const detail = orchestraDetail();
  const { calls } = await open(detail, { [`POST ${O}/messages`]: echo(detail, 50) });

  await user.click(field());
  await user.keyboard("Вопрос @бэ");
  const list = screen.getByRole("listbox", { name: "Роли" });
  expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["БРБэкенд-разработчик@backend"]);
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(field().value).toBe("Вопрос @backend ");

  // стрелки и Esc
  await user.keyboard("и @");
  expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2);
  const roleOptions = () => within(screen.getByRole("listbox", { name: "Роли" })).getAllByRole("option");
  expect(roleOptions()[0]!.getAttribute("aria-selected")).toBe("true");
  await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  expect(roleOptions()[1]!.getAttribute("aria-selected")).toBe("true");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  await user.keyboard("{Backspace}@an");
  await user.keyboard("{Enter}");
  expect(field().value).toBe("Вопрос @backend и @analyst ");
  await user.keyboard("как дела?");
  expect(screen.getByText("Кому: @backend, @analyst")).toBeTruthy();

  await user.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  expect(calls.find((c) => c.method === "POST")!.body).toEqual({
    text: "Вопрос @backend и @analyst как дела?",
    to: ["backend", "analyst"],
  });
  await waitFor(() => expect(feed().querySelector('[data-id="50"]')).toBeTruthy());
  expect(field().value).toBe("");
});

test("ответ на блокирующий вопрос → `reply_to`; ответ можно отменить", async () => {
  const user = userEvent.setup();
  const detail = orchestraDetail({ messages: MESSAGES });
  const { calls } = await open(detail, { [`POST ${O}/messages`]: echo(detail, 51) });

  const bars = screen.getByRole("list", { name: "Вопросы владельцу" });
  expect(within(bars).getAllByRole("listitem")).toHaveLength(1);
  expect(bars.textContent).toContain("Срок жизни кода?");

  await user.click(within(bars).getByRole("button", { name: "Ответить" }));
  expect(screen.getByText(/Ответ Бэкенд-разработчик: Срок жизни кода\?/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Отменить ответ" }));
  expect(screen.queryByText(/Ответ Бэкенд-разработчик:/)).toBeNull();

  await user.click(within(bars).getByRole("button", { name: "Ответить" }));
  await user.type(field(), "10 минут");
  await user.click(screen.getByRole("button", { name: "Отправить ответ" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  expect(calls.find((c) => c.method === "POST")!.body).toEqual({ text: "10 минут", to: [], reply_to: 34 });

  // ответ в ленте снимает плашку
  await waitFor(() => expect(screen.queryByRole("list", { name: "Вопросы владельцу" })).toBeNull());
  const answer = feed().querySelector('[data-id="51"]')!;
  expect(answer.querySelector('[data-part="reply-to"]')!.textContent).toContain("Срок жизни кода?");
});

test("ошибка 400 — под полем, текст остаётся", async () => {
  const user = userEvent.setup();
  await open(orchestraDetail(), {
    [`POST ${O}/messages`]: () => json({ error: "bad_request", message: "неизвестная роль: ghost" }, 400),
  });
  await user.type(field(), "Привет");
  await user.click(screen.getByRole("button", { name: "Отправить" }));
  expect(await screen.findByText("неизвестная роль: ghost")).toBeTruthy();
  expect(screen.getByText("Сообщение не отправлено")).toBeTruthy();
  expect(field().value).toBe("Привет");
});

test("нет поля: старая сборка, остановлен, завершён", async () => {
  const two = orchestraDetail({ builds: [{ number: 1, status: "rebuilt" }, { number: 2, status: "running" }] });
  await open(two, {}, "/p/1/orchestras/7?build=1");
  expect(screen.queryByLabelText("Сообщение в чат")).toBeNull();
  expect(screen.getByText(/Старая сборка — писать можно только в последнюю/)).toBeTruthy();
  cleanup();

  await open(orchestraDetail({ orchestra: orchestra({ status: "stopped" }) }));
  expect(screen.queryByLabelText("Сообщение в чат")).toBeNull();
  expect(screen.getByText("Оркестр остановлен — писать в чат нельзя.")).toBeTruthy();
  cleanup();

  await open(orchestraDetail({ orchestra: orchestra({ status: "done" }) }));
  expect(screen.queryByLabelText("Сообщение в чат")).toBeNull();
  expect(screen.getByText("Оркестр завершён — писать в чат нельзя.")).toBeTruthy();
});

test("вердикты кворума в ленте чата: бейджи «Согласен (ACK)» и «Возражение» с разделом", async () => {
  await open(
    orchestraDetail({
      messages: [
        orchestraMessage({ id: 70, author: "analyst", text: "ACK", round: 1 }),
        orchestraMessage({ id: 71, author: "backend", text: "OBJECTION: contract: POST /api/login", round: 1 }),
        orchestraMessage({ id: 72, author: "owner", text: "ACK", round: 1 }),
      ],
    }),
  );
  const log = feed();
  const ackMsg = log.querySelector('[data-id="70"]') as HTMLElement;
  expect(ackMsg.dataset.quorum).toBe("ACK");
  expect(within(ackMsg).getByText("Согласен (ACK)")).toBeTruthy();

  const objMsg = log.querySelector('[data-id="71"]') as HTMLElement;
  expect(objMsg.dataset.quorum).toBe("OBJECTION");
  expect(within(objMsg).getByText("Возражение")).toBeTruthy();
  expect(objMsg.querySelector('[data-part="quorum-section"]')?.textContent).toContain("Контракт");

  // сообщение владельца «ACK» не получает бейдж кворума роли
  const ownerMsg = log.querySelector('[data-id="72"]') as HTMLElement;
  expect(ownerMsg.dataset.quorum).toBeUndefined();
  expect(within(ownerMsg).queryByText("Согласен (ACK)")).toBeNull();
});

test("правила: адресаты из текста, упоминание у курсора, открытые вопросы", () => {
  const roles = orchestraDetail().roles;
  expect(mentionedRoles("@Бэкенд-разработчик и @analyst", roles)).toEqual(["backend", "analyst"]);
  expect(mentionedRoles("@back и mail@analyst и @ghost", roles)).toEqual([]);
  expect(mentionedRoles("всем", roles)).toEqual([]);
  expect(mentionAt("привет @ан", 10)).toEqual({ start: 7, query: "ан" });
  expect(mentionAt("mail@an", 7)).toBeNull();
  const answered = [...MESSAGES, orchestraMessage({ id: 60, author: "owner", reply_to: 34 })];
  expect(openOwnerQuestions(MESSAGES).map((m) => m.id)).toEqual([34]);
  expect(openOwnerQuestions(answered)).toEqual([]);
});
