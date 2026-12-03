import { afterEach, describe, expect, test } from "vitest";
import type { ReactNode } from "react";
import { cleanup, render, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { ChatLinkView, DocMarginLink } from "@sheberhana/shared";

import { TaskCard, TaskCardView } from "@/components/chat";
import { MarginLabel } from "../../../pages/docs/margin/MarginLabel.tsx";
import { newClient } from "../../../test/helpers.tsx";

afterEach(() => cleanup());

const T0 = "2026-12-03 12:00:00";

function wrap(node: ReactNode) {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const CHAT_LINK: ChatLinkView = {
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
  created: T0,
  updated: T0,
  task: { id: "SPR-1-WEB-A", title: "Кнопка входа", status: "work", area: "WEB", complexity: null },
  plan: null,
};

function docLink(over: Partial<DocMarginLink> = {}): DocMarginLink {
  return {
    id: 3,
    project_id: 1,
    page_id: 9,
    anchor: "SPR-1-WEB-B",
    kind: "task",
    status: "created",
    plan_id: null,
    task_id: "SPR-1-WEB-B",
    author: "owner",
    author_name: "Владелец",
    excerpt: "абзац",
    variant: { kind: "task", title: "Вариант", summary: "" },
    error: null,
    created: T0,
    updated: T0,
    task: { id: "SPR-1-WEB-B", title: "Поля документа", status: "review", owner: "auto-2" },
    ...over,
  };
}

/** Карточка задачи в разметке: рамка, строка задачи, ссылка, статус. */
function card(root: HTMLElement) {
  const frame = root.querySelector<HTMLElement>('[data-slot="chat-card"][data-card="task"]');
  expect(frame).not.toBeNull();
  const line = frame!.querySelector<HTMLElement>('[data-part="card-task"]');
  expect(line).not.toBeNull();
  return { frame: frame!, line: line! };
}

describe("TaskCardView — одна карточка задачи для чата и документа", () => {
  test("задача из чата и задача из абзаца рисуются тем же компонентом", () => {
    const chat = wrap(<TaskCard scope={{ pid: 1, chatId: 5 }} link={CHAT_LINK} />);
    const c = card(chat.container);
    expect(within(c.frame).getByText("Задача из чата")).toBeTruthy();
    expect(c.line.dataset.task).toBe("SPR-1-WEB-A");
    expect(within(c.line).getByRole("link", { name: "Кнопка входа" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
    expect(within(c.line).getByText("SPR-1-WEB-A")).toBeTruthy();
    expect(within(c.line).getByText("В работе")).toBeTruthy();
    expect(c.line.querySelector('[data-part="owner"]')).toBeNull();
    cleanup();

    const doc = wrap(<MarginLabel pid={1} link={docLink()} />);
    const d = card(doc.container);
    expect(within(d.frame).getByText("Задача из абзаца")).toBeTruthy();
    expect(d.line.dataset.task).toBe("SPR-1-WEB-B");
    expect(within(d.line).getByRole("link", { name: "Поля документа" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-B");
    expect(within(d.line).getByText("SPR-1-WEB-B")).toBeTruthy();
    expect(within(d.line).getByText("На проверке")).toBeTruthy();
    expect(within(d.line).getByText("auto-2")).toBeTruthy();
    // рамка та же: классы карточки чата
    expect(d.frame.className).toContain("border-primary/30");
  });

  test("дополнение — пометкой в подписи; задача не найдена — ID и пояснение в той же рамке", () => {
    const doc = wrap(
      <>
        <MarginLabel pid={1} link={docLink({ kind: "append" })} />
        <MarginLabel pid={1} link={docLink({ id: 4, task: null, task_id: "SPR-1-WEB-Z" })} />
      </>,
    );
    const frames = doc.container.querySelectorAll<HTMLElement>('[data-slot="chat-card"][data-card="task"]');
    expect(frames).toHaveLength(2);
    expect(frames[0]!.querySelector('[data-part="card-note"]')?.textContent).toBe("дополнение");
    expect(within(frames[1]!).getByText("задача не найдена")).toBeTruthy();
    expect(within(frames[1]!).getByRole("link").getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-Z");
    expect(frames[1]!.querySelector('[data-part="card-note"]')).toBeNull();
  });

  test("без задачи показывает missing, children — под строкой", () => {
    const view = wrap(
      <TaskCardView pid={1} task={null} label="Задача" missing={<p>ещё нет</p>}>
        <button type="button">Создать</button>
      </TaskCardView>,
    );
    expect(view.getByText("ещё нет")).toBeTruthy();
    expect(view.getByRole("button", { name: "Создать" })).toBeTruthy();
    expect(view.container.querySelector('[data-part="card-task"]')).toBeNull();
  });
});
