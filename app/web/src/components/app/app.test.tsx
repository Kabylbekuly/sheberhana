import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { PlusIcon } from "lucide-react";
import { toast } from "sonner";

import {
  AreaBadge,
  COMPLEXITY_OPTIONS,
  CheckboxField,
  ComplexityBadge,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  InlineError,
  LoadingState,
  Page,
  PageChromeContext,
  PageHeader,
  PersonBadge,
  PriorityBadge,
  PromptDialog,
  SelectField,
  StatusBadge,
  SwitchField,
  TaskId,
  TaskRef,
  TextAreaField,
  TextField,
  errorText,
  notifyError,
  notifyInfo,
  notifyOk,
  useHotkey,
} from "@/components/app";
import { pickOption } from "../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("errorText: Error, строка, объект с message, пусто", () => {
  expect(errorText(new Error("упало"))).toBe("упало");
  expect(errorText("строка")).toBe("строка");
  expect(errorText({ message: "из объекта" })).toBe("из объекта");
  expect(errorText(null)).toBeNull();
  expect(errorText("")).toBeNull();});

/** Ссылки пути шапки: [подпись, адрес]. */
const pathLinks = () =>
  [...screen.getByRole("navigation", { name: "Путь" }).querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);

test("PageHeader: путь по адресу, заголовок — единственный h1, действия; Page с fill", () => {
  render(
    <MemoryRouter initialEntries={["/p/1/kb/3"]}>
      <PageChromeContext value={{ projectName: (pid) => (pid === 1 ? "sheberhana" : undefined) }}>
        <Page fill header={<PageHeader object="Решения" meta="12" actions={<button type="button">Создать</button>} />}>
          <p>содержимое</p>
        </Page>
      </PageChromeContext>
    </MemoryRouter>,
  );
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Решения"]);
  expect(pathLinks()).toEqual([
    ["sheberhana", "/p/1/overview"],
    ["База знаний", "/p/1/kb"],
  ]);
  expect(document.title).toBe("Решения — sheberhana — SHEBERHANA");
  expect(screen.getByRole("button", { name: "Создать" })).toBeTruthy();
  // на широком экране меню «⋯» нет: действия видны сразу
  expect(screen.queryByRole("button", { name: "Действия" })).toBeNull();
  expect(screen.getByText("содержимое").closest("[data-slot=page]")?.getAttribute("data-fill")).toBe("true");
});

test("PageHeader: вкладка браузера — заголовок страницы; меняется с заголовком и с адресом", async () => {
  const user = userEvent.setup();
  document.title = "старый";
  function Day() {
    const [loaded, setLoaded] = useState(false);
    // как страница дня: до загрузки одна шапка, после — другая на другом месте дерева
    return loaded ? (
      <div>
        <PageHeader title="26 ноября" />
        <Link to="/models">Модели</Link>
      </div>
    ) : (
      <section>
        <PageHeader />
        <button type="button" onClick={() => setLoaded(true)}>
          загрузить
        </button>
      </section>
    );
  }
  render(
    <MemoryRouter initialEntries={["/p/1/day"]}>
      <PageChromeContext value={{ projectName: () => "alpha" }}>
        <Routes>
          <Route path="/p/:pid/day" element={<Day />} />
          <Route path="/models" element={<PageHeader />} />
        </Routes>
      </PageChromeContext>
    </MemoryRouter>,
  );
  // заголовок по адресу и проект из адреса
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("День");
  expect(document.title).toBe("День — alpha — SHEBERHANA");
  await user.click(screen.getByRole("button", { name: "загрузить" }));
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("26 ноября");
  expect(document.title).toBe("26 ноября — alpha — SHEBERHANA");
  await user.click(screen.getByRole("link", { name: "Модели" }));
  // вне проекта — без имени проекта
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Модели");
  expect(document.title).toBe("Модели — SHEBERHANA");
});

test("PageHeader: без роутера и каркаса — заголовок и вкладка из title, пути нет", () => {
  render(<PageHeader title="Расход" />);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Расход");
  expect(document.title).toBe("Расход — SHEBERHANA");
  expect(screen.queryByRole("navigation", { name: "Путь" })).toBeNull();
  expect(document.querySelector("[data-slot=page-status]")).toBeNull();
});

test("PageHeader: общая правая часть — из каркаса, после действий страницы", () => {
  render(
    <MemoryRouter initialEntries={["/models"]}>
      <PageChromeContext value={{ projectName: () => undefined, status: <a href="/">Ждёт меня: 3</a> }}>
        <PageHeader actions={<button type="button">Добавить модель</button>} />
      </PageChromeContext>
    </MemoryRouter>,
  );
  const status = document.querySelector("[data-slot=page-status]")!;
  expect(status.textContent).toBe("Ждёт меня: 3");
  const actions = document.querySelector("[data-slot=page-actions]")!;
  expect(actions.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("PageHeader: на телефоне — стрелка «назад» на звено выше, действия в меню «⋯»", async () => {
  vi.stubGlobal("innerWidth", 400);
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/p/1/tasks/SPR-1-X"]}>
      <PageChromeContext value={{ projectName: () => "sheberhana" }}>
        <PageHeader
          object="Починить шапку"
          actions={
            <>
              <button type="button">Изменить</button>
              <button type="button">Файл задачи</button>
            </>
          }
        />
      </PageChromeContext>
    </MemoryRouter>,
  );
  // путь целиком виден только на широком экране; на телефоне — стрелка на последнее звено
  expect(screen.getByRole("navigation", { name: "Путь" }).className).toContain("max-md:hidden");
  const back = screen.getByRole("link", { name: "Назад: Доска" });
  expect(back.getAttribute("href")).toBe("/p/1");
  expect(back.className).toContain("md:hidden");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Починить шапку");

  const menu = screen.getByRole("button", { name: "Действия" });
  expect(menu.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "Изменить" })).toBeNull();
  await user.click(menu);
  expect(menu.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: "Изменить" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Файл задачи" })).toBeTruthy();
  await user.click(menu);
  expect(screen.queryByRole("button", { name: "Изменить" })).toBeNull();
});

test("PageHeader: страница без пути — на телефоне стрелки «назад» нет, без действий нет и меню", () => {
  vi.stubGlobal("innerWidth", 400);
  render(
    <MemoryRouter initialEntries={["/models"]}>
      <PageHeader />
    </MemoryRouter>,
  );
  expect(screen.queryByRole("link", { name: /^Назад/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Действия" })).toBeNull();
});

test("поле: обязательная звёздочка с текстом для программ чтения", () => {
  render(<TextField label="Название" required />);
  expect(screen.getByText("обязательное поле").className).toContain("sr-only");
});

test("состояния: загрузка, пусто, ошибка с повтором, компактная ошибка", async () => {
  const user = userEvent.setup();
  const onRetry = vi.fn();
  const { rerender } = render(<LoadingState />);
  expect(screen.getByRole("status").textContent).toContain("загрузка…");

  rerender(<EmptyState title="Задач нет" description="Создайте первую" action={<button type="button">Создать</button>} />);
  expect(screen.getByText("Задач нет")).toBeTruthy();
  expect(screen.getByText("Создайте первую")).toBeTruthy();

  rerender(<ErrorState error={new Error("сервер недоступен")} onRetry={onRetry} />);
  expect(screen.getByRole("alert").textContent).toContain("сервер недоступен");
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(onRetry).toHaveBeenCalledTimes(1);

  rerender(<ErrorState error="нет" />);
  expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();

  rerender(<InlineError error={null} />);
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<InlineError error={{ message: "конфликт" }} title="Не сохранено" />);
  expect(screen.getByRole("alert").textContent).toContain("конфликт");
});

test("поля: подпись, подсказка, ошибка, aria-describedby, aria-invalid, required", async () => {
  const user = userEvent.setup();
  function Form() {
    const [kind, setKind] = useState("a");
    const [on, setOn] = useState(false);
    const [sw, setSw] = useState(false);
    return (
      <>
        <TextField label="Название" hint="коротко" error="Слишком длинно" required defaultValue="x" />
        <TextAreaField label="Описание" mono hint="markdown" />
        <SelectField
          label="Тип"
          value={kind}
          onValueChange={(v) => setKind(v)}
          options={[
            { value: "a", label: "Первый" },
            { value: "b", label: "Второй" },
          ]}
        />
        <CheckboxField label="Закрепить" checked={on} onCheckedChange={setOn} hint="наверху" />
        <SwitchField label="Тёмная тема" checked={sw} onCheckedChange={setSw} />
        <output data-testid="state">{`${kind} ${on} ${sw}`}</output>
      </>
    );
  }
  render(<Form />);

  const name = screen.getByLabelText(/Название/);
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(name.hasAttribute("required")).toBe(true);
  const described = (name.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
  expect(described).toEqual(["коротко", "Слишком длинно"]);
  expect(screen.getByText("*").getAttribute("aria-hidden")).toBe("true");

  const area = screen.getByLabelText("Описание");
  expect(area.tagName).toBe("TEXTAREA");
  expect(area.className).toContain("font-mono");
  expect(area.getAttribute("aria-invalid")).toBeNull();
  expect(document.getElementById(area.getAttribute("aria-describedby") ?? "")?.textContent).toBe("markdown");

  await pickOption(user, screen.getByLabelText("Тип"), "b");
  await user.click(screen.getByRole("checkbox", { name: "Закрепить" }));
  await user.click(screen.getByRole("switch", { name: "Тёмная тема" }));
  expect(screen.getByTestId("state").textContent).toBe("b true true");
  await user.click(screen.getByText("Закрепить"));
  expect(screen.getByTestId("state").textContent).toBe("b false true");
});

test("ConfirmDialog: alertdialog с именем, не закрывается сам и при ошибке, busy блокирует", async () => {
  const user = userEvent.setup();
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  const props = { open: true, title: "Удалить задачу?", text: "Это нельзя отменить.", confirmLabel: "Удалить", danger: true, onConfirm, onClose };
  const { rerender } = render(<ConfirmDialog {...props} />);

  const dialog = screen.getByRole("alertdialog", { name: "Удалить задачу?" });
  expect(dialog.textContent).toContain("Это нельзя отменить.");
  await user.click(screen.getByRole("button", { name: "Удалить" }));
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();

  rerender(<ConfirmDialog {...props} error={new Error("задача занята")} />);
  expect(screen.getByRole("alertdialog")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("задача занята");

  rerender(<ConfirmDialog {...props} busy />);
  const busyBtn = screen.getByRole("button", { name: /Удалить/ });
  expect(busyBtn.hasAttribute("disabled")).toBe(true);
  expect(busyBtn.getAttribute("aria-busy")).toBe("true");
  expect(screen.getByRole("button", { name: "Отмена" }).hasAttribute("disabled")).toBe(true);
  await user.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  expect(onConfirm).toHaveBeenCalledTimes(1);

  rerender(<ConfirmDialog {...props} />);
  await user.click(screen.getByRole("button", { name: "Отмена" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("ConfirmDialog: фокус возвращается на кнопку после закрытия", async () => {
  const user = userEvent.setup();
  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Открыть
        </button>
        <ConfirmDialog open={open} title="Точно?" text="…" confirmLabel="Да" onConfirm={() => setOpen(false)} onClose={() => setOpen(false)} />
      </>
    );
  }
  render(<Host />);
  await user.click(screen.getByRole("button", { name: "Открыть" }));
  await user.click(screen.getByRole("button", { name: "Да" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Открыть" })));
});

test("PromptDialog: dialog с именем, required → «Заполните поле», Cmd/Ctrl+Enter, очистка при открытии", async () => {
  const user = userEvent.setup();
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  const props = { title: "Вернуть задачу", label: "Причина", required: true, multiline: true, confirmLabel: "Вернуть", onConfirm, onClose };
  const { rerender } = render(<PromptDialog open {...props} />);

  expect(screen.getByRole("dialog", { name: "Вернуть задачу" })).toBeTruthy();
  const field = screen.getByLabelText(/Причина/);
  await waitFor(() => expect(document.activeElement).toBe(field));
  await user.click(screen.getByRole("button", { name: "Вернуть" }));
  expect(onConfirm).not.toHaveBeenCalled();
  expect(screen.getByText("Заполните поле")).toBeTruthy();
  expect(field.getAttribute("aria-invalid")).toBe("true");

  await user.type(field, "  нет тестов  ");
  expect(screen.queryByText("Заполните поле")).toBeNull();
  await user.keyboard("{Meta>}{Enter}{/Meta}");
  expect(onConfirm).toHaveBeenLastCalledWith("нет тестов");
  await user.keyboard("{Control>}{Enter}{/Control}");
  expect(onConfirm).toHaveBeenCalledTimes(2);

  rerender(<PromptDialog open {...props} error="сервер ответил 409" />);
  expect(screen.getByRole("alert").textContent).toContain("сервер ответил 409");

  rerender(<PromptDialog open {...props} busy />);
  expect(screen.getByRole("button", { name: /Вернуть/ }).hasAttribute("disabled")).toBe(true);
  await user.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();

  rerender(<PromptDialog open={false} {...props} />);
  rerender(<PromptDialog open {...props} />);
  expect((screen.getByLabelText(/Причина/) as HTMLTextAreaElement).value).toBe("");

  await user.click(screen.getByRole("button", { name: "Отмена" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("PromptDialog: однострочный — Enter отправляет", async () => {
  const user = userEvent.setup();
  const onConfirm = vi.fn();
  render(<PromptDialog open title="Имя" label="Название" confirmLabel="Сохранить" onConfirm={onConfirm} onClose={() => {}} />);
  const input = screen.getByLabelText("Название");
  expect(input.tagName).toBe("INPUT");
  await user.type(input, "kit{Enter}");
  expect(onConfirm).toHaveBeenCalledWith("kit");
});

test("TaskRef: название ссылкой и с полным текстом в title, ID и область под ним", () => {
  const long = "Очень длинное название задачи, которое не влезет в одну строку таблицы расхода";
  render(
    <MemoryRouter>
      <TaskRef id="SPR-7-WEB-X" title={long} area="WEB" to="/p/1/tasks/SPR-7-WEB-X" />
      <TaskRef id="SPR-7-API-Y" />
    </MemoryRouter>,
  );
  const link = screen.getByRole("link", { name: long });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/SPR-7-WEB-X");
  const head = link.querySelector("[data-slot='task-ref-title']")!;
  expect(head.className).toContain("truncate");
  expect(head.getAttribute("title")).toBe(long);
  const id = screen.getByText("SPR-7-WEB-X");
  expect(id.className).toContain("font-mono");
  expect(id.className).toContain("text-muted-foreground");
  expect(link.contains(id)).toBe(false);
  expect(screen.getByText("WEB").getAttribute("data-area")).toBe("WEB");

  // Без названия главной строкой идёт ID, и у него тоже подсказка.
  const bare = screen.getByText("SPR-7-API-Y");
  expect(bare.getAttribute("title")).toBe("SPR-7-API-Y");
  expect(screen.queryByRole("link", { name: "SPR-7-API-Y" })).toBeNull();
});

test("плашки задачи: ID, статус, приоритет p0, область, исполнитель", () => {
  render(
    <>
      <TaskId id="SPR-7-WEB-X" />
      <StatusBadge status="work" />
      <PriorityBadge priority="P0" />
      <PriorityBadge priority="P2" />
      <AreaBadge area="WEB" />
      <PersonBadge name="dev-3" live />
      <PersonBadge name="dev-4" />
    </>,
  );
  expect(screen.getByText("SPR-7-WEB-X").className).toContain("font-mono");
  expect(screen.getByText("В работе")).toBeTruthy();
  const p0 = screen.getByText("P0");
  expect(p0.className).toContain("p0");
  expect(p0.getAttribute("data-slot")).toBe("badge");
  expect(screen.getByText("P2").className).toContain("p2");
  expect(screen.getByText("P2").className).not.toContain("p0");
  expect(screen.getByText("WEB").style.getPropertyValue("--h")).toBe("205");
  expect(screen.getByText("dev-3").getAttribute("data-live")).toBe("true");
  expect(screen.getByText("dev-4").hasAttribute("data-live")).toBe(false);
});

test("ComplexityBadge: подпись, уровень, оттенок, «авто»; COMPLEXITY_OPTIONS", () => {
  render(
    <>
      <ComplexityBadge level="easy" />
      <ComplexityBadge level="normal" auto />
      <ComplexityBadge level="hard" />
    </>,
  );
  const easy = screen.getByText("лёгкая");
  expect(easy.getAttribute("data-complexity")).toBe("easy");
  expect(easy.getAttribute("data-slot")).toBe("badge");
  expect(easy.className).toContain("text-success");
  expect(easy.hasAttribute("title")).toBe(false);
  expect(screen.getByText("сложная").className).toContain("font-semibold");
  const auto = screen.getByTitle("предложено автоматически");
  expect(auto.getAttribute("data-complexity")).toBe("normal");
  expect(auto.textContent).toBe("автообычная");
  expect(COMPLEXITY_OPTIONS.map((o) => o.value)).toEqual(["easy", "normal", "hard"]);
});

test("IconButton: aria-label и tooltip", async () => {
  const user = userEvent.setup();
  const onClick = vi.fn();
  render(<IconButton label="Новая задача" icon={<PlusIcon />} onClick={onClick} />);
  const btn = screen.getByRole("button", { name: "Новая задача" });
  expect(btn.getAttribute("aria-label")).toBe("Новая задача");
  expect(btn.textContent).toBe("");
  await user.hover(btn);
  expect((await screen.findByRole("tooltip")).textContent).toContain("Новая задача");
  await user.click(btn);
  expect(onClick).toHaveBeenCalledTimes(1);
});

test("notify*: обёртки над toast", () => {
  const ok = vi.spyOn(toast, "success").mockReturnValue(1);
  const err = vi.spyOn(toast, "error").mockReturnValue(2);
  const info = vi.spyOn(toast, "info").mockReturnValue(3);
  notifyOk("Сохранено", "SPR-1");
  expect(ok).toHaveBeenCalledWith("Сохранено", { description: "SPR-1" });
  notifyError(new Error("упало"));
  expect(err).toHaveBeenLastCalledWith("упало");
  notifyError({ message: "409" }, "Не сохранено");
  expect(err).toHaveBeenLastCalledWith("Не сохранено", { description: "409" });
  notifyInfo("Задача взята");
  expect(info).toHaveBeenCalledWith("Задача взята");
});

test("useHotkey: срабатывает на странице, не в поле ввода и не при открытом окне; mod+k — везде", async () => {
  const user = userEvent.setup();
  const onC = vi.fn();
  const onK = vi.fn();
  function Host({ dialog, enabled = true }: { dialog?: boolean; enabled?: boolean }) {
    useHotkey("c", onC, { enabled });
    useHotkey("mod+k", onK);
    return (
      <>
        <input aria-label="Поиск" />
        <button type="button">Кнопка</button>
        {dialog ? <div role="dialog" aria-label="Окно" /> : null}
      </>
    );
  }
  const { rerender } = render(<Host />);

  await user.click(screen.getByRole("button", { name: "Кнопка" }));
  await user.keyboard("c");
  expect(onC).toHaveBeenCalledTimes(1);

  await user.click(screen.getByLabelText("Поиск"));
  await user.keyboard("c");
  expect(onC).toHaveBeenCalledTimes(1);
  expect((screen.getByLabelText("Поиск") as HTMLInputElement).value).toBe("c");
  await user.keyboard("{Control>}k{/Control}{Meta>}k{/Meta}");
  expect(onK).toHaveBeenCalledTimes(1);

  rerender(<Host dialog />);
  await user.click(screen.getByRole("button", { name: "Кнопка" }));
  await user.keyboard("c");
  expect(onC).toHaveBeenCalledTimes(1);
  await user.keyboard("{Control>}k{/Control}{Meta>}k{/Meta}");
  expect(onK).toHaveBeenCalledTimes(2);

  rerender(<Host enabled={false} />);
  await user.keyboard("c");
  expect(onC).toHaveBeenCalledTimes(1);
});
