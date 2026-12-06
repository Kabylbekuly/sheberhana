import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { Automation, CreateAutomation } from "@sheberhana/shared";
import { json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { task } from "../../test/fixtures.ts";
import { Automations } from "./Automations.tsx";
import { describeRule, nextCron } from "./describe.ts";
import { pickOption } from "../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const path = "/api/projects/1/automations";
const a = "SPR-1-WEB-A";
const b = "SPR-1-WEB-B";
const base: Automation = {
  id: 1,
  project_id: 1,
  when: { kind: "task.status", status: "review", area: "WEB" },
  then: { kind: "start_role", role: "reviewer" },
  enabled: true,
  last_run: "2026-11-30 03:00:00",
  runs: 4,
  last_result: "запущено",
  disabled_reason: "",
  created: "2026-11-30 01:00:00",
  updated: "2026-11-30 03:00:00",
};

function mount() {
  render(
    <QueryClientProvider client={newClient()}>
      <Automations pid={1} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("загрузка списка показывает статус загрузки, затем пустое состояние", async () => {
  let resolve!: (r: Response) => void;
  mockApi({ [`GET ${path}`]: () => new Promise<Response>((r) => { resolve = r; }) });
  mount();
  expect(screen.getByRole("status").textContent).toContain("Загрузка автоматизаций");
  resolve(json([]));
  expect(await screen.findByText("Автоматизаций пока нет")).toBeTruthy();
});

test("список, предупреждение о петле, переключение и подтверждение удаления", async () => {
  let rules = [{ ...base, enabled: false, disabled_reason: "петля: 20 срабатываний" }];
  const { calls } = mockApi({
    [`GET ${path}`]: () => json(rules),
    [`PATCH ${path}/1`]: async (req: Request) => {
      const body = await req.json();
      rules = [{ ...rules[0]!, enabled: body.enabled, disabled_reason: "" }];
      return json(rules[0]);
    },
    [`DELETE ${path}/1`]: () => {
      rules = [];
      return new Response(null, { status: 204 });
    },
  });
  const user = mount();
  expect(await screen.findByText(/Когда задача области WEB переходит/)).toBeTruthy();
  expect(screen.getByText(/Срабатываний: 4/).textContent).toContain("2026-11-30 03:00:00");
  expect(screen.getByRole("alert").textContent).toContain("петля");
  await user.click(screen.getByRole("switch"));
  await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true"));
  expect(screen.queryByText(/Выключено сервисом/)).toBeNull();
  await user.click(screen.getByRole("switch"));
  await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"));
  expect(sent(calls, "PATCH", `${path}/1`).map((c) => c.body)).toEqual([{ enabled: true }, { enabled: false }]);
  await user.click(screen.getByRole("button", { name: "Удалить" }));
  expect(sent(calls, "DELETE", `${path}/1`)).toHaveLength(0);
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Отмена" }));
  expect(sent(calls, "DELETE", `${path}/1`)).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Удалить" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Удалить правило" }));
  expect(await screen.findByText("Автоматизаций пока нет")).toBeTruthy();
});

test.each(["task.status", "task.merged", "task.returned", "cron"] as const)("создание %s: поля и тело запроса", async (kind) => {
  let rules: Automation[] = [];
  const { calls } = mockApi({
    [`GET ${path}`]: () => json(rules),
    "GET /api/projects/1/tasks": [
      task({ id: a, title: "Исходная", status: "done" }),
      task({ id: b, title: "Следующая", status: "draft" }),
    ],
    [`POST ${path}`]: async (req: Request) => {
      const body = (await req.json()) as CreateAutomation;
      rules = [{ ...base, ...body }];
      return json(rules[0], 201);
    },
  });
  const user = mount();
  await user.click(screen.getByRole("button", { name: "Добавить правило" }));
  await pickOption(user, screen.getByLabelText("Когда"), kind);
  let expected: unknown;
  if (kind === "task.status") {
    await user.type(screen.getByLabelText("Область"), "WEB");
    expected = { when: { kind, status: "review", area: "WEB" }, then: { kind: "start_role", role: "reviewer" } };
  } else if (kind === "task.merged") {
    await pickOption(user, await screen.findByLabelText(/Задача A/), a);
    expect(within(screen.getByLabelText(/Черновик B/)).queryByRole("option", { name: /Исходная/ })).toBeNull();
    await pickOption(user, screen.getByLabelText(/Черновик B/), b);
    expected = { when: { kind, task_id: a }, then: { kind: "ready_task", task_id: b } };
  } else if (kind === "task.returned") {
    await user.clear(screen.getByLabelText(/Число возвратов/));
    await user.type(screen.getByLabelText(/Число возвратов/), "3");
    await user.type(screen.getByLabelText("Указание техлиду"), "Уточнить контекст");
    expected = { when: { kind, times: 3 }, then: { kind: "lead_split", note: "Уточнить контекст" } };
  } else {
    expect(screen.getByText(/Следующий запуск:/)).toBeTruthy();
    await user.type(screen.getByLabelText(/Название задачи/), "Обновить зависимости");
    expected = {
      when: { kind, expr: "0 3 * * *" },
      then: {
        kind: "create_task",
        title: "Обновить зависимости",
        body: "",
        scope: [],
        area: "ALL",
        name: "CRON",
        priority: "P2",
        draft: true,
      },
    };
  }
  await user.click(screen.getByRole("button", { name: "Создать правило" }));
  await waitFor(() => expect(screen.queryByRole("form", { name: "Новое правило" })).toBeNull());
  expect(sent(calls, "POST", path).map((c) => c.body)).toEqual([expected]);
  expect(screen.getByRole("switch")).toBeTruthy();
});

test("ошибка списка и повторная загрузка", async () => {
  let failed = true;
  mockApi({ [`GET ${path}`]: () => (failed ? json({ error: "internal", message: "Сбой списка" }, 500) : json([])) });
  const user = mount();
  expect(await screen.findByText("Сбой списка")).toBeTruthy();
  failed = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText("Автоматизаций пока нет")).toBeTruthy();
});

test("ошибки переключения и удаления не скрывают правило", async () => {
  mockApi({
    [`GET ${path}`]: [base],
    [`PATCH ${path}/1`]: () => json({ error: "internal", message: "Сбой переключения" }, 500),
    [`DELETE ${path}/1`]: () => json({ error: "internal", message: "Сбой удаления" }, 500),
  });
  const user = mount();
  await user.click(await screen.findByRole("switch"));
  expect(await screen.findByText("Сбой переключения")).toBeTruthy();
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Удалить" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Удалить правило" }));
  expect(await within(screen.getByRole("alertdialog")).findByText("Сбой удаления")).toBeTruthy();
});

test("ошибка создания сохраняет введённые поля; неверный cron и область не отправляются", async () => {
  const { calls } = mockApi({
    [`GET ${path}`]: [],
    [`POST ${path}`]: () => json({ error: "internal", message: "Сбой создания" }, 500),
  });
  const user = mount();
  await user.click(screen.getByRole("button", { name: "Добавить правило" }));
  await user.click(screen.getByRole("button", { name: "Создать правило" }));
  expect(await screen.findByText("Сбой создания")).toBeTruthy();

  await user.type(screen.getByLabelText("Область"), "123");
  await user.click(screen.getByRole("button", { name: "Создать правило" }));
  expect(screen.getByText(/только латинские заглавные буквы/)).toBeTruthy();
  expect(sent(calls, "POST", path)).toHaveLength(1);

  await pickOption(user, screen.getByLabelText("Когда"), "cron");
  await user.type(screen.getByLabelText(/Название задачи/), "Шаблон");
  await user.clear(screen.getByLabelText(/Cron/));
  await user.type(screen.getByLabelText(/Cron/), "99 * * * *");
  await user.click(screen.getByRole("button", { name: "Создать правило" }));
  expect(sent(calls, "POST", path)).toHaveLength(1);
  expect((screen.getByLabelText(/Название задачи/) as HTMLInputElement).value).toBe("Шаблон");
});

test("task.merged: ошибка загрузки задач с повтором и валидация выбора A/B", async () => {
  let failed = true;
  const { calls } = mockApi({
    [`GET ${path}`]: [],
    "GET /api/projects/1/tasks": () =>
      failed
        ? json({ error: "internal", message: "Сбой задач" }, 500)
        : json([task({ id: a, title: "Готовая", status: "done" })]),
  });
  const user = mount();
  await user.click(screen.getByRole("button", { name: "Добавить правило" }));
  await pickOption(user, screen.getByLabelText("Когда"), "task.merged");
  expect(await screen.findByText("Сбой задач")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Создать правило" }) as HTMLButtonElement).disabled).toBe(true);

  failed = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText(/Нет доступных черновиков/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Создать правило" }));
  expect(screen.getByText(/Выберите задачу A и другой черновик B/)).toBeTruthy();
  expect(sent(calls, "POST", path)).toHaveLength(0);
});

test("описание правил одной строкой для всех четырёх видов", () => {
  expect(describeRule({ when: { kind: "task.status", status: "review", area: "WEB" }, then: { kind: "start_role", role: "reviewer" } })).toBe(
    "Когда задача области WEB переходит в «На проверке» → запустить роль проверяющего",
  );
  expect(describeRule({ when: { kind: "task.status", status: "new" }, then: { kind: "start_role", role: "worker" } })).toBe(
    "Когда задача переходит в «Новые» → запустить роль исполнителя",
  );
  expect(describeRule({ when: { kind: "task.merged", task_id: a }, then: { kind: "ready_task", task_id: b } })).toBe(
    `Когда задача ${a} влита → перевести черновик ${b} в «Новые»`,
  );
  expect(describeRule({ when: { kind: "task.returned", times: 2 }, then: { kind: "lead_split" } })).toBe(
    "Когда задача возвращена 2-й раз → попросить техлида разрезать задачу или дополнить контекст",
  );
  expect(
    describeRule({
      when: { kind: "cron", expr: "0 3 * * *" },
      then: { kind: "create_task", title: "Обновить зависимости", area: "ALL", name: "CRON", priority: "P2", draft: false },
    }),
  ).toBe("Каждый день в 03:00 → задача «Обновить зависимости»");
  expect(
    describeRule({
      when: { kind: "cron", expr: "15 9 * * 1" },
      then: { kind: "create_task", title: "Еженедельный разбор", area: "ALL", name: "CRON", priority: "P2", draft: true },
    }),
  ).toBe("По расписанию 15 9 * * 1 → черновик «Еженедельный разбор»");
});

test("расчёт cron: ежедневный, шаг, день недели, високосный день и невозможная дата", () => {
  const now = new Date(2026, 10, 30, 3, 0, 0); // пн, 30 ноября 2026
  expect(nextCron("0 3 * * *", now)).toEqual(new Date(2026, 11, 1, 3));
  expect(nextCron("*/15 * * * *", now)).toEqual(new Date(2026, 10, 30, 3, 15));
  expect(nextCron("0 9 * * 1", now)).toEqual(new Date(2026, 10, 30, 9, 0));
  expect(nextCron("0 9 * * 2", now)).toEqual(new Date(2026, 11, 1, 9, 0));
  expect(nextCron("0 0 29 2 *", now)).toEqual(new Date(2028, 1, 29));
  expect(nextCron("0 0 31 2 *", now)).toBeNull();
  expect(nextCron("* * 31 2 *", now)).toBeNull();
  expect(nextCron("bad", now)).toBeNull();
});
