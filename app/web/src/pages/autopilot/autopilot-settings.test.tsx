import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { AutopilotSettings as AutopilotSettingsData, UpdateAutopilotSettings } from "@sheberhana/shared";
import { qk } from "../../api.ts";
import { json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { AutopilotSettings } from "./AutopilotSettings.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const path = "/api/projects/1/autopilot";

const base: AutopilotSettingsData = {
  enabled: false,
  plan_max: 8,
  hourly_max: 20,
  disabled_reason: "",
};

function mount() {
  const client = newClient();
  render(
    <QueryClientProvider client={client}>
      <AutopilotSettings pid={1} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), client };
}

test("решение вопросов включено по умолчанию при выключенном автопилоте", async () => {
  mockApi({ [`GET ${path}`]: base });
  mount();
  const judge = await screen.findByRole("switch", { name: "Решать вопросы" });
  expect(judge.getAttribute("aria-checked")).toBe("true");
  expect((judge as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("false");
});

test("решение вопросов отправляет отдельный PUT в обе стороны независимо от автопилота", async () => {
  let state = { ...base, judge_questions: false };
  const { calls } = mockApi({
    [`GET ${path}`]: () => json(state),
    [`PUT ${path}`]: async (req: Request) => {
      state = { ...state, ...await req.json() };
      return json(state);
    },
  });
  const { user } = mount();
  const judge = await screen.findByRole("switch", { name: "Решать вопросы" });
  expect(judge.getAttribute("aria-checked")).toBe("false");
  await user.click(judge);
  await waitFor(() => expect((judge as HTMLButtonElement).disabled).toBe(false));
  expect(judge.getAttribute("aria-checked")).toBe("true");
  await user.click(judge);
  await waitFor(() => expect((judge as HTMLButtonElement).disabled).toBe(false));
  expect(judge.getAttribute("aria-checked")).toBe("false");
  expect(sent(calls, "PUT", path).map((call) => call.body)).toEqual([
    { judge_questions: true }, { judge_questions: false },
  ]);
  expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("false");
});

test("ошибка решения вопросов возвращает переключатель назад; синхронный сбой тоже показан", async () => {
  let resolve!: (response: Response) => void;
  mockApi({
    [`GET ${path}`]: base,
    [`PUT ${path}`]: () => new Promise<Response>((r) => { resolve = r; }),
  });
  const { user } = mount();
  const judge = await screen.findByRole("switch", { name: "Решать вопросы" });
  await user.click(judge);
  expect(judge.getAttribute("aria-checked")).toBe("false");
  expect((judge as HTMLButtonElement).disabled).toBe(true);
  resolve(json({ error: "internal", message: "Вопросы не сохранены" }, 500));
  expect(await screen.findByText("Вопросы не сохранены")).toBeTruthy();
  expect(judge.getAttribute("aria-checked")).toBe("true");
  vi.stubGlobal("fetch", () => { throw new Error("Сбой сети вопросов"); });
  await user.click(judge);
  expect(await screen.findByText("Сбой сети вопросов")).toBeTruthy();
  expect(judge.getAttribute("aria-checked")).toBe("true");
});

test("загрузка показывает статус, затем форму, границы полномочий и текущие значения", async () => {
  let resolve!: (r: Response) => void;
  mockApi({ [`GET ${path}`]: () => new Promise<Response>((r) => { resolve = r; }) });
  mount();
  expect(screen.getByRole("status").textContent).toContain("Загрузка настроек автопилота");

  resolve(json({ ...base, enabled: true, plan_max: 6, hourly_max: 15 }));
  const toggle = await screen.findByRole("switch", { name: "Автопилот" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect((screen.getByLabelText("Утверждать планы до N задач") as HTMLInputElement).value).toBe("6");
  expect((screen.getByLabelText("Не больше K действий в час") as HTMLInputElement).value).toBe("15");
  expect(screen.getByText("Решает сам")).toBeTruthy();
  expect(screen.getByText("Всегда остаётся владельцу")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("ошибка загрузки показывает кнопку «Повторить» и восстанавливается", async () => {
  let failed = true;
  mockApi({
    [`GET ${path}`]: () => (failed ? json({ error: "internal", message: "Сбой настроек" }, 500) : json(base)),
  });
  const { user } = mount();
  expect(await screen.findByText("Сбой настроек")).toBeTruthy();
  failed = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByRole("switch", { name: "Автопилот" })).toBeTruthy();
});

test("переключатель шлёт PUT { enabled }, обновляет состояние, снимает причину предохранителя и сбрасывает кэш", async () => {
  let state: AutopilotSettingsData = {
    ...base,
    enabled: false,
    disabled_reason: "за час сделано 20 действий автопилота (предел 20)",
  };
  const { calls } = mockApi({
    [`GET ${path}`]: () => json(state),
    [`PUT ${path}`]: async (req: Request) => {
      const patch = (await req.json()) as UpdateAutopilotSettings;
      state = {
        ...state,
        ...patch,
        disabled_reason: patch.enabled === true ? "" : state.disabled_reason,
      };
      return json(state);
    },
  });
  const { user, client } = mount();
  const invalidate = vi.spyOn(client, "invalidateQueries");

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("за час сделано 20 действий автопилота");

  const toggle = screen.getByRole("switch", { name: "Автопилот" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");

  await user.click(toggle);
  await waitFor(() => expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("true"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Включён")).toBeTruthy();

  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.autopilot(1) });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.dashboard() });

  await user.click(screen.getByRole("switch", { name: "Автопилот" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("false"));
  expect(screen.getByText("Выключен")).toBeTruthy();

  expect(sent(calls, "PUT", path).map((c) => c.body)).toEqual([{ enabled: true }, { enabled: false }]);
});

test("ошибка переключения и синхронный throw не ломают экран и оставляют прежнее состояние", async () => {
  mockApi({
    [`GET ${path}`]: { ...base, enabled: true },
    [`PUT ${path}`]: () => json({ error: "internal", message: "Не удалось сохранить" }, 500),
  });
  const { user } = mount();
  const toggle = await screen.findByRole("switch", { name: "Автопилот" });
  await user.click(toggle);
  expect(await screen.findByText("Не удалось сохранить")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("true");

  // синхронное исключение из fetch тоже должно попасть в ошибку мутации
  vi.stubGlobal("fetch", () => {
    throw new Error("Синхронный сбой сети");
  });
  await user.click(screen.getByRole("switch", { name: "Автопилот" }));
  expect(await screen.findByText("Синхронный сбой сети")).toBeTruthy();
});

test("сохранение пределов N и K шлёт PUT { plan_max, hourly_max } и сбрасывает кэш", async () => {
  let state: AutopilotSettingsData = { ...base };
  const { calls } = mockApi({
    [`GET ${path}`]: () => json(state),
    [`PUT ${path}`]: async (req: Request) => {
      const patch = (await req.json()) as UpdateAutopilotSettings;
      state = { ...state, ...patch };
      return json(state);
    },
  });
  const { user, client } = mount();
  const invalidate = vi.spyOn(client, "invalidateQueries");

  const nInput = await screen.findByLabelText("Утверждать планы до N задач");
  const kInput = screen.getByLabelText("Не больше K действий в час");
  await user.clear(nInput);
  await user.type(nInput, "12");
  await user.clear(kInput);
  await user.type(kInput, "35");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));

  await waitFor(() => expect(sent(calls, "PUT", path)).toHaveLength(1));
  expect(sent(calls, "PUT", path)[0]!.body).toEqual({ plan_max: 12, hourly_max: 35 });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.autopilot(1) });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.dashboard() });
  expect(screen.getByText(/планов до 12 задач/)).toBeTruthy();
});

test("неверное N или K не отправляется на сервис и показывает ошибку поля", async () => {
  const { calls } = mockApi({ [`GET ${path}`]: base });
  const { user } = mount();

  const nInput = await screen.findByLabelText("Утверждать планы до N задач");
  const kInput = screen.getByLabelText("Не больше K действий в час");
  const save = screen.getByRole("button", { name: "Сохранить" });

  for (const badN of ["0", "51", "1.5", "-3", "abc", ""]) {
    await user.clear(nInput);
    if (badN) await user.type(nInput, badN);
    await user.click(save);
    expect(screen.getByText("Введите целое число от 1 до 50")).toBeTruthy();
    expect(nInput.getAttribute("aria-invalid")).toBe("true");
    expect(sent(calls, "PUT", path)).toHaveLength(0);
  }

  await user.clear(nInput);
  await user.type(nInput, "8");
  await user.clear(kInput);
  await user.type(kInput, "101");
  await user.click(save);
  expect(screen.getByText("Введите целое число от 1 до 100")).toBeTruthy();
  expect(kInput.getAttribute("aria-invalid")).toBe("true");
  expect(sent(calls, "PUT", path)).toHaveLength(0);
});

test("ошибка сохранения пределов показывает сообщение и сохраняет введённые значения", async () => {
  mockApi({
    [`GET ${path}`]: base,
    [`PUT ${path}`]: () => json({ error: "bad_request", message: "Сервис отклонил пределы" }, 400),
  });
  const { user } = mount();

  const nInput = (await screen.findByLabelText("Утверждать планы до N задач")) as HTMLInputElement;
  await user.clear(nInput);
  await user.type(nInput, "10");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));

  expect(await screen.findByText("Сервис отклонил пределы")).toBeTruthy();
  expect(nInput.value).toBe("10");
});
