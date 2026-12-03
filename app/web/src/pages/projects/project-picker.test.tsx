import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { json, mockApi } from "../../test/helpers.tsx";
import { dirListing, tryCheckResult } from "../../test/fixtures.ts";
import { FolderPicker } from "./FolderPicker.tsx";
import { CheckTryPanel } from "./CheckTryPanel.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

function Picker({ onPick }: { onPick(p: string): void }) {
  const [v, setV] = useState("");
  return <FolderPicker value={v} onChange={setV} onPick={onPick} />;
}

test("FolderPicker: дом, git-значок, выбор, вход, вверх, вставка пути, ошибка", async () => {
  const user = userEvent.setup();
  const onPick = vi.fn();
  const { calls } = mockApi({
    "GET /api/fs/dirs": dirListing(),
    "GET /api/fs/dirs?path=%2Fwork%2Fdocs": dirListing({ path: "/work/docs", parent: "/work", entries: [] }),
    "GET /api/fs/dirs?path=%2Fnope": () => json({ error: "not_found", message: "Папки /nope нет" }, 404),
  });
  render(
    <QueryClientProvider client={client()}>
      <Picker onPick={onPick} />
    </QueryClientProvider>,
  );
  await screen.findByText("alpha");
  expect(calls[0]!.url).toBe("/api/fs/dirs");
  expect(screen.getAllByText("git")).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Выбрать alpha" }));
  expect(onPick).toHaveBeenCalledWith("/work/alpha");

  await user.click(screen.getByRole("button", { name: "docs" }));
  await screen.findByText("подпапок нет");
  expect(calls.at(-1)!.url).toBe("/api/fs/dirs?path=%2Fwork%2Fdocs");
  mockApi({
    "GET /api/fs/dirs": dirListing(),
    "GET /api/fs/dirs?path=%2Fnope": () => json({ error: "not_found", message: "Папки /nope нет" }, 404),
  });
  await user.click(screen.getByRole("button", { name: "Вверх" }));
  await screen.findByText("alpha");

  const field = screen.getByLabelText("Путь к папке") as HTMLInputElement;
  await user.clear(field);
  await user.type(field, "/nope{Enter}");
  await screen.findByText(/Папки \/nope нет/);
  expect(field.value).toBe("/nope");
  expect(screen.getByText("alpha")).toBeTruthy();
});

test("FolderPicker: truncated", async () => {
  mockApi({ "GET /api/fs/dirs": dirListing({ truncated: true }) });
  render(
    <QueryClientProvider client={client()}>
      <FolderPicker value="" onChange={() => {}} onPick={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText("показаны первые 2 папок");
});

test("CheckTryPanel: прошла, упала, по времени, пустой check, смена check", async () => {
  const user = userEvent.setup();
  let res = tryCheckResult();
  const { calls } = mockApi({ "POST /api/projects/try-check": () => json(res) });
  const c = client();
  const el = (check: string) => (
    <QueryClientProvider client={c}>
      <CheckTryPanel path="/work/alpha" check={check} />
    </QueryClientProvider>
  );
  const { rerender } = render(el(""));
  const btn = () => screen.getByRole("button", { name: /Проверить команду check сейчас/ }) as HTMLButtonElement;
  expect(btn().disabled).toBe(true);

  rerender(el("npm test"));
  await user.click(btn());
  await screen.findByText(/прошла · код 0/);
  expect(calls[0]).toMatchObject({ method: "POST", url: "/api/projects/try-check", body: { path: "/work/alpha", check: "npm test" } });

  rerender(el("npm run x"));
  await waitFor(() => expect(screen.queryByText(/прошла/)).toBeNull());

  res = tryCheckResult({ ok: false, code: 3, output: "boom" });
  await user.click(btn());
  await screen.findByText(/упала · код 3/);
  expect(screen.getByText("boom")).toBeTruthy();

  res = tryCheckResult({ ok: false, code: null, timed_out: true });
  rerender(el("sleep 9"));
  await user.click(btn());
  await screen.findByText(/прервана по времени/);
});

test("CheckTryPanel: вывод — моноширинный pre с прокруткой", async () => {
  const user = userEvent.setup();
  mockApi({ "POST /api/projects/try-check": () => json(tryCheckResult({ output: "line" })) });
  render(
    <QueryClientProvider client={client()}>
      <CheckTryPanel path="/work/alpha" check="npm test" />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: /Проверить команду check сейчас/ }));
  const out = await screen.findByText("line");
  expect(out.tagName).toBe("PRE");
  expect(out.className).toMatch(/font-mono/);
  expect(out.className).toMatch(/max-h-/);
});

test("без старых стилей: нет css-файлов и классов project-picker-*", () => {
  for (const f of ["FolderPicker.tsx", "CheckTryPanel.tsx"]) {
    const text = readFileSync(new URL(f, import.meta.url), "utf8");
    expect(text, f).not.toMatch(/project-picker|project-trycheck|\.css"|\/ui\/index/);
  }
});
