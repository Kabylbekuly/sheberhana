import { afterEach, describe, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { DocResult } from "./DocResult.tsx";

afterEach(() => cleanup());

const DOC = "/api/projects/1/tasks/SPR-1-MARKETING-POST/document";
const APPROVE = "/api/projects/1/tasks/SPR-1-MARKETING-POST/approve";
const PANEL = "/api/projects/1/tasks/SPR-1-MARKETING-POST/panel";

function view(area: string, status: string) {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <DocResult pid={1} task={{ id: "SPR-1-MARKETING-POST", area, status }} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const doc = (over: object = {}) => ({
  task_id: "SPR-1-MARKETING-POST",
  path: "docs/post.md",
  markdown: "# Пост\n\nТекст поста",
  area: "MARKETING",
  ready: true,
  ...over,
});

describe("DocResult", () => {
  test("MARKETING в review: текст, путь и «Принять» одним нажатием", async () => {
    const { calls } = mockApi({
      [`GET ${DOC}`]: doc(),
      [`GET ${PANEL}`]: () => json({ error: "bad_request", message: "нет" }, 400),
      [`POST ${APPROVE}`]: () => json({ error: "bad_request", message: "нет" }, 400),
    });
    view("MARKETING", "review");
    expect(await screen.findByText("Текст поста")).toBeTruthy();
    expect(screen.getByText("docs/post.md")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Принять" }));
    await screen.findByText(/Не удалось принять/);
    expect(sent(calls, "POST", APPROVE)).toHaveLength(1);
  });

  test("SERVER: блока нет, запроса документа нет", () => {
    const { calls } = mockApi({});
    const { container } = view("SERVER", "review");
    expect(container.querySelector("[data-part=doc-result]")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test("документ не готов: подсказка и нет кнопки", async () => {
    mockApi({ [`GET ${DOC}`]: doc({ ready: false, markdown: "" }) });
    view("TEXT", "work");
    expect(await screen.findByText("Документ ещё пишется")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Принять" })).toBeNull();
  });
});
