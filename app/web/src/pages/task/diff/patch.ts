/** Кусок патча одного файла: всё от строки `diff --git …` до следующей такой же. */
export interface PatchChunk {
  path: string;
  oldPath?: string;
  lines: string[];
}

export type LineKind = "add" | "del" | "hunk" | "meta" | "ctx";

const HEADER = "diff --git ";

function unquote(p: string): string {
  const s = p.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return s;
}

function stripPrefix(p: string): string {
  const s = unquote(p);
  return s.startsWith("a/") || s.startsWith("b/") ? s.slice(2) : s;
}

/** Пути из строки `diff --git a/X b/Y` (для путей без пробелов и для одинаковых путей с пробелами). */
function headerPaths(line: string): { a: string; b: string } {
  const rest = line.slice(HEADER.length);
  const quoted = rest.match(/^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/);
  if (quoted) return { a: stripPrefix(quoted[1]!), b: stripPrefix(quoted[2]!) };
  // пути с пробелами: «a/<p> b/<p>» с одинаковыми половинами
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    return { a: stripPrefix(a), b: stripPrefix(b) };
  }
  return { a: stripPrefix(rest), b: stripPrefix(rest) };
}

function chunkOf(lines: string[]): PatchChunk {
  const head = headerPaths(lines[0]!);
  let path = head.b;
  let oldPath: string | undefined = head.a;
  for (const l of lines) {
    if (l.startsWith("@@")) break;
    if (l.startsWith("rename to ")) path = unquote(l.slice("rename to ".length));
    else if (l.startsWith("rename from ")) oldPath = unquote(l.slice("rename from ".length));
    else if (l.startsWith("+++ ") && !l.startsWith("+++ /dev/null")) path = stripPrefix(l.slice(4).replace(/\t.*$/, ""));
    else if (l.startsWith("--- ") && !l.startsWith("--- /dev/null")) oldPath = stripPrefix(l.slice(4).replace(/\t.*$/, ""));
  }
  return oldPath !== undefined && oldPath !== path ? { path, oldPath, lines } : { path, lines };
}

/** Разбить общий патч на файлы по строкам `diff --git …`; то, что до первой такой строки, отбрасывается. */
export function splitPatch(patch: string): PatchChunk[] {
  if (!patch) return [];
  const all = patch.split("\n");
  if (all.at(-1) === "") all.pop();
  const out: PatchChunk[] = [];
  let cur: string[] | null = null;
  for (const l of all) {
    if (l.startsWith(HEADER)) {
      if (cur) out.push(chunkOf(cur));
      cur = [l];
    } else if (cur) {
      cur.push(l);
    }
  }
  if (cur) out.push(chunkOf(cur));
  return out;
}

/** Виды строк куска: до первого `@@` — заголовок файла (meta), дальше — по первому символу. */
export function lineKinds(lines: string[]): LineKind[] {
  let inHunk = false;
  return lines.map((l) => {
    if (l.startsWith("@@")) {
      inHunk = true;
      return "hunk";
    }
    if (!inHunk) return "meta";
    if (l.startsWith("+")) return "add";
    if (l.startsWith("-")) return "del";
    if (l.startsWith(" ") || l === "") return "ctx";
    return "meta"; // «\ No newline at end of file» и т. п.
  });
}

/** Номера строки в старой и новой версии файла. */
export interface LineNo {
  old?: number;
  new?: number;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Номера строк по заголовкам `@@ -a,b +c,d @@`: контекст — оба номера, `add` — только new, `del` — только old,
 * прочее — ничего. После заголовка, который не разобрать (слияние с `@@@`), номеров нет до следующего ханка.
 */
export function lineNumbers(lines: string[], kinds: LineKind[]): LineNo[] {
  let o = 0;
  let n = 0;
  let known = false;
  return lines.map((l, i): LineNo => {
    const kind = kinds[i];
    if (kind === "hunk") {
      const m = HUNK.exec(l);
      known = m !== null;
      if (m) {
        o = Number(m[1]);
        n = Number(m[2]);
      }
      return {};
    }
    if (!known) return {};
    if (kind === "ctx") return { old: o++, new: n++ };
    if (kind === "add") return { new: n++ };
    if (kind === "del") return { old: o++ };
    return {};
  });
}
