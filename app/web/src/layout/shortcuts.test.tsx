import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { comboKeys, useHotkey } from "@/components/app";
import { ShortcutsDialog } from "./ShortcutsDialog.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function BoardLike() {
  useHotkey("c", () => {}, { label: "Новая задача" });
  useHotkey("mod+enter", () => {});
  return (
    <>
      <input aria-label="Поиск" />
      <button type="button">Кнопка</button>
    </>
  );
}

function rows(dialog: HTMLElement, section: string): string[] {
  const heading = within(dialog).getByRole("heading", { name: section });
  return [...heading.parentElement!.querySelectorAll("dl > div")].map((row) => row.textContent ?? "");
}

test("? открывает окно с клавишами страницы и общими, Esc закрывает; ? в поле ввода — просто знак", async () => {
  const user = userEvent.setup();
  render(
    <>
      <ShortcutsDialog />
      <BoardLike />
    </>,
  );

  await user.click(screen.getByLabelText("Поиск"));
  await user.keyboard("{Shift>}?{/Shift}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect((screen.getByLabelText("Поиск") as HTMLInputElement).value).toBe("?");

  await user.click(screen.getByRole("button", { name: "Кнопка" }));
  await user.keyboard("{Shift>}?{/Shift}");
  const dialog = await screen.findByRole("dialog", { name: "Быстрые клавиши" });
  // клавиша без подписи (mod+enter здесь) в окно не попадает
  expect(rows(dialog, "На этой странице")).toEqual(["Новая задачаC"]);
  expect(rows(dialog, "Везде")).toEqual(["Быстрые клавиши?", "Свернуть или развернуть менюCtrlB"]);

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("comboKeys: ⌘ на macOS, Ctrl на остальных", () => {
  expect(comboKeys("mod+enter")).toEqual(["Ctrl", "Enter"]);
  expect(comboKeys("/")).toEqual(["/"]);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  expect(comboKeys("mod+k")).toEqual(["⌘", "K"]);
});
