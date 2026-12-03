import { afterEach, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Markdown } from "./Markdown.tsx";
import { makeResolver } from "./links.ts";

afterEach(cleanup);

test("заголовок и список отрисованы в div.markdown", () => {
  const { container } = render(<Markdown text={"## Цель\n\n- один\n- два\n"} />);
  const root = container.firstElementChild;
  expect(root?.className).toBe("markdown");
  expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("Цель");
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["один", "два"]);
});

test("заголовки понижены на уровень: # → h2, ###### остаётся h6, HTML-<h1> тоже не h1", () => {
  const text = "# Один\n\n## Два\n\n##### Пять\n\n###### Шесть\n\n<h1 id=\"x\">Сырой <b>html</b></h1>\n";
  const { container } = render(<Markdown text={text} />);
  expect(container.querySelector("h1")).toBeNull();
  const levels = Array.from(container.querySelectorAll("h2, h3, h4, h5, h6")).map((h) => [h.tagName, h.textContent]);
  expect(levels).toEqual([
    ["H2", "Один"],
    ["H3", "Два"],
    ["H6", "Пять"],
    ["H6", "Шесть"],
    ["H2", "Сырой html"],
  ]);
  expect(container.querySelector("h2#x b")?.textContent).toBe("html");
});

test("<script> и onerror вырезаны", () => {
  const { container } = render(
    <Markdown text={'текст\n\n<script>window.hacked = 1</script>\n\n<img src="x" onerror="window.hacked = 2">'} />,
  );
  expect(container.querySelector("script")).toBeNull();
  const img = container.querySelector("img");
  expect(img).not.toBeNull();
  expect(img?.getAttribute("onerror")).toBeNull();
  expect(container.innerHTML).not.toMatch(/hacked/);
});

const targets = {
  pid: 1,
  pages: [{ id: 5, title: "Решения" }],
  tasks: [{ id: "SPR-1-WEB-A", status: "work" as const }],
  agents: [{ id: 7, name: "dev-2" }],
};

test("[[...]]: страница, подпись, задача со статусом, агент и пустая ссылка", () => {
  const text = "[[ решения ]] [[Решения|итоги]] [[SPR-1-WEB-A]] [[@dev-2]] [[Нету]] [[SPR-9-WEB-Z]] [[@никто]]";
  const { container } = render(<Markdown text={text} links={makeResolver(targets)} />);
  const a = (t: string) => screen.getByText(t, { selector: "a, span.kb-link" });
  expect(a("решения").getAttribute("href")).toBe("/p/1/kb/5");
  expect(a("итоги").getAttribute("href")).toBe("/p/1/kb/5");
  const task = a("SPR-1-WEB-A");
  expect(task.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
  expect(task.querySelector("[data-status='work']")).not.toBeNull();
  expect(a("@dev-2").getAttribute("href")).toBe("/agents/7");
  expect(a("Нету").getAttribute("href")).toBe("/p/1/kb/new?title=%D0%9D%D0%B5%D1%82%D1%83");
  expect(a("Нету").getAttribute("data-missing")).toBe("1");
  expect(a("SPR-9-WEB-Z").getAttribute("href")).toBeNull();
  expect(a("@никто").getAttribute("data-missing")).toBe("1");
  expect(container.querySelectorAll("[data-missing]").length).toBe(3);
});

test("[[...]] в коде не трогается; без разрешателя текст как раньше", () => {
  const text = "`[[Решения]]`\n\n```\n[[Решения]]\n```\n";
  const { container } = render(<Markdown text={text} links={makeResolver(targets)} />);
  expect(container.querySelector("a")).toBeNull();
  expect(container.querySelectorAll("code").length).toBe(2);
  cleanup();
  const plain = render(<Markdown text="[[Решения]]" />);
  expect(plain.container.querySelector("a")).toBeNull();
  expect(plain.container.textContent).toContain("[[Решения]]");
});

test("санитизация не ослаблена: скрипт в подписи вырезан", () => {
  const { container } = render(
    <Markdown text={"[[Решения|<script>window.hacked=2</script><img src=x onerror=alert(1)>]]"} links={makeResolver(targets)} />,
  );
  expect(container.querySelector("script")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("[onerror]")).toBeNull();
});

test("Markdown: attachment: → адрес файла, видео — проигрыватель, варианты — карточки с выбором", async () => {
  const { render, screen } = await import("@testing-library/react");
  const { default: userEvent } = await import("@testing-library/user-event");
  const chosen: number[] = [];
  const text = "## Варианты\n### Вариант A · Фото\n![A](attachment:a.png)\n\n### Вариант B · Видео ✓ выбран\n![B](attachment:b.mp4)\n";
  const { container } = render(
    <Markdown text={text} files={(n) => `/f/${n}`} onChooseVariant={(i) => chosen.push(i)} />,
  );
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/f/a.png");
  expect(container.querySelector("video")?.getAttribute("src")).toBe("/f/b.mp4");
  expect(container.querySelectorAll("[data-slot=variant]")).toHaveLength(2);
  expect(container.querySelector("[data-chosen=true] h4")?.textContent).toContain("Вариант B");
  await userEvent.click(screen.getByRole("button", { name: "Выбрать" }));
  expect(chosen).toEqual([0]);
});
