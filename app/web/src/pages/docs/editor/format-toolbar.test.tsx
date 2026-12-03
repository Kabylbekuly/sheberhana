import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { json, mockApi, newClient, sent } from "../../../test/helpers.tsx";
import { DocEditor } from "./DocEditor.tsx";
import { AUTOSAVE_DELAY_MS, useDocEditor } from "./useDocEditor.ts";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function setup(viewer = false) {
  const doc = { id: 5, project_id: 1, title: "Тест", body: "слово", version: 1, updated: "2026-12-02 10:00:00", updated_by: "owner", updated_by_name: "Владелец" };
  const api = mockApi({
    "GET /api/health": viewer ? () => json({ error: "forbidden" }, 403) : { ok: true },
    "GET /api/me": viewer ? {
      actor: { kind: "user", user_id: 2, name: "Аня" },
      user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", disabled: false, created: doc.updated, is_owner: false },
      projects: [{ id: 1, name: "alpha", role: "viewer" }],
    } : () => json({ error: "not_found" }, 404),
    "GET /api/projects/1/docs/5": doc,
    "PUT /api/projects/1/docs/5": async (req: Request) => {
      const payload = await req.json() as { body: string; base_version: number };
      return json({ ...doc, body: payload.body, version: payload.base_version + 1 });
    },
  });
  function Harness() {
    const editor = useDocEditor(1, 5);
    return editor.doc ? <DocEditor editor={editor} doc={editor.doc} /> : null;
  }
  render(<QueryClientProvider client={newClient()}><Harness /></QueryClientProvider>);
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Текст документа" });
  if (!viewer) await screen.findByRole("toolbar");
  box.focus();
  box.setSelectionRange(0, 5);
  return { box, ...api };
}

test.each([
  ["Заголовок 1", "# слово"], ["Заголовок 2", "## слово"],
  ["Жирный", "**слово**"], ["Курсив", "*слово*"], ["Список", "- слово"],
  ["Нумерованный список", "1. слово"], ["Чек-лист", "- [ ] слово"],
  ["Код", "`слово`"], ["Ссылка", "[слово](url)"],
])("%s вставляет разметку и сохраняет её", async (label, expected) => {
  const { box, calls } = await setup();
  vi.useFakeTimers();
  const toolbar = screen.getByRole("toolbar", { name: "Форматирование" });
  expect(within(toolbar).getAllByRole("button")).toHaveLength(9);
  const button = within(toolbar).getByRole("button", { name: label });
  expect(fireEvent.mouseDown(button)).toBe(false);
  expect(document.activeElement).toBe(box);
  fireEvent.click(button);
  expect(box.value).toBe(expected);
  expect(document.activeElement).toBe(box);
  await act(async () => { await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS); });
  expect(sent(calls, "PUT", "/api/projects/1/docs/5").map(c => c.body)).toEqual([{ body: expected, base_version: 1 }]);
});

test.each(["MacIntel", "Win32"])("%s: B/I работают в русской раскладке и не всплывают к меню", async (platform) => {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
  const { box } = await setup();
  const listener = vi.fn();
  window.addEventListener("keydown", listener);
  try {
    const mod = platform === "MacIntel" ? { metaKey: true } : { ctrlKey: true };
    expect(fireEvent.keyDown(box, { code: "KeyB", key: "и", ...mod })).toBe(false);
    expect(box.value).toBe("**слово**");
    fireEvent.change(box, { target: { value: "слово" } });
    box.setSelectionRange(0, 5);
    expect(fireEvent.keyDown(box, { code: "KeyI", key: "ш", ...mod })).toBe(false);
    expect(box.value).toBe("*слово*");
    expect(listener).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { code: "KeyK", key: "k", ...mod });
    fireEvent.keyDown(box, { code: "Enter", key: "Enter", ...mod });
    expect(listener).toHaveBeenCalledTimes(2);
  } finally { window.removeEventListener("keydown", listener); }
});

test.each(["MacIntel", "Win32"])("%s: Shift, Alt, IME isComposing и чужой модификатор не форматируют текст и не гасят событие", async (platform) => {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
  const { box } = await setup();
  const listener = vi.fn();
  window.addEventListener("keydown", listener);
  try {
    const mod = platform === "MacIntel" ? { metaKey: true } : { ctrlKey: true };
    const otherMod = platform === "MacIntel" ? { ctrlKey: true } : { metaKey: true };
    const ignored: KeyboardEventInit[] = [
      { code: "KeyB", key: "B", shiftKey: true, ...mod },
      { code: "KeyI", key: "I", shiftKey: true, ...mod },
      { code: "KeyB", key: "b", altKey: true, ...mod },
      { code: "KeyI", key: "i", altKey: true, ...mod },
      { code: "KeyB", key: "b", isComposing: true, ...mod },
      { code: "KeyI", key: "i", isComposing: true, ...mod },
      { code: "KeyB", key: "b", ...otherMod },
      { code: "KeyB", key: "b" },
    ];
    for (const init of ignored) {
      expect(fireEvent.keyDown(box, init)).toBe(true);
      expect(box.value).toBe("слово");
    }
    expect(listener).toHaveBeenCalledTimes(ignored.length);
    const composingEvents = listener.mock.calls.map(([ev]) => ev as KeyboardEvent).filter((ev) => ev.isComposing);
    expect(composingEvents).toHaveLength(2);
  } finally { window.removeEventListener("keydown", listener); }
});

test.each(["MacIntel", "Win32"])("%s: подсказка при наведении и фокусе", async (platform) => {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
  await setup();
  const user = userEvent.setup();
  const bold = screen.getByRole("button", { name: "Жирный" });
  await user.hover(bold);
  expect((await screen.findByRole("tooltip")).textContent).toBe(`Жирный${platform === "MacIntel" ? "⌘B" : "Ctrl+B"}`);
  await user.unhover(bold);
  act(() => bold.focus());
  expect((await screen.findByRole("tooltip")).textContent).toContain("Жирный");
});

test.each(["{Enter}", " "])("одна точка Tab, стрелки по кругу, %s возвращает фокус в текст", async (key) => {
  const { box } = await setup();
  const user = userEvent.setup();
  const buttons = within(screen.getByRole("toolbar")).getAllByRole("button");
  expect(buttons.filter(b => b.tabIndex === 0)).toHaveLength(1);
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(buttons[0]);
  await user.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(buttons[8]);
  await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
  expect(document.activeElement).toBe(buttons[2]);
  expect(buttons.filter(b => b.tabIndex === 0)).toEqual([buttons[2]]);
  await user.keyboard(key);
  expect(document.activeElement).toBe(box);
  expect(box.value).toBe("**слово**");
});

test("наблюдатель не видит панель и не форматирует текст", async () => {
  const { box, calls } = await setup(true);
  expect(box.readOnly).toBe(true);
  expect(screen.queryByRole("toolbar")).toBeNull();
  fireEvent.keyDown(box, { code: "KeyB", metaKey: true, ctrlKey: true });
  expect(box.value).toBe("слово");
  expect(sent(calls, "PUT", "/api/projects/1/docs/5")).toHaveLength(0);
});
