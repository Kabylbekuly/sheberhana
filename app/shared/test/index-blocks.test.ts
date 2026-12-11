// index.ts сливается встроенным git union (.gitattributes). Если два блока, дописанные
// параллельно, начинаются одинаковой строкой `export {`, union оставляет её одну и второй
// блок теряет начало (30.11: AUTOMATIONS + MCP_PERMISSIONS). Поэтому каждый блок начинается
// уникальной меткой своего модуля: `// ── ./имя.ts`. Тест держит это правило.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INDEX_URL = new URL("../src/index.ts", import.meta.url);

const PART_URLS = ["a", "b", "c", "d"].map((n) => new URL(`../src/index-${n}.ts`, import.meta.url));

const LABEL_RE = /^\/\/ ── (\.\/[\w.-]+\.ts)$/;
const EXPORT_START_RE = /^export (type )?(\{|\*)/;
const FROM_RE = /\bfrom "([^"]+)";\s*$/;

/** Ошибки разметки index.ts; пустой список — файл размечен верно. */
function checkIndexBlocks(text: string): string[] {
  const errors: string[] = [];
  const lines = text.split("\n");
  const seen = new Map<string, number>();
  let current: string | null = null; // модуль метки, под которой стоим
  let needExport = false; // после метки сразу должен идти export
  let statement = null as { start: number } | null;

  for (const [i, raw] of lines.entries()) {
    const n = i + 1;
    const line = raw.trimEnd();
    if (statement) {
      const from = FROM_RE.exec(line);
      if (from) {
        if (from[1] !== current) {
          errors.push(`строка ${statement.start}: export из ${from[1]} стоит под меткой ${current ?? "(нет метки)"}`);
        }
        statement = null;
      }
      continue;
    }
    const label = LABEL_RE.exec(line);
    if (label) {
      if (needExport) errors.push(`строка ${n}: метка ${current} без export после неё`);
      const prev = seen.get(label[1]);
      if (prev !== undefined) errors.push(`строка ${n}: метка ${label[1]} повторяется (первая — строка ${prev})`);
      else seen.set(label[1], n);
      current = label[1];
      needExport = true;
      continue;
    }
    if (EXPORT_START_RE.test(line)) {
      needExport = false;
      const from = FROM_RE.exec(line);
      if (from) {
        if (from[1] !== current) {
          errors.push(`строка ${n}: export из ${from[1]} стоит под меткой ${current ?? "(нет метки)"}`);
        }
      } else {
        statement = { start: n };
      }
      continue;
    }
    if (line === "") continue;
    if (line.startsWith("//")) {
      if (needExport) errors.push(`строка ${n}: после метки ${current} не export`);
      continue;
    }
    // Свои значения (export const APP_NAME) — только в шапке, до первой метки.
    if (current === null && /^export (const|function) /.test(line)) continue;
    errors.push(`строка ${n}: «${line}» вне блока export — нет начала блока или метки`);
  }

  if (statement) errors.push(`строка ${statement.start}: export без from до конца файла`);
  if (needExport) errors.push(`метка ${current} в конце файла без export`);
  return errors;
}

test("index.ts: каждый блок экспорта стоит под уникальной меткой своего модуля", () => {
  let labels = 0;
  for (const url of [INDEX_URL, ...PART_URLS]) {
    const text = readFileSync(url, "utf8");
    assert.deepEqual(checkIndexBlocks(text), [], url.pathname);
    labels += text.split("\n").filter((l) => LABEL_RE.test(l)).length;
  }
  assert.ok(labels >= 30, `меток ${labels}`);
});

test("index.ts импортируется без ошибки", async () => {
  const mod = (await import(INDEX_URL.href)) as Record<string, unknown>;
  assert.equal(mod.APP_NAME, "sheberhana");
  assert.ok(mod.TaskSchema && mod.AutomationSchema && mod.McpKeySchema && mod.RunStepSchema);
});

test("проверка ловит блок без метки, чужую метку, повтор метки и потерянное начало блока", () => {
  const good = ['export const APP_NAME = "x";', "// ── ./a.ts", "export {", "  A,", '} from "./a.ts";', 'export type { AT } from "./a.ts";', ""].join("\n");
  assert.deepEqual(checkIndexBlocks(good), []);

  const noLabel = good + ['export {', "  B,", '} from "./b.ts";', ""].join("\n");
  assert.match(checkIndexBlocks(noLabel).join("\n"), /\.\/b\.ts стоит под меткой \.\/a\.ts/);

  const wrongLabel = good + ["// ── ./c.ts", 'export { B } from "./b.ts";', ""].join("\n");
  assert.match(checkIndexBlocks(wrongLabel).join("\n"), /\.\/b\.ts стоит под меткой \.\/c\.ts/);

  const dupLabel = good + ["// ── ./a.ts", 'export { A2 } from "./a.ts";', ""].join("\n");
  assert.match(checkIndexBlocks(dupLabel).join("\n"), /метка \.\/a\.ts повторяется/);

  const lostStart = good + ["// ── ./b.ts", "  B,", '} from "./b.ts";', ""].join("\n");
  assert.match(checkIndexBlocks(lostStart).join("\n"), /«  B,» вне блока export/);

  const headless = ['export { A } from "./a.ts";', ""].join("\n");
  assert.match(checkIndexBlocks(headless).join("\n"), /под меткой \(нет метки\)/);

  const emptyLabel = good + ["// ── ./b.ts", ""].join("\n");
  assert.match(checkIndexBlocks(emptyLabel).join("\n"), /без export/);
});

/** git merge-file --union: base + две ветки, каждая дописала свой блок в конец. */
function unionMerge(base: string, ours: string, theirs: string): string {
  const dir = mkdtempSync(join(tmpdir(), "sheberhana-union-"));
  try {
    const files = { base: join(dir, "base"), ours: join(dir, "ours"), theirs: join(dir, "theirs") };
    writeFileSync(files.base, base);
    writeFileSync(files.ours, ours);
    writeFileSync(files.theirs, theirs);
    return execFileSync("git", ["merge-file", "-p", "--union", files.ours, files.base, files.theirs], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("union двух дописанных блоков: без меток ломается, с метками сохраняет оба блока", () => {
  const base = ["// ── ./a.ts", "export {", "  A,", '} from "./a.ts";', ""].join("\n");
  const block = (m: string, label: boolean) =>
    [...(label ? [`// ── ./${m}.ts`] : []), "export {", `  ${m.toUpperCase()}1,`, `  ${m.toUpperCase()}2,`, `} from "./${m}.ts";`, ""].join("\n");

  const bare = unionMerge(base, base + block("b", false), base + block("c", false));
  assert.notDeepEqual(checkIndexBlocks(bare), [], `union без меток неожиданно цел:\n${bare}`);

  const labeled = unionMerge(base, base + block("b", true), base + block("c", true));
  assert.deepEqual(checkIndexBlocks(labeled), [], labeled);
  assert.equal(labeled.split("\n").filter((l) => l === "export {").length, 3, labeled);
});
