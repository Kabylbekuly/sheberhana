import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { AttentionItem, AttentionKind } from "@sheberhana/shared";
import { json, mockApi, newClient, renderAt } from "../../../test/helpers.tsx";
import { attentionItem, dashboard, engineQuota, project, quota, task } from "../../../test/fixtures.ts";
import { Toaster } from "@/components/ui/sonner";
import { setLanguageForTests } from "@/i18n";
import { AttentionList, blocksText, groupCards, splitBlocks, stalledText } from "./AttentionList.tsx";

// Главная целиком нужна только как фон панели: остальные блоки — заглушки.
vi.mock("../overview/DashboardOverview.tsx", () => ({
  ANCHOR: { waiting: "dashboard-waiting", agents: "dashboard-agents" },
  DashboardProjects: () => null,
}));

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  await setLanguageForTests("ru");
});

const ID = "SPR-1-WEB-ADD_X";
const TASK = task({ id: ID });
const TASK_API = `/api/projects/1/tasks/${ID}`;
const TASK_PAGE = `/p/1/tasks/${ID}`;

function setup(items: AttentionItem[], extra: Record<string, unknown> = {}) {
  const api = mockApi({ "GET /api/dashboard/attention": { items }, ...extra });
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <Toaster />
        <AttentionList />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return api;
}

/** Список, из которого пункт уходит после `answer`/`resume`. */
function setupGone(items: AttentionItem[], extra: Record<string, unknown> = {}) {
  let left = items;
  const gone = () => {
    left = [];
    return json(TASK);
  };
  return setup([], {
    "GET /api/dashboard/attention": () => json({ items: left }),
    [`POST ${TASK_API}/answer`]: gone,
    [`POST ${TASK_API}/resume`]: gone,
    ...extra,
  });
}

const row = (kind: AttentionKind) => document.querySelector(`li[data-kind="${kind}"]`) as HTMLElement;
const block = (name: string) => screen.getByRole("region", { name: new RegExp(`^${name}`) });
const posts = <C extends { method: string }>(calls: C[]): C[] => calls.filter((c) => c.method === "POST" || c.method === "PATCH");

const question = (over: Partial<AttentionItem> = {}) =>
  attentionItem({
    kind: "question",
    project_name: "Kelisti",
    text: "Отчёт агента абзацем… Какой формат даты?",
    question: "Какой формат даты?",
    options: ["ISO 8601", "ДД.ММ.ГГГГ"],
    details: "Отчёт агента абзацем: сделал разбор, осталось решить формат.",
    blocks: 7,
    ...over,
  });

test("раскладка по блокам: «Решить» — вопросы по убыванию blocks, «Принять» — приёмка, «Сбои» — сбои и отказы", () => {
  const items = [
    attentionItem({ kind: "question", task_id: "A", blocks: 0 }),
    attentionItem({ kind: "question", task_id: "B", blocks: 7 }),
    attentionItem({ kind: "plan_ready", task_id: null }),
    attentionItem({ kind: "question", task_id: "C", blocks: 2 }),
    attentionItem({ kind: "hold", task_id: "D" }),
    attentionItem({ kind: "unmerged", task_id: "E" }),
    attentionItem({ kind: "review_waiting", task_id: "F" }),
    attentionItem({ kind: "stalled", task_id: "G" }),
    attentionItem({ kind: "check_failed", task_id: "H" }),
  ];
  const b = splitBlocks(items);
  expect(b.decide.map((x) => x.task_id ?? x.kind)).toEqual(["B", "C", "A", "plan_ready", "D"]);
  expect(b.accept.map((x) => x.task_id)).toEqual(["E", "F"]);
  expect(b.fails.map((x) => x.task_id)).toEqual(["G", "H"]);
});

test("«Решить»: предохранитель очереди — первым, даже после вопросов", () => {
  const items = [
    attentionItem({ kind: "question", task_id: "A", blocks: 5 }),
    attentionItem({ kind: "hold", task_id: "B" }),
    attentionItem({ kind: "fuse", task_id: null }),
  ];
  expect(splitBlocks(items).decide.map((x) => x.task_id ?? x.kind)).toEqual(["fuse", "A", "B"]);
});

test("подписи: «держит N задач», сбой без слова «пауза»", () => {
  expect(blocksText(1)).toBe("держит 1 задачу");
  expect(blocksText(3)).toBe("держит 3 задачи");
  expect(blocksText(7)).toBe("держит 7 задач");
  expect(blocksText(12)).toBe("держит 12 задач");
  expect(stalledText(attentionItem({ kind: "stalled", engine: "claude", changed_files: 3 }))).toBe(
    "claude дважды вышел, не закрыв задачу · 3 файла изменено",
  );
  expect(stalledText(attentionItem({ kind: "stalled", engine: "codex", changed_files: 5 }))).toBe(
    "codex дважды вышел, не закрыв задачу · 5 файлов изменено",
  );
  expect(stalledText(attentionItem({ kind: "stalled", engine: null, changed_files: null }))).toBe("Исполнитель дважды вышел, не закрыв задачу");
});

test("блоки с заголовками; пустой блок не показывается", async () => {
  setup([question(), attentionItem({ kind: "unmerged", task_id: "SPR-1-WEB-DONE" })]);
  await screen.findByText("Какой формат даты?");
  expect(within(block("Решить")).getByText("Какой формат даты?")).toBeTruthy();
  expect(within(block("Принять")).getByRole("button", { name: "Принять" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: /^Сбои/ })).toBeNull();
  expect(screen.getByRole("heading", { name: /Решить/ }).textContent).toBe("Решить1");
});

test("идея, ждущая владельца: текст вопроса в «Решить» и «Ответить» ведёт в оркестр или чат", async () => {
  const idea = (links: { chat: number | null; orchestra: number | null }, text: string) =>
    attentionItem({
      kind: "idea_waiting",
      task_id: null,
      title: null,
      text,
      idea_key: "k",
      idea_waiting: "owner_question",
      idea_links: { ...links, plan: null, main_task: null },
    });
  setup([idea({ chat: 4, orchestra: 9 }, "Нужен ли вход по почте?"), idea({ chat: 5, orchestra: null }, "Какой срок хранения?")]);
  await screen.findByText("Нужен ли вход по почте?");
  const decide = within(block("Решить"));
  expect(decide.getByText("Какой срок хранения?")).toBeTruthy();
  const links = decide.getAllByRole("link", { name: "Ответить" });
  expect(links.map((a) => a.getAttribute("href"))).toEqual(["/p/1/orchestras/9", "/p/1/chats/5"]);
});

test("всё пусто — одна строка «Ничего не ждёт вас»", async () => {
  setup([]);
  expect(await screen.findByText("Ничего не ждёт вас")).toBeTruthy();
  expect(document.querySelector("[data-block]")).toBeNull();
});

test("ошибка загрузки — сообщение и «Повторить»", async () => {
  setup([], { "GET /api/dashboard/attention": () => json({ error: "boom", message: "нет базы" }, 500) });
  expect(await screen.findByText("Не удалось загрузить «Ждёт меня»")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
});

test("карточка вопроса: проект, название, ID мелко, вопрос крупно, «держит 7 задач», варианты, «Подробнее» свёрнуто", async () => {
  setup([question()]);
  const q = await screen.findByText("Какой формат даты?");
  const card = row("question");
  expect(q.className).toContain("text-base");
  expect(q.className).toContain("truncate");
  expect(within(card).getByRole("link", { name: "Kelisti" }).getAttribute("href")).toBe("/p/1");
  expect(within(card).getByRole("link", { name: /Сделать X/ }).getAttribute("href")).toBe(TASK_PAGE);
  expect(within(card).getByText(ID)).toBeTruthy();
  expect(within(card).getByText("держит 7 задач")).toBeTruthy();
  const opts = within(within(card).getByRole("group", { name: "Варианты ответа" })).getAllByRole("button");
  expect(opts.map((b) => b.textContent)).toEqual(["ISO 8601", "ДД.ММ.ГГГГ", "Свой ответ"]);
  // поле своего ответа скрыто, пока его не попросили
  expect(within(card).queryByRole("textbox")).toBeNull();
  const details = card.querySelector("details") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  expect(within(details).getByText("Подробнее")).toBeTruthy();
  expect(details.textContent).toContain("сделал разбор");
});

test("без задач в ожидании метки «держит» нет", async () => {
  setup([question({ blocks: 0 })]);
  await screen.findByText("Какой формат даты?");
  expect(screen.queryByText(/держит/)).toBeNull();
});

test("вопросы в «Решить» — по убыванию blocks", async () => {
  setup([
    question({ task_id: "SPR-1-WEB-A", question: "вопрос A", blocks: 1 }),
    question({ task_id: "SPR-1-WEB-B", question: "вопрос B", blocks: 7 }),
    question({ task_id: "SPR-1-WEB-C", question: "вопрос C", blocks: 3 }),
  ]);
  await screen.findByText("вопрос A");
  const shown = Array.from(document.querySelectorAll("[data-question]")).map((e) => e.textContent);
  expect(shown).toEqual(["вопрос B", "вопрос C", "вопрос A"]);
});

test("клик по варианту — один запрос answer { option } и пункт уходит", async () => {
  const { calls } = setupGone([question()]);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ДД.ММ.ГГГГ" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toMatchObject({ method: "POST", url: `${TASK_API}/answer`, body: { option: 2 } });
  expect(await screen.findByText("Ничего не ждёт вас")).toBeTruthy();
});

test("«Свой ответ» раскрывает поле: пустой не уходит, текст — answer { text }", async () => {
  const { calls } = setupGone([question()]);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Свой ответ" }));
  const field = screen.getByRole("textbox", { name: /Ваш ответ/ });
  await waitFor(() => expect(document.activeElement).toBe(field));
  await user.click(screen.getByRole("button", { name: "Ответить" }));
  expect(await screen.findByText("Заполните поле")).toBeTruthy();
  expect(posts(calls)).toHaveLength(0);
  await user.type(field, "ISO, но без секунд");
  await user.click(screen.getByRole("button", { name: "Ответить" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toMatchObject({ url: `${TASK_API}/answer`, body: { text: "ISO, но без секунд" } });
});

test("старая пауза без вариантов — вопрос и сразу поле ответа; весь текст — под «Подробнее»", async () => {
  const text = "Сделал часть. Вопросы владельцу: 1) какой формат? 2) нужен ли кэш?";
  const { calls } = setupGone([attentionItem({ kind: "question", text, question: "какой формат?", options: [], details: text })]);
  const user = userEvent.setup();
  const field = await screen.findByRole("textbox", { name: /Ваш ответ/ });
  expect(document.querySelector("[data-question]")?.textContent).toBe("какой формат?");
  expect(screen.queryByRole("group", { name: "Варианты ответа" })).toBeNull();
  const items = within(row("question").querySelector("details ol") as HTMLElement).getAllByRole("listitem");
  expect(items.map((i) => i.textContent)).toEqual(["какой формат?", "нужен ли кэш?"]);
  await user.type(field, "ISO; нет");
  await user.click(screen.getByRole("button", { name: "Ответить" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]!.body).toEqual({ text: "ISO; нет" });
});

test("старая пауза без найденного вопроса — показан текст паузы", async () => {
  setup([attentionItem({ kind: "question", text: "нужно решение владельца", question: null })]);
  expect(await screen.findByText("нужно решение владельца")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: /Ваш ответ/ })).toBeTruthy();
});

test("ошибка ответа — в карточке, пункт остаётся", async () => {
  setup([question()], { [`POST ${TASK_API}/answer`]: () => json({ error: "conflict", message: "задача не на паузе" }, 409) });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ISO 8601" }));
  expect(await within(row("question")).findByText(/задача не на паузе/)).toBeTruthy();
  expect(row("question")).toBeTruthy();
});

test("пауза владельца или сервиса — «Снять с паузы» шлёт resume; меню «⋯»", async () => {
  const { calls } = setupGone([attentionItem({ kind: "hold" })]);
  const user = userEvent.setup();
  await screen.findByText("нужно решение владельца");
  expect(within(row("hold")).getByText("пауза")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Другие действия" }));
  const menu = await screen.findAllByRole("menuitem");
  expect(menu.map((i) => i.textContent)).toEqual(["Закрыть как ненужную", "Править карточку"]);
  expect(menu[1]!.getAttribute("href")).toBe(`/p/1/tasks/${ID}/edit`);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryAllByRole("menuitem")).toHaveLength(0));
  await user.click(screen.getByRole("button", { name: "Снять с паузы" }));
  await waitFor(() => expect(posts(calls).some((c) => c.url.endsWith("/resume"))).toBe(true));
});

test("«Снять с паузы» у вопроса — из меню «⋯» с клавиатуры", async () => {
  const { calls } = setupGone([question()]);
  const user = userEvent.setup();
  (await screen.findByRole("button", { name: "Другие действия" })).focus();
  await user.keyboard("{Enter}");
  const items = await screen.findAllByRole("menuitem");
  expect(items.map((i) => i.textContent)).toEqual(["Снять с паузы", "Закрыть как ненужную", "Править карточку"]);
  await user.keyboard("{Enter}");
  await waitFor(() => expect(posts(calls).some((c) => c.url.endsWith("/resume"))).toBe(true));
});

const STALLED = attentionItem({
  kind: "stalled",
  text: "dev-1 завершился, не закрыв задачу",
  details: "dev-1 завершился, не закрыв задачу",
  question: null,
  engine: "claude",
  model: "claude-sonnet-5-5",
  changed_files: 3,
});
const ENGINES = [
  { name: "claude", installed: true },
  { name: "codex", installed: true },
];

test("сбой — в блоке «Сбои», не пауза: что вышло, сколько файлов, «Повторить на другом движке» и «Открыть»", async () => {
  setup([STALLED]);
  await screen.findByRole("button", { name: "Повторить на другом движке" });
  const card = row("stalled");
  expect(within(block("Сбои")).getByText("claude дважды вышел, не закрыв задачу · 3 файла изменено")).toBeTruthy();
  expect(card.textContent).not.toMatch(/пауз/);
  expect(screen.queryByRole("region", { name: /^Решить/ })).toBeNull();
  expect(within(card).getByText("модель: claude-sonnet-5-5")).toBeTruthy();
  expect(within(card).getByRole("button", { name: "Повторить на другом движке" })).toBeTruthy();
  expect(within(card).getByRole("link", { name: "Открыть" }).getAttribute("href")).toBe(TASK_PAGE);
  expect(within(card).queryByRole("button", { name: "Снять с паузы" })).toBeNull();
});

test("«Повторить на другом движке» — PATCH engine на другой установленный и resume", async () => {
  const { calls } = setupGone([STALLED], {
    "GET /api/engines": ENGINES,
    [`PATCH ${TASK_API}`]: TASK,
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Повторить на другом движке" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(2));
  expect(posts(calls)[0]).toMatchObject({ method: "PATCH", url: TASK_API, body: { engine: "codex" } });
  expect(posts(calls)[1]).toMatchObject({ method: "POST", url: `${TASK_API}/resume` });
  expect(await screen.findByText("Повтор на codex")).toBeTruthy();
});

test("«Повторить на другом движке»: других движков нет — ошибка в карточке, задачу не трогаем", async () => {
  const { calls } = setup([STALLED], { "GET /api/engines": [{ name: "claude", installed: true }, { name: "codex", installed: false }] });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Повторить на другом движке" }));
  expect(await within(row("stalled")).findByText(/Других установленных движков нет — кроме claude/)).toBeTruthy();
  expect(posts(calls)).toHaveLength(0);
});

test("остальные виды — строками с нужными кнопками", async () => {
  const kinds: AttentionKind[] = ["bounced", "check_failed", "budget_stop", "unmerged", "review_waiting"];
  setup(kinds.map((kind) => attentionItem({ kind, task_id: `SPR-1-WEB-${kind.toUpperCase()}` })));
  await waitFor(() => expect(row("unmerged")).toBeTruthy());
  const names = (k: AttentionKind) => within(row(k)).queryAllByRole("button").map((b) => b.textContent);
  expect(names("unmerged")).toEqual(["Принять", "Вернуть", "⋯"]);
  for (const k of ["bounced", "check_failed", "review_waiting"] as const) {
    const href = within(row(k)).getByRole("link", { name: "Открыть" }).getAttribute("href");
    expect(href).toContain(`/p/1/tasks/SPR-1-WEB-${k.toUpperCase()}`);
  }
  expect(within(row("budget_stop")).getByRole("link", { name: "К запуску" }).getAttribute("href")).toBe("/p/1/agents");
  expect(within(block("Принять")).getAllByRole("listitem")).toHaveLength(2);
  expect(within(block("Сбои")).getAllByRole("listitem")).toHaveLength(3);
  const user = userEvent.setup();
  await user.click(within(row("unmerged")).getByRole("button", { name: "Другие действия" }));
  const u = await screen.findAllByRole("menuitem");
  expect(u.map((i) => i.textContent)).toEqual(["Изменения"]);
  expect(u[0]!.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-UNMERGED");
});

test("пункты планов — подпись, ссылка на план, других кнопок нет", async () => {
  setup([
    attentionItem({ kind: "plan_ready", task_id: null, title: null, who: "lead", plan_id: 7, text: "план №7 готов" }),
    attentionItem({ kind: "plan_failed", task_id: null, title: null, who: "lead", plan_id: 8, text: "планирование не удалось: x" }),
    attentionItem({ kind: "plan_failed", task_id: null, title: null, who: "lead", text: "без номера" }),
  ]);
  await screen.findByText("план №7 готов");
  const ready = row("plan_ready");
  expect(within(ready).getByText("план ждёт утверждения")).toBeTruthy();
  expect(within(ready).getByRole("link", { name: "Открыть план" }).getAttribute("href")).toBe("/p/1/plans/7");
  expect(within(ready).queryAllByRole("button")).toHaveLength(0);
  const failed = Array.from(document.querySelectorAll('li[data-kind="plan_failed"]')) as HTMLElement[];
  expect(within(failed[0]!).getByText("планирование не удалось")).toBeTruthy();
  expect(within(failed[0]!).getByRole("link", { name: "Открыть план" }).getAttribute("href")).toBe("/p/1/plans/8");
  expect(within(failed[1]!).getByRole("link", { name: "Открыть план" }).getAttribute("href")).toBe("/p/1/plans");
  expect(within(failed[0]!).queryAllByRole("button")).toHaveLength(0);
});

test("пункт вопроса базы знаний — подпись и ссылка «Ответить»", async () => {
  setup([attentionItem({ kind: "kb_question", task_id: null, title: null, who: "lead", question_id: 5, text: "какой формат даты?" })]);
  await screen.findByText("какой формат даты?");
  const r = row("kb_question");
  expect(within(r).getByText("вопрос владельцу")).toBeTruthy();
  expect(within(r).getByRole("link", { name: "Ответить" }).getAttribute("href")).toBe("/p/1/kb/questions#q-5");
  expect(within(r).queryAllByRole("button")).toHaveLength(0);
});

test("пункт лимита движка — подпись и ссылка на /limits", async () => {
  setup([
    attentionItem({ kind: "engine_limit", task_id: null, title: null, who: "dev-1", text: "лимит движка claude исчерпан до 2026-11-25 15:00" }),
  ]);
  await screen.findByText("лимит движка claude исчерпан до 2026-11-25 15:00");
  const r = row("engine_limit");
  expect(within(r).getByText("лимит движка")).toBeTruthy();
  expect(within(r).getByRole("link", { name: "К лимитам" }).getAttribute("href")).toBe("/limits");
  expect(within(r).queryAllByRole("button")).toHaveLength(0);
});

const LIMIT_ITEM = attentionItem({
  kind: "engine_limit",
  who: "auto-1",
  engine: "codex",
  text: "лимит движка codex исчерпан до 2026-12-01 16:22",
});
const LIMIT_ROUTES = {
  "GET /api/engines": [
    { name: "claude", installed: true, version: "2.1.0" },
    { name: "codex", installed: true },
    { name: "antigravity", installed: true },
    { name: "fake", installed: true },
  ],
  "GET /api/quota": quota({
    engines: [
      engineQuota({ engine: "claude" }),
      engineQuota({
        engine: "antigravity",
        level: "over",
        hit: {
          engine: "antigravity",
          text: "limit",
          time: "2026-12-01 12:00:00",
          until: "2026-12-01 18:05:00",
          until_known: true,
          project_id: 1,
          task_id: null,
          run_id: null,
          agent: "auto-2",
        },
      }),
    ],
  }),
  [`PATCH ${TASK_API}`]: TASK,
};

test("лимит движка с задачей: «Запустить на другом движке» — список без упёршегося движка, чужой лимит недоступен", async () => {
  setup([LIMIT_ITEM], LIMIT_ROUTES);
  const user = userEvent.setup();
  const open = await screen.findByRole("button", { name: "Запустить на другом движке" });
  expect(within(row("engine_limit")).getByRole("link", { name: "К лимитам" })).toBeTruthy();
  await user.click(open);
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["claude2.1.0", "antigravityлимит до 18:05"]));
  expect(within(menu).getByRole("menuitem", { name: /^antigravity/ }).getAttribute("aria-disabled")).toBe("true");
});

test("лимит движка: выбор движка — PATCH engine со сбросом модели и запуск исполнителя", async () => {
  const { calls } = setup([LIMIT_ITEM], {
    ...LIMIT_ROUTES,
    [`POST ${TASK_API}/start`]: { task: TASK, runner: "auto-3" },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Запустить на другом движке" }));
  await user.click(await within(await screen.findByRole("menu")).findByRole("menuitem", { name: /^claude/ }));
  await waitFor(() => expect(posts(calls)).toHaveLength(2));
  expect(posts(calls)[0]).toMatchObject({ method: "PATCH", url: TASK_API, body: { engine: "claude", model: "" } });
  expect(posts(calls)[1]).toMatchObject({ method: "POST", url: `${TASK_API}/start` });
  expect(await screen.findByText("Перенесена на claude, исполнитель запущен")).toBeTruthy();
});

test("лимит движка: запуск отклонён — движок всё равно сменён, причина в уведомлении", async () => {
  const { calls } = setup([LIMIT_ITEM], {
    ...LIMIT_ROUTES,
    [`POST ${TASK_API}/start`]: () => json({ error: "нет свободных мест для исполнителя" }, 409),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Запустить на другом движке" }));
  await user.click(await within(await screen.findByRole("menu")).findByRole("menuitem", { name: /^claude/ }));
  expect(await screen.findByText("Перенесена на claude")).toBeTruthy();
  expect(await screen.findByText(/^запуск отложен: .+ — задача ждёт в «Новых»$/)).toBeTruthy();
  expect(posts(calls)[0]).toMatchObject({ method: "PATCH", body: { engine: "claude", model: "" } });
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

/** Главная с одним пунктом; задача открывается панелью поверх. */
function home(item: AttentionItem) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": [TASK],
    [`GET /api/projects/1/tasks?parent=${ID}`]: [],
    "GET /api/projects/1/runners": [],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/attention": { items: [item] },
    [`GET ${TASK_API}`]: () => json({ ...task({ status: "hold", hold_reason: item.text }), body: "Описание задачи", events: [] }),
  });
}

test("клик по задаче открывает панель поверх списка и меняет адрес; Esc возвращает к списку", async () => {
  home(attentionItem({ kind: "hold" }));
  const user = userEvent.setup();
  const { router } = renderAt("/");
  const link = await screen.findByRole("link", { name: /Сделать X/ });
  // адрес у ссылки настоящий: Cmd/Ctrl+клик и средняя кнопка откроют полную страницу в новой вкладке
  expect(link.getAttribute("href")).toBe(TASK_PAGE);
  await user.click(link);
  const panel = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe(TASK_PAGE);
  expect(await within(panel).findByText("Описание задачи")).toBeTruthy();
  // список остался под панелью
  expect(row("hold")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/");
  expect(document.activeElement).toBe(link);
});

test("«Открыть» у сбоя открывает задачу панелью", async () => {
  home(STALLED);
  const user = userEvent.setup();
  const { router } = renderAt("/");
  await user.click(await screen.findByRole("link", { name: "Открыть" }));
  const panel = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe(TASK_PAGE);
  expect(await within(panel).findByText("Описание задачи")).toBeTruthy();
  expect(row("stalled")).toBeTruthy();
});

async function openArchive(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Другие действия" }));
  await user.click(await screen.findByRole("menuitem", { name: "Закрыть как ненужную" }));
}

const ARCHIVED = { ...TASK, left_worktree: false };
const ARCHIVE_URL = `${TASK_API}/archive`;

test("«Закрыть как ненужную»: без причины запроса нет, с причиной — один archive", async () => {
  const { calls } = setup([attentionItem({ kind: "hold" })], { [`POST ${ARCHIVE_URL}`]: ARCHIVED });
  const user = userEvent.setup();
  await openArchive(user);
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Закрыть как ненужную" }));
  expect(await within(dialog).findByText("Заполните поле")).toBeTruthy();
  expect(posts(calls)).toHaveLength(0);
  await user.click(within(dialog).getByRole("button", { name: "дубль" }));
  await user.click(within(dialog).getByRole("button", { name: "Закрыть как ненужную" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts(calls)).toHaveLength(1);
  expect(posts(calls)[0]).toMatchObject({ url: ARCHIVE_URL, body: { reason: "дубль" } });
});

test("«Закрыть как ненужную»: ошибка сервиса — в диалоге, диалог остаётся; Esc закрывает", async () => {
  setup([question()], { [`POST ${ARCHIVE_URL}`]: () => json({ error: "conflict", message: "нельзя закрыть" }, 409) });
  const user = userEvent.setup();
  await openArchive(user);
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox"), "не нужна совсем");
  await user.click(within(dialog).getByRole("button", { name: "Закрыть как ненужную" }));
  expect(await within(dialog).findByText(/нельзя закрыть/)).toBeTruthy();
  expect(screen.getByRole("dialog")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("«Принять» открывает окно «Влить»; «Влить» шлёт merge с id и показывает итог", async () => {
  const result = (r: string) => [{ id: ID, result: r, message: `итог: ${r}` }];
  let res = result("merged");
  const { calls } = setup([attentionItem({ kind: "unmerged" })], { "POST /api/projects/1/merge": () => json(res) });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Принять" }));
  expect(calls.some((c) => c.url === "/api/projects/1/merge")).toBe(false);
  await user.click(within(await screen.findByRole("alertdialog", { name: "Влить" })).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/projects/1/merge")).toBe(true));
  expect(calls.find((c) => c.url === "/api/projects/1/merge")?.body).toEqual({ id: ID });
  expect(await screen.findByText("итог: merged")).toBeTruthy();
  res = result("bounced");
  await user.click(screen.getByRole("button", { name: "Принять" }));
  await user.click(within(await screen.findByRole("alertdialog", { name: "Влить" })).getByRole("button", { name: "Влить" }));
  expect(await screen.findByText("итог: bounced")).toBeTruthy();
  expect(calls.some((c) => c.url.endsWith("/rating"))).toBe(false);
});

test("«Принять» → окно: звёзды и «почему» уходят оценкой после слияния", async () => {
  const { calls } = setup([attentionItem({ kind: "unmerged" })], {
    "POST /api/projects/1/merge": [{ id: ID, result: "merged", message: "влита abc1234" }],
    [`POST ${TASK_API}/rating`]: { id: 1, project_id: 1, task_id: ID, by_kind: "owner", by_name: "owner", stars: 4, text: "чисто", time: "2026-11-28 12:00:00", agent_id: null, engine: "claude", model: "opus" },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Принять" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Влить" });
  await user.click(within(dialog).getByRole("radio", { name: "4 звезды" }));
  await user.type(within(dialog).getByRole("textbox", { name: "Почему такая оценка" }), "чисто");
  await user.click(within(dialog).getByRole("button", { name: "Влить" }));
  expect(await screen.findByText("Влита · оценка 4 из 5")).toBeTruthy();
  expect(posts(calls).map((c) => [c.url, c.body])).toEqual([
    ["/api/projects/1/merge", { id: ID }],
    [`${TASK_API}/rating`, { stars: 4, text: "чисто" }],
  ]);
});

test("пункт «PR готов к слиянию» — в «Принять», кнопка «Влить» вызывает merge", async () => {
  const { calls } = setup([attentionItem({ kind: "unmerged", text: "PR готов к слиянию" })], {
    "POST /api/projects/1/merge": [{ id: ID, result: "merged", message: "PR #42 влит" }],
  });
  const user = userEvent.setup();
  expect(await screen.findByText("PR готов к слиянию")).toBeTruthy();
  const accept = block("Принять");
  expect(within(accept).getByText("PR готов к слиянию")).toBeTruthy();
  expect(within(accept).getByText("PR готов")).toBeTruthy();
  await user.click(within(accept).getByRole("button", { name: "Влить" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Влить" });
  expect(within(dialog).getByText(`Влить PR задачи ${ID}?`)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/projects/1/merge")).toBe(true));
  expect(calls.find((c) => c.url === "/api/projects/1/merge")?.body).toEqual({ id: ID });
  expect(await screen.findByText("PR #42 влит")).toBeTruthy();
});

const attentionGets = (calls: { method: string; url: string }[]) =>
  calls.filter((c) => c.method === "GET" && c.url === "/api/dashboard/attention");
const shownIds = () => Array.from(document.querySelectorAll("li[data-kind]")).map((li) => /SPR-1-WEB-T\d+/.exec(li.textContent ?? "")?.[0]);

test("страницы: 23 карточки — видно 10, «1 из 3», «→» показывает следующие 10; «Показать все» нет, запрос один", async () => {
  const items = Array.from({ length: 23 }, (_, i) => attentionItem({ task_id: `SPR-1-WEB-T${i}` }));
  const { calls } = setup(items);
  const user = userEvent.setup();
  const next = await screen.findByRole("button", { name: "Следующая страница" });
  const prev = screen.getByRole("button", { name: "Предыдущая страница" });
  expect(next.textContent).toBe("→");
  expect(prev.textContent).toBe("←");
  expect(screen.getByRole("heading", { name: /Решить/ }).textContent).toBe("Решить23");
  expect(shownIds()).toEqual(Array.from({ length: 10 }, (_, i) => `SPR-1-WEB-T${i}`));
  expect(screen.getByText("1 из 3")).toBeTruthy();
  expect((prev as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: /Показать все/ })).toBeNull();

  await user.click(next);
  expect(screen.getByText("2 из 3")).toBeTruthy();
  expect(shownIds()).toEqual(Array.from({ length: 10 }, (_, i) => `SPR-1-WEB-T${i + 10}`));
  // синяя кнопка — только у самой первой карточки блока, на второй странице её нет
  expect(screen.getAllByRole("button").filter((b) => b.getAttribute("data-variant") === "default")).toHaveLength(0);

  await user.click(next);
  expect(screen.getByText("3 из 3")).toBeTruthy();
  expect(shownIds()).toEqual(["SPR-1-WEB-T20", "SPR-1-WEB-T21", "SPR-1-WEB-T22"]);
  expect((next as HTMLButtonElement).disabled).toBe(true);

  await user.click(prev);
  expect(screen.getByText("2 из 3")).toBeTruthy();
  expect(attentionGets(calls)).toHaveLength(1);
  expect(sessionStorage.length).toBe(0);
});

test("страницы: 10 карточек и меньше — листания нет", async () => {
  setup(Array.from({ length: 10 }, (_, i) => attentionItem({ task_id: `SPR-1-WEB-T${i}` })));
  await waitFor(() => expect(document.querySelectorAll("li[data-kind]")).toHaveLength(10));
  expect(screen.queryByRole("navigation", { name: "Страницы" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Следующая страница" })).toBeNull();
});

test("страницы: карточки последней страницы ушли — показана последняя из оставшихся", async () => {
  const all = Array.from({ length: 11 }, (_, i) => attentionItem({ task_id: `SPR-1-WEB-T${i}` }));
  let left = all;
  setup([], {
    "GET /api/dashboard/attention": () => json({ items: left }),
    "POST /api/projects/1/tasks/SPR-1-WEB-T10/resume": () => {
      left = all.slice(0, 10);
      return json(TASK);
    },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Следующая страница" }));
  expect(shownIds()).toEqual(["SPR-1-WEB-T10"]);
  await user.click(screen.getByRole("button", { name: "Снять с паузы" }));
  await waitFor(() => expect(document.querySelectorAll("li[data-kind]")).toHaveLength(10));
  expect(shownIds()[0]).toBe("SPR-1-WEB-T0");
  expect(screen.queryByRole("navigation", { name: "Страницы" })).toBeNull();
});

const holdAsk = (over: Partial<AttentionItem> = {}) =>
  attentionItem({ kind: "hold", text: "Проверка в песочнице не прошла. Перезапустить?", options: ["Да", "Нет"], ...over });

test("пауза с вариантами: кнопки «Да», «Нет», «Свой ответ», поля нет; «Да» шлёт answer { option: 1 }", async () => {
  const { calls } = setupGone([holdAsk()]);
  const user = userEvent.setup();
  const yes = await screen.findByRole("button", { name: "Да" });
  const card = row("hold");
  const opts = within(within(card).getByRole("group", { name: "Варианты ответа" })).getAllByRole("button");
  expect(opts.map((b) => b.textContent)).toEqual(["Да", "Нет", "Свой ответ"]);
  expect(within(card).queryByRole("textbox")).toBeNull();
  // первая кнопка первой карточки — основная; «Снять с паузы» ушла в меню
  expect(yes.getAttribute("data-variant")).toBe("default");
  expect(within(card).queryByRole("button", { name: "Снять с паузы" })).toBeNull();
  await user.click(within(card).getByRole("button", { name: "Другие действия" }));
  expect((await screen.findAllByRole("menuitem")).map((i) => i.textContent)).toEqual(["Снять с паузы", "Закрыть как ненужную", "Править карточку"]);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryAllByRole("menuitem")).toHaveLength(0));
  await user.click(yes);
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toMatchObject({ method: "POST", url: `${TASK_API}/answer`, body: { option: 1 } });
  expect(await screen.findByText("Ничего не ждёт вас")).toBeTruthy();
});

test("пауза с вариантами: «Свой ответ» открывает поле «Ваш ответ» ниже, отправка шлёт { text }", async () => {
  const { calls } = setupGone([holdAsk()]);
  const user = userEvent.setup();
  const own = await screen.findByRole("button", { name: "Свой ответ" });
  expect(own.getAttribute("aria-expanded")).toBe("false");
  await user.click(own);
  expect(own.getAttribute("aria-expanded")).toBe("true");
  const field = screen.getByRole("textbox", { name: /Ваш ответ/ });
  // поле — вторым шагом, после кнопок вариантов
  const group = screen.getByRole("group", { name: "Варианты ответа" });
  expect(group.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await user.type(field, "перезапусти позже");
  await user.click(screen.getByRole("button", { name: "Ответить" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toMatchObject({ url: `${TASK_API}/answer`, body: { text: "перезапусти позже" } });
});

test("вопрос и пауза — одной строкой (truncate, полный текст в title); пояснение скрыто до «Подробнее»", async () => {
  const long = "Проверка в песочнице не прошла: 1) нет доступа к сети 2) тесты упали по времени";
  setup([question({ task_id: "SPR-1-WEB-Q" }), attentionItem({ kind: "hold", task_id: "SPR-1-WEB-H", text: long })]);
  const user = userEvent.setup();
  const q = await screen.findByText("Какой формат даты?");
  expect(q.tagName).toBe("P");
  expect(q.className).toContain("truncate");
  expect(q.getAttribute("title")).toBe("Какой формат даты?");
  const qDetails = row("question").querySelector("details") as HTMLDetailsElement;
  expect(qDetails.open).toBe(false);
  expect(qDetails.textContent).toContain("сделал разбор");

  const hold = row("hold");
  const line = hold.querySelector("[data-question]") as HTMLElement;
  expect(line.className).toContain("truncate");
  expect(line.getAttribute("title")).toBe(long);
  expect(line.querySelector("ol")).toBeNull();
  // полный текст паузы — списком под «Подробнее»
  const hDetails = hold.querySelector("details") as HTMLDetailsElement;
  expect(hDetails.open).toBe(false);
  await user.click(within(hDetails).getByText("Подробнее"));
  expect(hDetails.open).toBe(true);
  expect(within(hDetails.querySelector("ol") as HTMLElement).getAllByRole("listitem").map((i) => i.textContent)).toEqual([
    "нет доступа к сети",
    "тесты упали по времени",
  ]);
});

test("короткая пауза без пояснения — «Подробнее» нет", async () => {
  setup([attentionItem({ kind: "hold" })]);
  await screen.findByText("нужно решение владельца");
  expect(row("hold").querySelector("details")).toBeNull();
});

test("пункты одной задачи — одна карточка с «Ещё по задаче: 1»; раскрытие показывает второй пункт с его кнопками", async () => {
  const { calls } = setup(
    [
      question(),
      attentionItem({ kind: "unmerged", task_id: "SPR-1-WEB-DONE" }),
      attentionItem({ kind: "engine_limit", who: "auto-1", engine: "codex", text: "лимит движка codex исчерпан до 2026-12-01 16:22" }),
      // тот же ID в другом проекте — другая задача
      attentionItem({ kind: "engine_limit", project_id: 2, project_name: "beta", text: "лимит движка claude исчерпан" }),
    ],
    LIMIT_ROUTES,
  );
  const user = userEvent.setup();
  const more = await screen.findByRole("button", { name: "Ещё по задаче: 1" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  // число в заголовке — число карточек; лимит той же задачи в «Сбои» отдельной строкой не попал
  expect(screen.getByRole("heading", { name: /Решить/ }).textContent).toBe("Решить1");
  expect(screen.getByRole("heading", { name: /Сбои/ }).textContent).toBe("Сбои1");
  expect(document.querySelectorAll("li[data-kind]")).toHaveLength(3);
  const card = row("question");
  expect(card.contains(more)).toBe(true);
  expect(within(card).queryByRole("button", { name: "Запустить на другом движке" })).toBeNull();

  await user.click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  const inner = card.querySelector('li[data-kind="engine_limit"]') as HTMLElement;
  expect(within(inner).getByText("лимит движка codex исчерпан до 2026-12-01 16:22")).toBeTruthy();
  expect(within(inner).getByRole("link", { name: "К лимитам" }).getAttribute("href")).toBe("/limits");
  // действия второго пункта работают; основная (синяя) кнопка остаётся у главного пункта
  const run = within(inner).getByRole("button", { name: "Запустить на другом движке" });
  expect(run.getAttribute("data-variant")).not.toBe("default");
  await user.click(run);
  await waitFor(() => expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toContain("claude2.1.0"));
  await user.keyboard("{Escape}");

  await user.click(more);
  expect(card.querySelector('li[data-kind="engine_limit"]')).toBeNull();
  expect(attentionGets(calls)).toHaveLength(1);
});

test("groupCards: главный пункт — первый в порядке сервера, остальные пункты задачи — в rest; без задачи — отдельно", () => {
  const items = [
    attentionItem({ kind: "question", task_id: "A", blocks: 0 }),
    attentionItem({ kind: "question", task_id: "B", blocks: 5 }),
    attentionItem({ kind: "plan_ready", task_id: null }),
    attentionItem({ kind: "plan_ready", task_id: null }),
    attentionItem({ kind: "hold", task_id: "C" }),
    attentionItem({ kind: "engine_limit", task_id: "A" }),
    attentionItem({ kind: "run_silent", task_id: "A" }),
    attentionItem({ kind: "run_silent", task_id: "D" }),
    attentionItem({ kind: "engine_limit", task_id: "C", project_id: 2 }),
    // имя из прототипа объекта — обычный ID, а не «уже встречался»
    attentionItem({ kind: "run_silent", task_id: "constructor" }),
  ];
  const b = groupCards(items);
  expect(b.decide.map((c) => [c.lead.task_id ?? c.lead.kind, c.rest.map((r) => r.kind)])).toEqual([
    ["B", []],
    ["A", ["engine_limit", "run_silent"]],
    ["plan_ready", []],
    ["plan_ready", []],
    ["C", []],
  ]);
  expect(b.accept).toEqual([]);
  expect(b.fails.map((c) => [c.lead.task_id, c.lead.project_id, c.rest.length])).toEqual([
    ["D", 1, 0],
    ["C", 2, 0],
    ["constructor", 1, 0],
  ]);
});

test("синяя кнопка в блоке одна — у верхнего пункта; пункты меню не ниже 32px", async () => {
  setup(Array.from({ length: 3 }, (_, i) => question({ task_id: `SPR-1-WEB-T${i}` })));
  await screen.findAllByRole("button", { name: "ISO 8601" });
  const blue = screen.getAllByRole("button").filter((b) => b.getAttribute("data-variant") === "default");
  expect(blue).toHaveLength(1);
  expect(document.querySelectorAll("li[data-kind]")[0]!.contains(blue[0]!)).toBe(true);
  const user = userEvent.setup();
  await user.click(screen.getAllByRole("button", { name: "Другие действия" })[0]!);
  for (const it of await screen.findAllByRole("menuitem")) expect(it.className).toContain("min-h-8");
});

const RETURN_URL = `${TASK_API}/return`;
const DRAFT_KEY = `sheberhana.return-drafts.1.${ID}`;

test("«Вернуть»: пусто — кнопка неактивна; общий текст уходит как { text, comments: [] }", async () => {
  localStorage.clear();
  const { calls } = setup([attentionItem({ kind: "unmerged" })], { [`POST ${RETURN_URL}`]: TASK });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Вернуть" }));
  const dialog = await screen.findByRole("dialog");
  const submit = within(dialog).getByRole("button", { name: "Вернуть с замечанием" });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  expect(within(dialog).getByText(/Замечаний к строкам: 0/)).toBeTruthy();
  expect(within(dialog).getByRole("link", { name: "Открыть изменения" }).getAttribute("href")).toBe(`${TASK_PAGE}?tab=diff`);
  await user.type(within(dialog).getByRole("textbox", { name: /Общее замечание/ }), "поправь");
  expect(within(dialog).getByLabelText("Предпросмотр сообщения").textContent).toContain("ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь");
  await user.click(submit);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts(calls)).toHaveLength(1);
  expect(posts(calls)[0]).toMatchObject({ url: RETURN_URL, body: { text: "поправь", comments: [] } });
  expect(await screen.findByText("Возвращена исполнителю")).toBeTruthy();
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
});

test("«Вернуть»: замечания к строкам из localStorage уходят в теле, черновик очищается", async () => {
  const c = { path: "src/a.ts", line: 3, side: "new", text: "лишнее" };
  localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: "", comments: [c] }));
  const { calls } = setup([attentionItem({ kind: "unmerged" })], { [`POST ${RETURN_URL}`]: TASK });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Вернуть" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText(/Замечаний к строкам: 1/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Вернуть с замечанием" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls.find((x) => x.url === RETURN_URL)?.body).toEqual({ text: "", comments: [c] });
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
});

test("«Вернуть»: ошибка сервиса — в диалоге, текст и черновик сохранены", async () => {
  localStorage.clear();
  setup([attentionItem({ kind: "unmerged" })], {
    [`POST ${RETURN_URL}`]: () => json({ error: "conflict", message: "задача уже влита" }, 409),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Вернуть" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox", { name: /Общее замечание/ }), "текст");
  await user.click(within(dialog).getByRole("button", { name: "Вернуть с замечанием" }));
  expect(await within(dialog).findByText(/задача уже влита/)).toBeTruthy();
  expect((within(dialog).getByRole("textbox", { name: /Общее замечание/ }) as HTMLTextAreaElement).value).toBe("текст");
  expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).text).toBe("текст");
  localStorage.clear();
});

test("длинный текст строки — «Показать полностью»; нумерованные части — списком", async () => {
  setup([attentionItem({ kind: "check_failed", text: "Не прошло: 1) типы? 2) тесты? 3) сборка?" })]);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Показать полностью" }));
  const items = within(document.querySelector("li[data-kind] ol") as HTMLElement).getAllByRole("listitem");
  expect(items.map((i) => i.textContent)).toEqual(["типы?", "тесты?", "сборка?"]);
  await user.click(screen.getByRole("button", { name: "Свернуть" }));
  expect(document.querySelector("li[data-kind] ol")).toBeNull();
});

const mcpRequest = (over: Partial<AttentionItem> = {}) =>
  attentionItem({
    kind: "mcp_request",
    task_id: null,
    title: null,
    who: "Claude Desktop",
    text: "внешний ИИ «Claude Desktop» просит: archive_task SPR-1-WEB-X",
    mcp_request_id: 5,
    mcp_tool: "archive_task",
    ...over,
  });
const MCP_REQ = (id: number, what: string) => `/api/mcp-requests/${id}/${what}`;
const mcpAnswer = (status: string, result = "") => ({
  id: 5,
  key_id: 1,
  key_name: "Claude Desktop",
  tool: "archive_task",
  args: {},
  project_id: 1,
  status,
  result,
  created: "2026-11-30 10:00:00",
  decided: "2026-11-30 10:01:00",
});

test("«внешний ИИ просит»: в «Решить», текст запроса, кнопки «Разрешить» и «Отклонить»", async () => {
  setup([mcpRequest()]);
  await screen.findByText(/просит: archive_task/);
  const li = row("mcp_request");
  expect(within(block("Решить")).getByText(/просит: archive_task/)).toBeTruthy();
  expect(within(li).getByText("внешний ИИ просит")).toBeTruthy();
  expect(within(li).getByText("archive_task")).toBeTruthy();
  expect(within(li).getByRole("button", { name: "Разрешить" })).toBeTruthy();
  expect(within(li).getByRole("button", { name: "Отклонить" })).toBeTruthy();
});

test("«Разрешить» — POST approve, пункт уходит; сбой действия — уведомлением", async () => {
  let left = [mcpRequest()];
  const { calls } = setup([], {
    "GET /api/dashboard/attention": () => json({ items: left }),
    [`POST ${MCP_REQ(5, "approve")}`]: () => {
      left = [];
      return json(mcpAnswer("failed", "задача уже в архиве"));
    },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Разрешить" }));
  await waitFor(() => expect(document.querySelector('li[data-kind="mcp_request"]')).toBeNull());
  expect(posts(calls).map((c) => c.url)).toEqual([MCP_REQ(5, "approve")]);
  expect(await screen.findByText("Разрешено, но не выполнилось")).toBeTruthy();
});

test("«Отклонить» — POST reject; ошибка сервиса — у пункта", async () => {
  const { calls } = setup([mcpRequest()], {
    [`POST ${MCP_REQ(5, "reject")}`]: () => json({ error: "conflict", message: "Запрос MCP 5 уже решён: approved" }, 409),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Отклонить" }));
  expect((await within(row("mcp_request")).findAllByText(/уже решён/)).length).toBeGreaterThan(0);
  expect(posts(calls).map((c) => c.url)).toEqual([MCP_REQ(5, "reject")]);
});

test("узкий экран (375 px): карточки во всю ширину, кнопки ответа и «Принять» не меньше 44 px (min-h-11), без горизонтальной прокрутки", async () => {
  setup([question(), attentionItem({ kind: "unmerged", task_id: "SPR-1-WEB-DONE" })]);
  await screen.findByText("Какой формат даты?");
  const listRoot = document.querySelector("[data-block]")?.parentElement as HTMLElement;
  expect(listRoot.className).toContain("overflow-x-hidden");
  expect(listRoot.className).toContain("w-full");

  const qCard = row("question");
  expect(qCard.className).toContain("w-full");
  expect(qCard.className).toContain("min-w-0");
  for (const name of ["ISO 8601", "ДД.ММ.ГГГГ", "Свой ответ"]) {
    expect(within(qCard).getByRole("button", { name }).className).toContain("min-h-11");
  }

  const uCard = row("unmerged");
  expect(uCard.className).toContain("w-full");
  expect(uCard.className).toContain("min-w-0");
  expect(within(uCard).getByRole("button", { name: "Принять" }).className).toContain("min-h-11");
  expect(within(uCard).getByRole("button", { name: "Вернуть" }).className).toContain("min-h-11");
});

const RUN_SILENT = attentionItem({
  kind: "run_silent",
  who: "auto-2",
  engine: "claude",
  model: "opus",
  run_id: 42,
  last_output: "2026-11-20 10:00:00",
  silent_minutes: 15,
  last_step: "npm test",
  text: "auto-2 молчит 15 мин (последний шаг: npm test)",
});

const COST_DRIFT = attentionItem({
  kind: "cost_drift",
  project_id: 0,
  project_name: "",
  task_id: null,
  title: null,
  who: null,
  engine: "claude",
  cost_day: "2026-11-20",
  ours_usd: 1.2,
  ccusage_usd: 2.5,
  diff_pct: -52,
  text: "расход за 2026-11-20: у нас $1.20, у ccusage $2.50 (−52%)",
});

test("backup_failed: в блоке «Сбои», своя подпись, кнопка «К копиям» на /backup", async () => {
  setup([
    attentionItem({
      kind: "backup_failed",
      project_id: 0,
      project_name: "",
      task_id: null,
      title: null,
      who: "backup",
      text: "Копия базы не сделана или не прошла проверку: integrity_check",
    }),
  ]);
  await screen.findByText(/Копия базы не сделана/);

  const li = row("backup_failed");
  expect(block("Сбои").contains(li)).toBe(true);
  expect(within(li).getByText("копия базы не прошла")).toBeTruthy();
  const links = within(li).getAllByRole("link");
  expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["К копиям", "/backup"]]);
});

test("run_silent: в блоке «Сбои», подпись «последний вывод …», «Запуски» и «Остановить» шлёт runners/stop с { name }", async () => {
  let left: AttentionItem[] = [RUN_SILENT];
  const { calls } = setup([], {
    "GET /api/dashboard/attention": () => json({ items: left }),
    "POST /api/projects/1/runners/stop": () => {
      left = [];
      return json({ stopped: ["auto-2"] });
    },
  });
  const user = userEvent.setup();
  await screen.findByText(/auto-2 молчит 15 мин/);

  const fails = block("Сбои");
  const li = row("run_silent");
  expect(fails.contains(li)).toBe(true);
  expect(within(li).getByText("нет вывода")).toBeTruthy();
  expect(li.querySelector("[data-last-output]")?.textContent).toMatch(/^последний вывод /);
  expect(within(li).getByRole("link", { name: "Запуски" }).getAttribute("href")).toBe(TASK_PAGE);

  await user.click(within(li).getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toMatchObject({
    method: "POST",
    url: "/api/projects/1/runners/stop",
    body: { name: "auto-2" },
  });
  expect(await screen.findByText("auto-2 остановлен")).toBeTruthy();
  expect(await screen.findByText("Ничего не ждёт вас")).toBeTruthy();
});

test("run_silent: без имени исполнителя нет «Остановить»; без задачи «Запуски» ведёт к исполнителям проекта", async () => {
  setup([attentionItem({ ...RUN_SILENT, who: null, task_id: null, title: null, last_output: undefined })]);
  await screen.findByText(/auto-2 молчит 15 мин/);
  const li = row("run_silent");
  expect(within(li).getByRole("link", { name: "Запуски" }).getAttribute("href")).toBe("/p/1/agents");
  expect(within(li).queryByRole("button", { name: "Остановить" })).toBeNull();
  expect(li.querySelector("[data-last-output]")).toBeNull();
});

test("run_silent: ошибка остановки показывается уведомлением, пункт остаётся", async () => {
  setup([RUN_SILENT], {
    "POST /api/projects/1/runners/stop": () => json({ error: "not_found", message: "исполнитель не найден" }, 404),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Остановить" }));
  expect(await screen.findByText(/исполнитель не найден/)).toBeTruthy();
  expect(row("run_silent")).toBeTruthy();
});

test("cost_drift: в блоке «Сбои», без ссылки на проект, кнопка «К расходу» на /usage", async () => {
  setup([COST_DRIFT]);
  await screen.findByText(/расход за 2026-11-20/);

  const fails = block("Сбои");
  const li = row("cost_drift");
  expect(fails.contains(li)).toBe(true);
  expect(within(li).getByText("цена расходится с ccusage")).toBeTruthy();
  const links = within(li).getAllByRole("link");
  expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["К расходу", "/usage"]]);
  expect(within(li).queryAllByRole("button")).toHaveLength(0);
});

const FUSE = attentionItem({
  kind: "fuse",
  task_id: null,
  title: null,
  who: "fuse",
  text: "предохранитель: задачи подряд упали одинаково (SPR-1-WEB-A, SPR-1-WEB-B) — не удалось создать worktree /x/SPR-1-WEB-B. Новые задачи проекта не берутся, автоплей стоит. Исправьте причину и нажмите «Продолжить»: эти задачи снимутся с паузы, очередь пойдёт дальше",
});

test("fuse: в блоке «Решить», «Продолжить» шлёт fuse/reset, сообщает снятые задачи, пункт уходит; «К проекту» ведёт на доску", async () => {
  let left: AttentionItem[] = [FUSE];
  const { calls } = setup([], {
    "GET /api/dashboard/attention": () => json({ items: left }),
    "POST /api/projects/1/fuse/reset": () => {
      left = [];
      return json({ resumed: ["SPR-1-WEB-A", "SPR-1-WEB-B"] });
    },
  });
  const user = userEvent.setup();
  await screen.findByText(/задачи подряд упали одинаково/);
  const li = row("fuse");
  expect(block("Решить").contains(li)).toBe(true);
  expect(within(li).getByText("предохранитель")).toBeTruthy();
  expect(within(li).getByRole("link", { name: "К проекту" }).getAttribute("href")).toBe("/p/1");

  await user.click(within(li).getByRole("button", { name: "Продолжить" }));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toMatchObject({ method: "POST", url: "/api/projects/1/fuse/reset" });
  expect(await screen.findByText("Очередь продолжена")).toBeTruthy();
  expect(await screen.findByText("сняты с паузы: SPR-1-WEB-A, SPR-1-WEB-B")).toBeTruthy();
  expect(await screen.findByText("Ничего не ждёт вас")).toBeTruthy();
});

test("fuse: предохранитель уже сняли (409) — ошибка уведомлением, пункт остаётся до перечитывания", async () => {
  setup([FUSE], {
    "POST /api/projects/1/fuse/reset": () => json({ error: "conflict", message: "предохранитель проекта не срабатывал — продолжать нечего" }, 409),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Продолжить" }));
  expect(await screen.findByText(/не срабатывал/)).toBeTruthy();
  expect(row("fuse")).toBeTruthy();
});

test("стык с сервером: длинный угаданный вопрос в паузе не дублируется под «Подробнее», а у sheber ask с отдельным details сохраняется", async () => {
  const guessed = "Нужно расширить scope на app/web/src/pages/dashboard/attention/AttentionList.tsx или разрешить правку?";
  const fullReason = `Сделал разбор задачи.\n${guessed}`;
  const askedLong = "Какой формат хранения снимков состояния выбрать для ежедневной выгрузки всех проектов?";
  setup([
    attentionItem({
      kind: "question",
      task_id: "SPR-1-WEB-HOLD",
      text: fullReason,
      question: guessed,
      options: ["Нужно расширить scope на app/web/src/pages/dashboard/attention/AttentionList.tsx", "разрешить правку"],
      details: fullReason,
    }),
    attentionItem({
      kind: "question",
      task_id: "SPR-1-WEB-ASK",
      text: askedLong,
      question: askedLong,
      options: ["JSON", "SQLite"],
      details: "Отдельное пояснение агента без повтора вопроса.",
    }),
  ]);
  await screen.findByText(guessed);
  const cards = document.querySelectorAll('li[data-kind="question"]');
  const holdDetails = cards[0]!.querySelector("details") as HTMLDetailsElement;
  expect((holdDetails.textContent ?? "").split(guessed)).toHaveLength(2);
  const askDetails = cards[1]!.querySelector("details") as HTMLDetailsElement;
  expect(askDetails.textContent).toContain(askedLong);
  expect(askDetails.textContent).toContain("Отдельное пояснение агента без повтора вопроса.");
});

test("по-английски: заголовки блоков, «More on this task: 1» и листание страниц «1 of 2»", async () => {
  await setLanguageForTests("en");
  const items = [
    ...Array.from({ length: 11 }, (_, i) => attentionItem({ task_id: `SPR-1-WEB-E${i}`, options: ["Continue"] })),
    attentionItem({ kind: "engine_limit", task_id: "SPR-1-WEB-E0", engine: "codex", text: "лимит движка codex исчерпан" }),
  ];
  setup(items);
  const user = userEvent.setup();
  expect((await screen.findByRole("heading", { name: /^Decide/ })).textContent).toBe("Decide11");
  expect(screen.getByRole("button", { name: "More on this task: 1" })).toBeTruthy();
  const pager = screen.getByRole("navigation", { name: "Pages" });
  expect(within(pager).getByText("1 of 2")).toBeTruthy();
  expect((within(pager).getByRole("button", { name: "Previous page" }) as HTMLButtonElement).disabled).toBe(true);
  await user.click(within(pager).getByRole("button", { name: "Next page" }));
  expect(within(pager).getByText("2 of 2")).toBeTruthy();
});
