import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { LensFinding, Task, TaskDiff } from "@sheberhana/shared";
import { connectEvents } from "../../../events.ts";
import { FakeSocket, json, mockApi, newClient } from "../../../test/helpers.tsx";
import { run, task } from "../../../test/fixtures.ts";
import { DiffPanel } from "./DiffPanel.tsx";
import { findingsSummary } from "./findings.ts";
import { lineKinds, lineNumbers, splitPatch } from "./patch.ts";

const ID = "SPR-1-WEB-ADD_X";
const URL_DIFF = `GET /api/projects/1/tasks/${ID}/diff`;

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  " const x = 1;",
  "-const y = 2;",
  "+const y = 3;",
  "diff --git a/old.md b/docs/new.md",
  "similarity index 90%",
  "rename from old.md",
  "rename to docs/new.md",
  "--- a/old.md",
  "+++ b/docs/new.md",
  "@@ -3 +3 @@",
  "-старое",
  "+новое",
  "diff --git a/logo.png b/logo.png",
  "new file mode 100644",
  "Binary files /dev/null and b/logo.png differ",
  "",
].join("\n");

function diff(over: Partial<TaskDiff> = {}): TaskDiff {
  return {
    id: ID,
    source: "branch",
    base: "main",
    head: "task/SPR-1-WEB-ADD_X",
    files: [
      { path: "src/a.ts", status: "modified", added: 1, removed: 1 },
      { path: "docs/new.md", old_path: "old.md", status: "renamed", added: 1, removed: 1 },
      { path: "logo.png", status: "added", added: null, removed: null },
    ],
    patch: PATCH,
    truncated: false,
    ...over,
  };
}

function show(d: TaskDiff | ((req: Request) => Response | Promise<Response>), t?: Pick<Task, "status" | "merged">) {
  const api = mockApi({ [URL_DIFF]: d });
  const client = newClient();
  const utils = render(
    <QueryClientProvider client={client}>
      <DiffPanel pid={1} taskId={ID} task={t} />
    </QueryClientProvider>,
  );
  return { ...utils, client, api };
}

const diffCalls = (calls: { method: string; url: string }[]) =>
  calls.filter((c) => c.method === "GET" && c.url === `/api/projects/1/tasks/${ID}/diff`).length;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
});

test.each([
  ["worktree", "рабочая копия (вместе с незакоммиченным) · main…abc1234"],
  ["branch", "ветка abc1234 от main"],
  ["merged", "влито коммитом abc1234"],
  ["none", "изменений нет: ветки нет и задача не влита"],
] as const)("source %s — своя подпись", async (source, text) => {
  const empty = source === "none";
  show(diff({ source, head: "abc1234", ...(empty ? { files: [], patch: "" } : {}) }));
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Изменения в коде" })).toBeTruthy();
  if (empty) expect(screen.queryByRole("list")).toBeNull();
  else expect(document.querySelectorAll("[data-diff-file]")).toHaveLength(3);
});

test("ветка есть, а изменений нет — «изменений в коде нет»", async () => {
  show(diff({ files: [], patch: "" }));
  expect(await screen.findByText("изменений в коде нет")).toBeTruthy();
  expect(screen.queryByRole("list")).toBeNull();
  expect(document.querySelector("[data-diff-total]")).toBeNull();
});

test("загрузка показывает Loading", () => {
  show(() => new Promise<Response>(() => {}));
  expect(screen.getByRole("status")).toBeTruthy();
});

test("список файлов: значки, +N −M, переименование, двоичный, сумма", async () => {
  show(diff());
  const list = await screen.findByRole("list");
  const items = within(list).getAllByRole("listitem");
  expect(items).toHaveLength(3);
  expect(items[0]!.textContent).toContain("src/a.ts");
  expect(items[0]!.textContent).toContain("+1 −1");
  expect(within(items[0]!).getByLabelText("изменён")).toBeTruthy();
  expect(items[1]!.textContent).toContain("old.md → docs/new.md");
  expect(within(items[1]!).getByLabelText("переименован")).toBeTruthy();
  expect(items[2]!.textContent).toContain("двоичный");
  expect(within(items[2]!).getByLabelText("добавлен")).toBeTruthy();
  expect(document.querySelector("[data-diff-total]")!.textContent).toBe("файлов: 3 · +2 −2");
});

test("патч разбит по файлам, строки размечены видами", async () => {
  show(diff());
  await screen.findByRole("list");
  const blocks = document.querySelectorAll<HTMLElement>("[data-diff-block]");
  expect([...blocks].map((b) => b.dataset.path)).toEqual(["src/a.ts", "docs/new.md", "logo.png"]);
  const first = blocks[0]!;
  const line = (text: string) =>
    [...first.querySelectorAll<HTMLElement>("[data-kind]")].find((el) => el.textContent === text)!;
  expect(line("+const y = 3;").dataset.kind).toBe("add");
  expect(line("-const y = 2;").dataset.kind).toBe("del");
  expect(line("@@ -1,2 +1,2 @@").dataset.kind).toBe("hunk");
  expect(line("+++ b/src/a.ts").dataset.kind).toBe("meta");
  expect(line(" const x = 1;").dataset.kind).toBe("ctx");
  // код моноширинный, блок с прокруткой внутри и ограниченной высотой
  const code = first.querySelector<HTMLElement>("[data-diff-code]")!;
  expect(code.tagName).toBe("PRE");
  expect(code.className).toContain("font-mono");
  expect(code.parentElement!.className).toContain("overflow-auto");
  expect(code.parentElement!.className).toContain("max-h-[70vh]");
  // до 20 файлов — всё развёрнуто
  for (const b of blocks) expect(b.querySelector("[data-diff-code]")).not.toBeNull();
});

test("splitPatch: пути из переименования и из «+++», «+++» внутри ханка — добавленная строка", () => {
  const chunks = splitPatch(PATCH);
  expect(chunks.map((c) => [c.path, c.oldPath])).toEqual([
    ["src/a.ts", undefined],
    ["docs/new.md", "old.md"],
    ["logo.png", undefined],
  ]);
  expect(lineKinds(["--- a/x", "+++ b/x", "@@ -1 +1 @@", "+++x", "---y", "\\ No newline at end of file"])).toEqual([
    "meta",
    "meta",
    "hunk",
    "add",
    "del",
    "meta",
  ]);
});

test("lineNumbers: номера строк общего патча по файлам; без задачи кнопок замечаний нет", async () => {
  const numbered = splitPatch(PATCH).map((c) => lineNumbers(c.lines, lineKinds(c.lines)).filter((n) => n.old ?? n.new));
  expect(numbered).toEqual([[{ old: 1, new: 1 }, { old: 2 }, { new: 2 }], [{ old: 3 }, { new: 3 }], []]);
  show(diff());
  await screen.findByRole("list");
  expect(document.querySelectorAll("[data-diff-code] button")).toHaveLength(0);
  expect(screen.queryByRole("region", { name: "Приёмка" })).toBeNull();
});

test("больше 20 файлов — свёрнуты; клик по файлу в списке раскрывает и прокручивает", async () => {
  const n = 21;
  const files = Array.from({ length: n }, (_, i) => ({
    path: `f${i}.txt`,
    status: "modified" as const,
    added: 1,
    removed: 0,
  }));
  const patch = files.map((f) => `diff --git a/${f.path} b/${f.path}\n@@ -0,0 +1 @@\n+line ${f.path}\n`).join("");
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  onTestFinished(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });
  show(diff({ files, patch }));
  await screen.findByRole("list");
  const blocks = document.querySelectorAll<HTMLElement>("[data-diff-block]");
  expect(blocks).toHaveLength(n);
  for (const b of blocks) expect(b.querySelector("[data-diff-code]")).toBeNull();

  fireEvent.click(within(screen.getByRole("list")).getByRole("button", { name: "f5.txt" }));
  const block = document.querySelector<HTMLElement>('[data-diff-block][data-path="f5.txt"]')!;
  expect(block.querySelector("[data-diff-code]")!.textContent).toContain("+line f5.txt");
  expect(within(block).getByRole("button", { expanded: true })).toBeTruthy();
  await waitFor(() => expect(scroll).toHaveBeenCalled());
  expect(scroll.mock.contexts[0]).toBe(block);

  // заголовок блока сворачивает обратно
  fireEvent.click(within(block).getByRole("button", { expanded: true }));
  expect(block.querySelector("[data-diff-code]")).toBeNull();
});

test("truncated — предупреждение", async () => {
  show(diff({ truncated: true }));
  expect(await screen.findByRole("note")).toBeTruthy();
  expect(screen.getByRole("note").textContent).toBe("дифф обрезан, полностью — git diff в репозитории");
});

test("без truncated предупреждения нет", async () => {
  show(diff());
  await screen.findByRole("list");
  expect(screen.queryByRole("note")).toBeNull();
});

test("task.changed и run.finished этой задачи перечитывают дифф, чужой задачи — нет", async () => {
  const { client, api } = show(diff());
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  try {
    const sock = FakeSocket.last();
    sock.open();
    await screen.findByRole("list");
    expect(diffCalls(api.calls)).toBe(1);

    sock.emit({ type: "task.changed", project_id: 1, task: task({ id: "SPR-1-WEB-OTHER" }) });
    sock.emit({ type: "task.changed", project_id: 2, task: task({ id: ID }) });
    sock.emit({ type: "run.finished", run: run({ task_id: "SPR-1-WEB-OTHER", status: "ok" }), usage: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(diffCalls(api.calls)).toBe(1);

    sock.emit({ type: "task.changed", project_id: 1, task: task({ id: ID, status: "work" }) });
    await waitFor(() => expect(diffCalls(api.calls)).toBe(2));

    sock.emit({ type: "run.finished", run: run({ task_id: ID, status: "ok" }), usage: null });
    await waitFor(() => expect(diffCalls(api.calls)).toBe(3));
  } finally {
    close();
  }
});

test("«обновить» перечитывает дифф", async () => {
  const { api } = show(diff());
  await screen.findByRole("list");
  fireEvent.click(screen.getByRole("button", { name: "обновить" }));
  await waitFor(() => expect(diffCalls(api.calls)).toBe(2));
});

test("ошибка 404 — сообщение и «повторить»", async () => {
  let fail = true;
  const { api } = show(() =>
    fail ? json({ error: "not_found", message: "задача не найдена" }, 404) : json(diff()),
  );
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("задача не найдена");
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  await screen.findByRole("list");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(diffCalls(api.calls)).toBe(2);
});

const finding = (over: Partial<LensFinding> = {}): LensFinding => ({
  lens: "security",
  path: "src/a.ts",
  line: 2,
  severity: "critical",
  text: "секрет в коде",
  ...over,
});

test("findingsSummary: счётчик серьёзных и мелких находок", () => {
  expect(findingsSummary([])).toBe("линзы: находок нет");
  expect(findingsSummary([finding({ severity: "critical" })])).toBe("линзы: 1 серьёзная");
  expect(findingsSummary([finding({ severity: "minor" }), finding({ severity: "minor" })])).toBe("линзы: 2 мелких");
  expect(
    findingsSummary([
      finding({ severity: "critical" }),
      finding({ severity: "major" }),
      finding({ severity: "minor" }),
      finding({ severity: "minor" }),
      finding({ severity: "minor" }),
    ]),
  ).toBe("линзы: 2 серьёзных, 3 мелких");
});

test("находки линз: счётчик над диффом, метки у своих строк и раскрытие текста по клику", async () => {
  const findings: LensFinding[] = [
    finding({ lens: "security", path: "src/a.ts", line: 2, severity: "critical", text: "Токен попадает в лог" }),
    finding({ lens: "errors", path: "src/a.ts", line: 2, severity: "major", text: "Нет проверки на undefined" }),
    finding({ lens: "tests", path: "src/a.ts", line: 1, severity: "minor", text: "Стоит добавить граничный случай" }),
    finding({ lens: "tests", path: "docs/new.md", line: 3, severity: "minor", text: "Устаревший пример" }),
    finding({ lens: "errors", path: "docs/new.md", line: 3, severity: "minor", text: "Мелкая опечатка в схеме" }),
  ];
  show(diff({ findings }));
  await screen.findByRole("list");

  // счётчик над диффом
  expect(document.querySelector("[data-diff-findings]")!.textContent).toBe("линзы: 2 серьёзных, 3 мелких");

  // значки у файлов в списке
  const fileItems = document.querySelectorAll<HTMLElement>("[data-diff-file]");
  expect(fileItems[0]!.querySelector("[data-file-findings]")!.textContent).toBe("линзы: 3");
  expect(fileItems[1]!.querySelector("[data-file-findings]")!.textContent).toBe("линзы: 2");
  expect(fileItems[2]!.querySelector("[data-file-findings]")).toBeNull();

  // метки отрисованы именно у своих строк новой версии
  const blockA = document.querySelector<HTMLElement>('[data-diff-block][data-path="src/a.ts"]')!;
  const line2 = blockA.querySelector<HTMLElement>('[data-line="new:2"]')!;
  const line1 = blockA.querySelector<HTMLElement>('[data-line="new:1"]')!;
  const delLine2 = blockA.querySelector<HTMLElement>('[data-line="old:2"]')!;
  expect(line2.dataset.finding).toBe("critical");
  expect(line1.dataset.finding).toBe("minor");
  expect(delLine2.dataset.finding).toBeUndefined();
  expect(delLine2.querySelector("[data-lens-badge]")).toBeNull();

  const secBtn = within(line2).getByRole("button", { name: "безопасность, критичная — строка 2" });
  const errBtn = within(line2).getByRole("button", { name: "ошибки, серьёзная — строка 2" });
  const testBtn = within(line1).getByRole("button", { name: "тесты, мелкая — строка 1" });
  expect(secBtn.textContent).toBe("безопасность·критичная");
  expect(errBtn.textContent).toBe("ошибки·серьёзная");
  expect(testBtn.textContent).toBe("тесты·мелкая");

  // текст находки изначально скрыт, раскрывается по клику под строкой и сворачивается обратно
  expect(screen.queryByText("Токен попадает в лог")).toBeNull();
  expect(secBtn.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(secBtn);
  expect(secBtn.getAttribute("aria-expanded")).toBe("true");
  const panel = blockA.querySelector<HTMLElement>('[data-lens-finding="new:2"]')!;
  expect(panel.textContent).toContain("Токен попадает в лог");
  expect(panel.dataset.lens).toBe("security");
  expect(panel.dataset.severity).toBe("critical");

  fireEvent.click(within(panel).getByRole("button", { name: "Свернуть" }));
  expect(secBtn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Токен попадает в лог")).toBeNull();

  // вторая строка другого файла — свои находки
  const blockMd = document.querySelector<HTMLElement>('[data-diff-block][data-path="docs/new.md"]')!;
  const mdLine3 = blockMd.querySelector<HTMLElement>('[data-line="new:3"]')!;
  expect(mdLine3.querySelectorAll("[data-lens-badge]")).toHaveLength(2);
});

test("находки линз: пустой массив — «линзы: находок нет»; без поля findings счётчика нет", async () => {
  const first = show(diff({ findings: [] }));
  await screen.findByRole("list");
  expect(document.querySelector("[data-diff-findings]")!.textContent).toBe("линзы: находок нет");
  expect(document.querySelectorAll("[data-lens-badge]")).toHaveLength(0);
  first.unmount();

  show(diff());
  await screen.findByRole("list");
  expect(document.querySelector("[data-diff-findings]")).toBeNull();
});

test("находка линзы вне строк текущего диффа показывается отдельно, а в режиме приёмки не мешает комментариям", async () => {
  const findings: LensFinding[] = [
    finding({ lens: "security", path: "src/a.ts", line: 2, severity: "major", text: "Уязвимое сравнение" }),
    finding({ lens: "errors", path: "src/other.ts", line: 42, severity: "minor", text: "Не закрыт дескриптор" }),
  ];
  show(diff({ findings }), task({ status: "done" }));
  expect(screen.getByRole("region", { name: "Приёмка" })).toBeTruthy();
  // блок «Приёмка» виден сразу, дифф с находками — после загрузки
  const unanchored = await screen.findByRole("region", { name: "Находки вне текущего диффа" });

  expect(document.querySelector("[data-diff-findings]")!.textContent).toBe("линзы: 1 серьёзная, 1 мелкая");
  expect(unanchored.textContent).toContain("src/other.ts:42");
  expect(unanchored.textContent).toContain("Не закрыт дескриптор");

  // раскрыть находку и одновременно открыть поле замечания владельца на той же строке
  fireEvent.click(screen.getByRole("button", { name: "безопасность, серьёзная — строка 2" }));
  expect(screen.getByText("Уязвимое сравнение")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Замечание к строке 2" }));
  expect(screen.getByRole("textbox", { name: "Замечание к src/a.ts:2" })).toBeTruthy();
  expect(screen.getByText("Уязвимое сравнение")).toBeTruthy();
});
