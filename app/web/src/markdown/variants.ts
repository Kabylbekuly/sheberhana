/**
 * Раздел «Варианты» в тексте задачи: несколько вариантов решения (скриншот, видео, код, текст, ссылка),
 * один отмечен «✓ выбран». Хранится обычным Markdown — исполнитель читает его прямо в файле задачи:
 *
 *     ## Варианты
 *     ### Вариант A · Фото ✓ выбран
 *     ![Вариант A](attachment:shot.png)
 *
 *     ### Вариант B · Код
 *     ```tsx
 *     …
 *     ```
 */

export const VARIANTS_TITLE = "Варианты";
export const CHOSEN_MARK = "✓ выбран";

export type VariantKind = "media" | "code" | "text" | "link";

export const VARIANT_KIND_LABEL: Record<VariantKind, string> = {
  media: "Фото / видео",
  code: "Код",
  text: "Текст",
  link: "Ссылка",
};

export interface NewVariant {
  kind: VariantKind;
  /** Своё имя варианта; пусто — «Вариант A/B/…». */
  title?: string;
  /** Имена вложений (для фото/видео). */
  files?: string[];
  /** Код, текст или адрес ссылки. */
  content?: string;
  /** Язык подсветки кода. */
  lang?: string;
  /** Отметить выбранным (с остальных отметка снимается). */
  chosen?: boolean;
  /** Короткое пояснение под заголовком. */
  note?: string;
}

const SECTION = /^##\s+Варианты\s*$/;
const H2 = /^##\s/;
const H3 = /^###\s/;
/** Перед этими разделами встаёт новый раздел «Варианты». */
const BEFORE = [/^##\s+Критерии/, /^##\s+Как проверить/, /^##\s+Итог/];

interface Section {
  /** Строка заголовка `## Варианты`. */
  start: number;
  /** Первая строка после раздела. */
  end: number;
}

function findSection(lines: string[]): Section | null {
  const start = lines.findIndex((l) => SECTION.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !H2.test(lines[end] as string)) end++;
  return { start, end };
}

/** Буква варианта по номеру: 0 → A, 25 → Z, 26 → AA. */
function letter(i: number): string {
  let s = "";
  let n = i;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

const fence = (text: string): string => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(longest + 1);
};

/** Тело варианта в Markdown. */
function variantBody(v: NewVariant, name: string): string[] {
  const out: string[] = [];
  if (v.note?.trim()) out.push(v.note.trim(), "");
  const content = (v.content ?? "").replace(/\s+$/, "");
  switch (v.kind) {
    case "media":
      for (const f of v.files ?? []) out.push(`![${name}](attachment:${f})`, "");
      break;
    case "code": {
      const f = fence(content);
      out.push(`${f}${(v.lang ?? "").trim()}`, content, f, "");
      break;
    }
    case "text":
      if (content) out.push(content, "");
      break;
    case "link":
      if (content) out.push(`<${content.trim()}>`, "");
      break;
  }
  return out;
}

/** Без отметки «выбран» в заголовке варианта. */
const unmark = (line: string): string => line.replace(/\s*✓\s*выбран\s*$/, "");

/** Добавляет вариант в раздел «Варианты» (раздела нет — создаёт его перед «Критериями готовности»). */
export function addVariant(body: string, v: NewVariant): string {
  const lines = body.split("\n");
  let sec = findSection(lines);
  if (!sec) {
    let at = lines.findIndex((l) => BEFORE.some((re) => re.test(l)));
    if (at < 0) at = lines.length;
    const head = lines.slice(0, at);
    while (head.length && head[head.length - 1]?.trim() === "") head.pop();
    const block = [`## ${VARIANTS_TITLE}`, "<!-- Варианты на выбор: исполнитель делает вариант с пометкой «✓ выбран». -->", ""];
    const tail = lines.slice(at);
    const next = [...head, ...(head.length ? [""] : []), ...block, ...tail];
    lines.splice(0, lines.length, ...next);
    sec = findSection(lines) as Section;
  }
  const count = lines.slice(sec.start + 1, sec.end).filter((l) => H3.test(l)).length;
  const auto = `Вариант ${letter(count)}`;
  const name = v.title?.trim() || auto;
  const label = `${name} · ${VARIANT_KIND_LABEL[v.kind]}`;
  if (v.chosen) {
    for (let i = sec.start + 1; i < sec.end; i++) if (H3.test(lines[i] as string)) lines[i] = unmark(lines[i] as string);
  }
  const block = [`### ${label}${v.chosen ? ` ${CHOSEN_MARK}` : ""}`, ...variantBody(v, name)];
  // в конец раздела, перед пустыми строками перед следующим разделом
  let at = sec.end;
  while (at > sec.start + 1 && lines[at - 1]?.trim() === "") at--;
  const before = lines.slice(0, at);
  const after = lines.slice(sec.end);
  if (block[block.length - 1] !== "") block.push("");
  if (after.length === 0) block.pop();
  return [...before, "", ...block, ...after].join("\n");
}

/** Отмечает вариант `index` (по порядку в разделе) выбранным; повторный выбор того же — снимает отметку. */
export function chooseVariant(body: string, index: number): string {
  const lines = body.split("\n");
  const sec = findSection(lines);
  if (!sec) return body;
  let n = -1;
  for (let i = sec.start + 1; i < sec.end; i++) {
    const line = lines[i] as string;
    if (!H3.test(line)) continue;
    n++;
    const was = unmark(line) !== line;
    lines[i] = n === index && !was ? `${unmark(line)} ${CHOSEN_MARK}` : unmark(line);
  }
  return lines.join("\n");
}

/** Заголовок варианта отмечен как выбранный. */
export const isChosenTitle = (text: string): boolean => /✓\s*выбран\s*$/.test(text.trim());
