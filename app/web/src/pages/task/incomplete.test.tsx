import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TaskDetail } from "@sheberhana/shared";
import { mockApi, renderAt } from "../../test/helpers.tsx";
import { engineInfo, project, task } from "../../test/fixtures.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const ID = "SPR-1-WEB-EMPTY";

function detail(over: Partial<TaskDetail> = {}): TaskDetail {
  return { ...task({ id: ID, status: "new", title: "Пустая" }), body: "", events: [], ...over };
}

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/runners": [],
    "GET /api/engines": [engineInfo()],
    ...over,
  });
}

const card = (id: string) => document.querySelector<HTMLElement>(`[data-task="${id}"]`)!;

test("доска: на незаполненной карточке метка «Не заполнена» с причиной в подсказке", async () => {
  api({
    "GET /api/projects/1/tasks": [
      task({ id: "SPR-1-WEB-E", title: "Без scope", status: "new", scope: [], incomplete: "пустой scope; пустой «Что сделать»" }),
      task({ id: "SPR-1-WEB-T", title: "Без цели", status: "new", scope: ["app/web"], incomplete: "в «Цель» только комментарий шаблона" }),
      task({ id: "SPR-1-WEB-OK", title: "Заполнена", status: "new", scope: ["app/web"], incomplete: null }),
      task({ id: "SPR-1-WEB-W", title: "В работе", status: "work", owner: "dev-1", incomplete: "пустой scope" }),
    ],
  });
  renderAt("/p/1");
  await screen.findByText("Без scope");
  const blocking = within(card("SPR-1-WEB-E")).getByText("Не заполнена");
  expect(blocking.dataset.incomplete).toBe("blocking");
  expect(blocking.title).toBe("Исполнитель не возьмёт: пустой scope; пустой «Что сделать»");
  const warn = within(card("SPR-1-WEB-T")).getByText("Не заполнена");
  expect(warn.dataset.incomplete).toBe("warn");
  expect(warn.title).toMatch(/^Карточка не заполнена: в «Цель» только комментарий шаблона — исполнитель возьмёт/);
  expect(within(card("SPR-1-WEB-OK")).queryByText("Не заполнена")).toBeNull();
  expect(within(card("SPR-1-WEB-W")).queryByText("Не заполнена")).toBeNull();
});

test("страница задачи: плашка «Исполнитель не возьмёт» и кнопка «Заполнить» ведёт в правку", async () => {
  api({
    "GET /api/projects/1/tasks": [],
    [`GET /api/projects/1/tasks/${ID}`]: detail({ scope: [], incomplete: "пустой scope" }),
  });
  renderAt(`/p/1/tasks/${ID}`);
  const note = await screen.findByText("Исполнитель не возьмёт:");
  const box = note.closest<HTMLElement>('[data-part="incomplete"]')!;
  expect(within(box).getByText("пустой scope")).toBeTruthy();
  const fill = within(box).getByRole("link", { name: "Заполнить" });
  expect(fill.getAttribute("href")).toBe(`/p/1/tasks/${ID}/edit`);
});

test("страница задачи: незаполненное тело при указанном scope — мягкое предупреждение", async () => {
  api({
    "GET /api/projects/1/tasks": [],
    [`GET /api/projects/1/tasks/${ID}`]: detail({ scope: ["app/web"], incomplete: "пустой «Что сделать»" }),
  });
  renderAt(`/p/1/tasks/${ID}`);
  expect(await screen.findByText("Карточка не заполнена:")).toBeTruthy();
  expect(screen.queryByText("Исполнитель не возьмёт:")).toBeNull();
  expect(screen.getByText(/исполнитель возьмёт, но может понять задачу не так/)).toBeTruthy();
});

test("страница задачи: заполненная карточка и задача в работе — без плашки", async () => {
  api({
    "GET /api/projects/1/tasks": [],
    [`GET /api/projects/1/tasks/${ID}`]: detail({ status: "work", owner: "dev-1", scope: [], incomplete: "пустой scope" }),
  });
  renderAt(`/p/1/tasks/${ID}`);
  await screen.findByText("Описания нет.");
  expect(document.querySelector('[data-part="incomplete"]')).toBeNull();
});

test("форма новой задачи: предупреждение у кнопок, пока scope пуст или цель не написана", async () => {
  const user = userEvent.setup();
  api({ "GET /api/projects/1/tasks": [] });
  renderAt("/p/1/tasks/new");
  await screen.findByLabelText(/^Область/);
  const warn = () => document.querySelector<HTMLElement>('[data-part="incomplete"]');
  // шаблон: scope пуст, «Цель» — только комментарий, «Что сделать» — пустой пункт
  expect(warn()?.textContent).toBe("Исполнитель не возьмёт: пустой scope; в «Цель» только комментарий шаблона; пустой «Что сделать»");
  expect(warn()?.title).toMatch(/^Исполнитель не возьмёт:/);
  // предупреждение стоит рядом с «Создать» и «Создать и запустить»
  const create = screen.getByRole("button", { name: "Создать" });
  expect(create.parentElement?.contains(warn())).toBe(true);
  expect(screen.getByRole("button", { name: "Создать и запустить" })).toBeTruthy();
  // «пустой scope» — с кнопкой к полю файлов
  await user.click(screen.getByRole("button", { name: "указать файлы" }));
  expect(document.activeElement).toBe(screen.getByLabelText("Какие файлы можно менять"));

  await user.type(screen.getByLabelText("Какие файлы можно менять"), "app/web");
  expect(warn()?.textContent).toBe("Не заполнена: в «Цель» только комментарий шаблона; пустой «Что сделать»");

  // причины целиком — списком в форме, не обрезаны
  const issues = screen.getByRole("region", { name: "Что не заполнено" });
  expect(within(issues).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["в «Цель» только комментарий шаблона", "пустой «Что сделать»"]);

  fireEvent.change(screen.getByLabelText("Тело (Markdown)"), { target: { value: "## Цель\nСделать форму.\n\n## Что сделать\n- [ ] поле" } });
  expect(warn()).toBeNull();
  expect(screen.queryByRole("region", { name: "Что не заполнено" })).toBeNull();
});
