// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "@sheberhana/shared";
import { agent, projectOverview, readiness } from "../../test/fixtures.ts";
import { mockApi, newClient, sent } from "../../test/helpers.tsx";
import { AssistantBar } from "./AssistantBar.tsx";
import { assistantMessage, pageOf, suggestionsFor } from "./context.ts";

const AT = "2026-12-06 10:00:00";
const C = "/api/projects/1/chats";

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

test("страница по адресу: доска, задача, документы, настройки, «О проекте»; в чате и вне проекта помощника нет", () => {
  expect(pageOf("/p/1", 1)).toBe("board");
  expect(pageOf("/p/1/", 1)).toBe("board");
  expect(pageOf("/p/1/tasks/new", 1)).toBe("board");
  expect(pageOf("/p/1/tasks/SPR-1-WEB-X", 1)).toBe("task");
  expect(pageOf("/p/1/docs/3", 1)).toBe("docs");
  expect(pageOf("/p/1/kb", 1)).toBe("docs");
  expect(pageOf("/projects/1/edit", 1)).toBe("settings");
  expect(pageOf("/p/1/overview", 1)).toBe("overview");
  expect(pageOf("/p/1/agents", 1)).toBe("agents");
  expect(pageOf("/p/1/c/5", 1)).toBeNull();
  expect(pageOf("/p/12", 1)).toBeNull();
  expect(pageOf("/usage", 1)).toBeNull();
});

test("подсказки «Настроек» — по невыполненным пунктам готовности, не больше трёх; без них — «Проверить настройки»", () => {
  expect(suggestionsFor("settings", ["rules", "kb"]).map((s) => s.label)).toEqual(["Написать правила для агентов", "Заполнить базу знаний"]);
  expect(suggestionsFor("settings", ["description", "goal", "check", "rules"])).toHaveLength(3);
  // «агенты» помощник не заводит — подсказки нет
  expect(suggestionsFor("settings", ["agents"]).map((s) => s.label)).toEqual(["Проверить настройки"]);
  expect(suggestionsFor("settings", []).map((s) => s.label)).toEqual(["Проверить настройки"]);
});

test("подсказки «Документов»: свои тексты — в поле, не сразу; база знаний — если не заполнена", () => {
  const docs = suggestionsFor("docs", ["kb"]);
  expect(docs.map((s) => s.label)).toEqual(["Собрать документ из моих текстов", "Описать, как устроен проект", "Заполнить базу знаний"]);
  expect(docs[0]!.fill).toBe(true);
  expect(suggestionsFor("docs").map((s) => s.label)).not.toContain("Заполнить базу знаний");
  expect(suggestionsFor("other")).toEqual([]);
});

test("сообщение модели начинается со строки о месте: страница, адрес, что не заполнено", () => {
  const m = assistantMessage({ page: "settings", pathname: "/projects/1/edit", open: ["rules", "kb"], text: "  помоги  " });
  expect(m.split("\n")[0]).toBe(
    "[Помощник: страница «Настройки проекта», /projects/1/edit; в проекте не заполнено: правила для агентов, база знаний. Покажи предлагаемый текст и сразу вызови update_project с ним (только меняемые поля): владелец применит его кнопкой «Разрешить». Файлы не правь.]",
  );
  expect(m.endsWith("\n\nпомоги")).toBe(true);
  expect(assistantMessage({ page: "board", pathname: "/p/1", open: [], text: "что дальше?" })).toBe("[Помощник: страница «Доска», /p/1.]\n\nчто дальше?");
});

function msg(id: number, text: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return { id, chat_id: 7, author: "owner", role_key: null, model: null, kind: "message", text, run_id: null, created: AT, ...over };
}

function api(extra: Record<string, unknown> = {}) {
  const posted: string[] = [];
  const m = mockApi({
    "GET /api/me": new Response("", { status: 404 }),
    "GET /api/projects/overview": [projectOverview({ id: 1, readiness: readiness(["rules"]) })],
    "GET /api/agents": [agent({ id: 3, name: "lead" })],
    "GET /api/projects/1/chat-settings": { agent_id: null, main_agent_id: 3 },
    [`POST ${C}`]: {
      id: 7,
      project_id: 1,
      title: "Помощник: Настройки проекта",
      agent_id: null,
      archived: false,
      created: AT,
      updated: AT,
    },
    [`POST ${C}/7/messages`]: async (req: Request) => {
      const body = (await req.json()) as { text: string };
      posted.push(body.text);
      return new Response(JSON.stringify(msg(posted.length, body.text)), { status: 200, headers: { "Content-Type": "application/json" } });
    },
    [`GET ${C}/7`]: {
      id: 7,
      project_id: 1,
      title: "Помощник: Настройки проекта",
      agent_id: null,
      archived: false,
      created: AT,
      updated: AT,
      agent_name: null,
      engine: null,
      model: null,
      spent_usd: 0,
    },
    [`GET ${C}/7/messages`]: () =>
      new Response(JSON.stringify({ items: posted.map((t, i) => msg(i + 1, t)), next_before: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    [`GET ${C}/7/turn`]: { chat_id: 7, state: "idle", run_id: null, queued: 0 },
    [`GET ${C}/7/roles`]: [],
    [`GET ${C}/7/critique`]: { chat_id: 7, running: [] },
    [`GET ${C}/7/links`]: { links: [], confirms: [] },
    ...extra,
  });
  return { ...m, posted };
}

async function setup(url: string) {
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={[url]}>
        <AssistantBar pid={1} pathname={url} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  // в углу — только кнопка; панель открывается по нажатию
  expect(screen.queryByRole("region", { name: "Помощник" })).toBeNull();
  const button = await screen.findByRole("button", { name: "Помощник" });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  await userEvent.setup().click(button);
  return screen.findByRole("region", { name: "Помощник" });
}

test("на «Настройках»: подсказка по готовности уходит в новый чат «Помощник» со строкой о месте и разворачивает разговор", async () => {
  const { calls, posted } = api();
  const user = userEvent.setup();
  const bar = await setup("/projects/1/edit");
  await user.click(await within(bar).findByRole("button", { name: "Написать правила для агентов" }));

  await waitFor(() => expect(posted).toHaveLength(1));
  expect(sent(calls, "POST", C)[0]!.body).toEqual({ title: "Помощник: Настройки проекта" });
  expect(posted[0]).toMatch(/^\[Помощник: страница «Настройки проекта», \/projects\/1\/edit; в проекте не заполнено: правила для агентов\./);
  expect(posted[0]).toContain("готовый текст для поля «Правила»");
  // разговор развернулся тут же, есть ссылка на полный чат
  expect(await within(bar).findByRole("link", { name: "Открыть чат" })).toHaveProperty("pathname", "/p/1/c/7");
  expect(sessionStorage.getItem("sheberhana.assistant.1")).toBe("7");

  // второй вопрос — в тот же чат
  await user.type(within(bar).getByRole("textbox", { name: "Вопрос помощнику" }), "а короче?{Enter}");
  await waitFor(() => expect(posted).toHaveLength(2));
  expect(sent(calls, "POST", C)).toHaveLength(1);
  expect(posted[1]!.endsWith("\n\nа короче?")).toBe(true);
});

test("«Собрать документ из моих текстов» кладёт начало в поле и ждёт текстов владельца", async () => {
  const { posted } = api();
  const user = userEvent.setup();
  const bar = await setup("/p/1/docs");
  await user.click(await within(bar).findByRole("button", { name: "Собрать документ из моих текстов" }));
  const box = within(bar).getByRole("textbox", { name: "Вопрос помощнику" }) as HTMLTextAreaElement;
  expect(box.value.startsWith("Собери из этих текстов страницу документа")).toBe(true);
  expect(posted).toHaveLength(0);
});

test("в чате проекта помощника нет", () => {
  api();
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/p/1/c/5"]}>
        <AssistantBar pid={1} pathname="/p/1/c/5" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("button", { name: "Помощник" })).toBeNull();
});

test("Esc и крестик закрывают панель, фокус возвращается на кнопку", async () => {
  api();
  const user = userEvent.setup();
  await setup("/p/1");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Вопрос помощнику" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("region", { name: "Помощник" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Помощник" })));
  await user.click(screen.getByRole("button", { name: "Помощник" }));
  const bar = await screen.findByRole("region", { name: "Помощник" });
  await user.click(within(bar).getByRole("button", { name: "Свернуть помощника" }));
  expect(screen.queryByRole("region", { name: "Помощник" })).toBeNull();
});
