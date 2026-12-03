import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChatRole, Role } from "@sheberhana/shared";

import { ChatRoles, chatRoleLabel } from "@/components/chat";
import { model } from "../../test/fixtures.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function chatRole(over: Partial<ChatRole> & { role_key: string; title: string }): ChatRole {
  return {
    chat_id: 5,
    short_title: over.title.split(" / ")[0]!,
    engine: "claude",
    model: "claude-sonnet-5-5",
    model_name: "Sonnet",
    source: "default",
    ...over,
  };
}

function catalogRole(id: number, key: string, title: string): Role {
  return { id, key, title, rights: "worker", summary: "", instruction: "", builtin: true, position: id };
}

const ARCH = chatRole({ role_key: "architect", title: "Архитектор", model: "claude-opus-5-5", model_name: "Opus" });
const GROWTH = chatRole({ role_key: "growth", title: "Маркетинг / Growth", model: "claude-fable-5-2", model_name: "Fable", source: "chat" });

const CATALOG: Role[] = [
  catalogRole(1, "architect", "Архитектор"),
  catalogRole(2, "growth", "Маркетинг / Growth"),
  catalogRole(3, "security", "Безопасность"),
  catalogRole(4, "qa", "Тестировщик"),
  catalogRole(5, "pm", "Продукт"),
];

const MODELS = [
  model({ id: 1, model_id: "claude-opus-5-5", engine: "claude", name: "Opus" }),
  model({ id: 2, model_id: "claude-sonnet-5-5", engine: "claude", name: "Sonnet" }),
  model({ id: 3, model_id: "claude-fable-5-2", engine: "claude", name: "Fable" }),
  model({ id: 4, model_id: "gpt-5", engine: "codex", name: "GPT" }),
];

const chips = () => [...document.querySelectorAll<HTMLElement>("[data-part=role-chip]")].map((el) => el.querySelector("[data-part=role-label]")!.textContent);

describe("ChatRoles", () => {
  test("чипы «<роль> · <модель>»: короткое название роли и короткое имя модели", () => {
    render(<ChatRoles roles={[ARCH, GROWTH]} editable catalog={CATALOG} models={MODELS} />);
    expect(chips()).toEqual(["Архитектор · Opus", "Маркетинг · Fable"]);
    expect(chatRoleLabel(ARCH)).toBe("Архитектор · Opus");
  });

  test("«+ Роль» показывает справочник без уже добавленных, выбор зовёт onAdd", async () => {
    const onAdd = vi.fn();
    render(<ChatRoles roles={[ARCH]} editable catalog={CATALOG} models={MODELS} onAdd={onAdd} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Роль" }));
    const items = (await screen.findAllByRole("menuitem")).map((el) => el.textContent);
    expect(items).toEqual(["Маркетинг / Growth", "Безопасность", "Тестировщик", "Продукт"]);
    await user.click(screen.getByRole("menuitem", { name: "Безопасность" }));
    expect(onAdd).toHaveBeenCalledWith("security");
  });

  test("при 4 ролях «+ Роль» неактивна с подсказкой «не больше 4 ролей»", () => {
    const four = CATALOG.slice(0, 4).map((r) => chatRole({ role_key: r.key, title: r.title }));
    render(<ChatRoles roles={four} editable catalog={CATALOG} models={MODELS} onAdd={vi.fn()} />);
    const add = screen.getByRole("button", { name: "Роль" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.title).toBe("Не больше 4 ролей");
    expect(screen.getByText("не больше 4 ролей")).toBeTruthy();
  });

  test("выбор модели: только Claude, «Как в настройках» → null, модель → её id", async () => {
    const onModelChange = vi.fn();
    render(<ChatRoles roles={[ARCH, GROWTH]} editable catalog={CATALOG} models={MODELS} onModelChange={onModelChange} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /^Роль Архитектор · Opus/ }));
    const radios = (await screen.findAllByRole("menuitemradio")).map((el) => el.textContent);
    expect(radios).toEqual(["Как в настройках", "Opus", "Sonnet", "Fable"]);
    // источник default — выбран «Как в настройках»
    expect(screen.getByRole("menuitemradio", { name: "Как в настройках" }).getAttribute("aria-checked")).toBe("true");
    await user.click(screen.getByRole("menuitemradio", { name: "Fable" }));
    expect(onModelChange).toHaveBeenLastCalledWith("architect", "claude-fable-5-2");

    await user.click(screen.getByRole("button", { name: /^Роль Маркетинг · Fable/ }));
    expect((await screen.findByRole("menuitemradio", { name: "Fable" })).getAttribute("aria-checked")).toBe("true");
    await user.click(screen.getByRole("menuitemradio", { name: "Как в настройках" }));
    expect(onModelChange).toHaveBeenLastCalledWith("growth", null);
    expect(onModelChange).toHaveBeenCalledTimes(2);
  });

  test("«Убрать из чата» зовёт onRemove", async () => {
    const onRemove = vi.fn();
    render(<ChatRoles roles={[ARCH]} editable catalog={CATALOG} models={MODELS} onRemove={onRemove} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Роль Архитектор/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Убрать из чата" }));
    expect(onRemove).toHaveBeenCalledWith("architect");
  });

  test("«Критика ролей»: неактивна без ролей, зовёт onCritique; пока роли пишут — «пишет…» и кнопка неактивна", async () => {
    const onCritique = vi.fn();
    const { rerender } = render(<ChatRoles roles={[]} editable catalog={CATALOG} onCritique={onCritique} />);
    expect((screen.getByRole("button", { name: "Критика ролей" }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<ChatRoles roles={[ARCH, GROWTH]} editable catalog={CATALOG} onCritique={onCritique} />);
    const btn = screen.getByRole("button", { name: "Критика ролей" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await userEvent.setup().click(btn);
    expect(onCritique).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-part=writing]")).toHaveLength(0);

    rerender(<ChatRoles roles={[ARCH, GROWTH]} editable catalog={CATALOG} onCritique={onCritique} writing={["architect"]} />);
    const arch = document.querySelector<HTMLElement>("[data-part=role-chip][data-role=architect]")!;
    const growth = document.querySelector<HTMLElement>("[data-part=role-chip][data-role=growth]")!;
    expect(within(arch).getByText("пишет…")).toBeTruthy();
    expect(within(growth).queryByText("пишет…")).toBeNull();
    expect((screen.getByRole("button", { name: "Критика ролей" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("только чтение: чипы без меню, без «+ Роль» и «Критики ролей»; без ролей — ничего", () => {
    const { rerender, container } = render(<ChatRoles roles={[ARCH]} writing={["architect"]} />);
    expect(chips()).toEqual(["Архитектор · Opus"]);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("пишет…")).toBeTruthy();
    rerender(<ChatRoles roles={[]} />);
    expect(container.innerHTML).toBe("");
  });

  test("загрузка и ошибка ролей; ошибка — «Повторить»", async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<ChatRoles roles={[]} editable loading />);
    expect(screen.getByText("загрузка…")).toBeTruthy();
    rerender(<ChatRoles roles={[]} editable error={new Error("сеть")} onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("Роли не загрузились");
    await userEvent.setup().click(screen.getByRole("button", { name: "Повторить" }));
    expect(onRetry).toHaveBeenCalled();
  });

  test("справочник пуст или все роли добавлены — пункт-пояснение", async () => {
    render(<ChatRoles roles={[ARCH]} editable catalog={[CATALOG[0]!]} onAdd={vi.fn()} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Роль" }));
    expect((await screen.findByRole("menuitem", { name: "Все роли уже в чате" })).getAttribute("aria-disabled")).toBe("true");
  });
});
