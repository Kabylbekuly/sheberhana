// Формат номера, даты и разделов CHANGELOG.md для релиза версии дорожной карты.

const HEADER_STUB = "# Список изменений";
const UNRELEASED = "Не выпущено";

/** Номер релиза по правилу ROADMAP: ключ X.Y → X.Y.0, прочие ключи (X.Y.Z и др.) → как есть. */
export function releaseNumber(key: string): string {
  return /^\d+\.\d+$/.test(key) ? `${key}.0` : key;
}

/** Тег релиза по правилу ROADMAP: ключ X.Y → vX.Y.0, прочие ключи (X.Y.Z и др.) → v<ключ>. */
export function releaseTagName(key: string): string {
  return `v${releaseNumber(key)}`;
}

/** Дата для заголовка раздела CHANGELOG.md: `YYYY-MM-DD[ …]` → `ДД.ММ.ГГГГ`; иной формат возвращается как есть. */
export function changelogDate(time: string): string {
  const trimmed = time.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[\sT])/.exec(trimmed);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : trimmed;
}

/** Ключ раздела — текст заголовка `## ...` до « — » (номер версии или «Не выпущено»). */
function sectionKey(heading: string): string {
  return heading.replace(/^##\s+/, "").split(/\s+—\s+/)[0]!.trim();
}

function trimTrailingBlankLines(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
  return out;
}

/**
 * Вставляет раздел версии в текст CHANGELOG.md:
 * - пустой или отсутствующий файл получает шапку `# Список изменений` и раздел;
 * - раздел с тем же номером (текст заголовка до « — ») заменяется на месте;
 * - иначе новый раздел встаёт после блока `## Не выпущено`, а без него — сразу под шапку, перед первым `## `;
 * - разделы разделяются одной пустой строкой, в конце один перевод строки; повторная вставка идемпотентна.
 */
export function insertChangelogSection(existing: string | null, section: string): string {
  const cleanSection = section.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\n+$/, "");
  const sectionLines = cleanSection.split("\n");
  if (!sectionLines[0]!.startsWith("## ") || sectionLines.slice(1).some((line) => line.startsWith("## "))) {
    // иначе разбор файла поделит раздел на части, и повторная вставка оставит хвост-дубликат
    throw new Error("Раздел CHANGELOG.md должен начинаться заголовком «## » и не содержать других строк «## »");
  }
  const text = existing === null || existing.trim() === "" ? HEADER_STUB : existing.replace(/\r\n/g, "\n");
  const lines = text.replace(/\n+$/, "").split("\n");
  const starts = lines.flatMap((line, i) => (line.startsWith("## ") ? [i] : []));
  const headEnd = starts[0] ?? lines.length;
  const head = trimTrailingBlankLines(lines.slice(0, headEnd)).join("\n");

  const blocks = starts.map((start, idx) => {
    const end = starts[idx + 1] ?? lines.length;
    return {
      key: sectionKey(lines[start]!),
      text: trimTrailingBlankLines(lines.slice(start, end)).join("\n"),
    };
  });

  const key = sectionKey(cleanSection.split("\n")[0]!);
  const existingIdx = blocks.findIndex((b) => b.key === key);
  if (existingIdx !== -1) {
    // все блоки с тем же номером уходят, на месте первого встаёт один новый — дубликаты в файле не переживают вставку
    const rest = blocks.filter((b, i) => i <= existingIdx || b.key !== key);
    rest[existingIdx] = { key, text: cleanSection };
    blocks.splice(0, blocks.length, ...rest);
  } else {
    const unreleasedIdx = blocks.findIndex((b) => b.key === UNRELEASED);
    const insertAt = unreleasedIdx !== -1 ? unreleasedIdx + 1 : 0;
    blocks.splice(insertAt, 0, { key, text: cleanSection });
  }

  const parts = head ? [head, ...blocks.map((b) => b.text)] : blocks.map((b) => b.text);
  return parts.join("\n\n") + "\n";
}
