import fs from "node:fs";
import path from "node:path";
import { WORKFLOW_PATH } from "@sheberhana/shared";
import type { Workflow } from "@sheberhana/shared";
import { git, sh } from "../git/exec.ts";
import { SETUP_TIMEOUT_MS } from "../git/worktree.ts";

// Правила процесса в репозитории — `.sheberhana/WORKFLOW.md`: front matter (подмножество YAML под четыре ключа) и текст.
// Читается из главной ветки (git show), а не из рабочей копии: агент не ослабит правила в своей ветке.
// Нет файла — null, всё работает как раньше.

export { WORKFLOW_PATH };

export interface ParsedWorkflow {
  workflow: Workflow;
  errors: string[];
  /**
   * Файл не разобран (незакрытый front matter или незакрытая кавычка): правила не действуют,
   * loadWorkflow бросает — отказ, а не пустые или обрезанные правила.
   */
  fatal?: true;
}

const HOOK_KEYS = ["before_run", "after_done"] as const;
type HookKey = (typeof HOOK_KEYS)[number];

export function emptyWorkflow(): Workflow {
  return { done: [], protected: [], hooks: { before_run: "", after_done: "" }, text: "" };
}

/**
 * Скаляр: "…" (с \" и \\), '…' ('' — кавычка) или голое значение до « #».
 * Незакрытая кавычка — null: обрезанный кусок не становится ни командой хука, ни пунктом списка.
 */
function scalar(raw: string, where: string, errors: string[]): string | null {
  const s = raw.trim();
  if (s.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(s);
    if (!m) {
      errors.push(`${where}: не закрыта двойная кавычка`);
      return null;
    }
    return m[1]!.replace(/\\(.)/g, (_x, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  }
  if (s.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(s);
    if (!m) {
      errors.push(`${where}: не закрыта одинарная кавычка`);
      return null;
    }
    return m[1]!.replace(/''/g, "'");
  }
  const hash = s.search(/(^|\s)#/);
  return (hash >= 0 ? s.slice(0, hash) : s).trim();
}

/** Список в строку: `[]` или `[a, "b"]`. Пункт с незакрытой кавычкой — null вместо пункта. */
function inlineList(raw: string, where: string, errors: string[]): (string | null)[] | null {
  // комментарий « #» срезается только вне кавычек: `["docs #1"]` — один пункт «docs #1»
  const s = stripComment(raw).trim();
  if (!s.startsWith("[")) return null;
  if (!s.endsWith("]")) {
    errors.push(`${where}: не закрыта скобка «]»`);
    return [];
  }
  const inner = s.slice(1, -1).trim();
  if (inner === "") return [];
  return splitList(inner).map((x) => scalar(x, where, errors)).filter((x) => x !== "");
}

/** Срезать комментарий « #…» вне кавычек (внутри "…" и '…' решётка — часть значения). */
function stripComment(raw: string): string {
  let q: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (q === '"' && c === "\\") {
      i++;
      continue;
    }
    if (q === null && (c === '"' || c === "'")) q = c;
    else if (q !== null && c === q) q = null;
    else if (q === null && c === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) return raw.slice(0, i);
  }
  return raw;
}

/** Пункты inline-списка по запятым вне кавычек: ["a,b", c] → «"a,b"», «c». */
function splitList(inner: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (q === '"' && c === "\\" && i + 1 < inner.length) {
      cur += c + inner[++i];
      continue;
    }
    if (q === "'" && c === "'" && inner[i + 1] === "'") {
      cur += "''";
      i++;
      continue;
    }
    if (q === null && (c === '"' || c === "'") && cur.trim() === "") q = c;
    else if (q !== null && c === q) q = null;
    if (q === null && c === ",") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * Разбор WORKFLOW.md. Свой парсер, без зависимости: ключи done и protected — списки «- пункт», hooks — вложенные
 * before_run/after_done строками. Неизвестное и неразобранное — в errors с номером строки; остальное действует.
 */
export function parseWorkflow(source: string): ParsedWorkflow {
  const wf = emptyWorkflow();
  const errors: string[] = [];
  const lines = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") {
    wf.text = lines.join("\n").trim();
    return { workflow: wf, errors };
  }
  const close = lines.findIndex((l, k) => k > 0 && l.trim() === "---");
  if (close < 0) {
    errors.push("front matter не закрыт строкой «---» — правила не прочитаны");
    return { workflow: wf, errors, fatal: true };
  }
  wf.text = lines.slice(close + 1).join("\n").trim();

  let section: "done" | "protected" | "hooks" | null = null;
  let quoteError = false;
  // ошибка, из-за которой защита могла пропасть молча (опечатка в ключе, нечитаемый пункт protected) — отказ разбора
  let broken = false;
  const seen = new Set<string>();
  for (let i = 1; i < close; i++) {
    const n = i + 1;
    const line = lines[i]!;
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (/\t/.test(line.match(/^\s*/)![0])) {
      errors.push(`строка ${n}: табуляция в отступе — нужны пробелы`);
      continue;
    }
    const indent = line.match(/^ */)![0].length;
    const body = line.trim();

    if (indent === 0) {
      const m = /^([A-Za-z_][\w-]*):(.*)$/.exec(body);
      if (!m) {
        errors.push(`строка ${n}: ожидался ключ «имя:» — «${body}»`);
        section = null;
        continue;
      }
      const key = m[1]!;
      const rest = m[2]!;
      if (key !== "done" && key !== "protected" && key !== "hooks") {
        // опечатка («protectd:») молча выключила бы защищённые пути под ней — отказ разбора
        errors.push(`строка ${n}: неизвестный ключ «${key}» (есть done, protected, hooks)`);
        broken = true;
        section = null;
        continue;
      }
      if (seen.has(key)) errors.push(`строка ${n}: ключ «${key}» повторяется — берётся последний`);
      seen.add(key);
      section = key;
      const value = stripComment(rest).trim();
      if (key === "hooks") {
        wf.hooks = { before_run: "", after_done: "" };
        if (value !== "" && value !== "{}") errors.push(`строка ${n}: hooks — вложенные ключи before_run/after_done на следующих строках`);
        continue;
      }
      wf[key] = [];
      if (value === "") continue;
      const list = inlineList(value, `строка ${n}`, errors);
      if (list === null) errors.push(`строка ${n}: ${key} — список: пункты «- …» на следующих строках или [а, б]`);
      else for (const item of list) addItem(key, item, n);
      continue;
    }

    if (section === null) {
      errors.push(`строка ${n}: строка с отступом вне ключа`);
      continue;
    }
    if (section === "hooks") {
      const m = /^([A-Za-z_][\w-]*):(.*)$/.exec(body);
      if (!m) {
        errors.push(`строка ${n}: в hooks ожидалось «before_run: команда» или «after_done: команда»`);
        continue;
      }
      if (!(HOOK_KEYS as readonly string[]).includes(m[1]!)) {
        errors.push(`строка ${n}: неизвестный хук «${m[1]}» (есть before_run, after_done)`);
        continue;
      }
      const command = scalar(m[2]!, `строка ${n}`, errors);
      if (command === null) quoteError = true;
      else wf.hooks[m[1] as HookKey] = command;
      continue;
    }
    if (!body.startsWith("- ") && body !== "-") {
      // «* .env» или «-.env» — пункт не прочитан; в protected это снятая защита, поэтому отказ разбора
      errors.push(`строка ${n}: в ${section} ожидался пункт «- …»`);
      if (section === "protected") broken = true;
      continue;
    }
    addItem(section, scalar(body.slice(1), `строка ${n}`, errors), n);
  }
  // незакрытая кавычка — отказ разбора: обрезанная команда хука или пункт не должны действовать
  return quoteError || broken ? { workflow: wf, errors, fatal: true } : { workflow: wf, errors };

  function addItem(key: "done" | "protected", item: string | null, n: number): void {
    if (item === null) {
      quoteError = true;
      return;
    }
    if (item === "") return;
    if (key === "done") {
      wf.done.push(item);
      return;
    }
    const p = normPath(item);
    // «/», «./» и т. п. — защищать нечего; молча отбросить нельзя: защита пропала бы без следа
    if (p === "") errors.push(`строка ${n}: protected — путь «${item}» пуст после нормализации, пункт не действует`);
    else wf.protected.push(p);
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^$()|[\]{}\\]/g, "\\$&");
}

function normPath(p: string): string {
  return p.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

/**
 * Имя главной ветки для git-аргумента. Пусто — main. Начинается с «-» (станет опцией git), содержит пробел,
 * управляющий символ, «:» или «..» — Error: правила не должны молча отключаться из-за странного main_branch.
 */
export function safeBranch(mainBranch: string): string {
  const branch = mainBranch.trim() || "main";
  if (branch.startsWith("-") || /[\s\x00-\x1f\x7f:~^?*[\\]|\.\./.test(branch)) {
    throw new Error(`недопустимое имя главной ветки «${branch}»`);
  }
  return branch;
}

const GIT_TIMEOUT_MS = 60_000;

/**
 * Файл правил из главной ветки (`git show <main>:.sheberhana/WORKFLOW.md`). Нет ветки или файла в ней — null.
 * Любой другой сбой git (не репозиторий, блокировка, порча) — Error: правила не должны молча отключаться.
 */
export async function readWorkflowSource(repo: string, mainBranch: string): Promise<string | null> {
  const branch = safeBranch(mainBranch);
  const fail = (what: string, r: { code: number; stderr: string }) =>
    new Error(`${what}: ${r.stderr.trim() || `код ${r.code}`}`);
  // git запускается и папка — репозиторий: иначе любой сбой ниже мог бы выглядеть как «ветки нет»
  const dir = await git(repo, ["rev-parse", "--git-dir"]);
  if (dir.code !== 0) throw fail(`git rev-parse ${branch} (--git-dir)`, dir);
  // --verify --quiet: нет такой ветки — код 1 без вывода; прочие сбои git — код 128 с текстом.
  // Через spawn с пределом: сбой запуска (ENOENT) там даёт код 1, но с текстом ошибки, предел — timedOut;
  // execFile без предела код 1 подставлял и при сбое запуска, и всегда заполнял stderr.
  const ref = await git(repo, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], { timeoutMs: GIT_TIMEOUT_MS });
  if (ref.code === 1 && !ref.timedOut && !ref.aborted && ref.stdout.trim() === "" && ref.stderr.trim() === "") return null;
  if (ref.code !== 0) throw fail(`git rev-parse ${branch}`, ref.timedOut ? { code: ref.code, stderr: "не уложился в предел" } : ref);
  const commit = ref.stdout.trim();
  const ls = await git(repo, ["ls-tree", "-z", "--name-only", commit, "--", WORKFLOW_PATH]);
  if (ls.code !== 0) throw fail(`git ls-tree ${branch}`, ls);
  if (ls.stdout.split("\0").every((s) => s !== WORKFLOW_PATH)) return null;
  const r = await git(repo, ["cat-file", "blob", `${commit}:${WORKFLOW_PATH}`]);
  if (r.code !== 0) throw fail(`git cat-file ${branch}:${WORKFLOW_PATH}`, r);
  return r.stdout;
}

/**
 * Разобранные правила главной ветки; файла нет — null (прежнее поведение).
 * Сбой чтения или неразобранный файл (незакрытый front matter) — Error: закрытие отказывает, before_run ставит паузу.
 */
export async function loadWorkflow(repo: string, mainBranch: string): Promise<ParsedWorkflow | null> {
  const src = await readWorkflowSource(repo, mainBranch);
  if (src === null) return null;
  const parsed = parseWorkflow(src);
  if (parsed.fatal) throw new Error(`${WORKFLOW_PATH} в ${mainBranch.trim() || "main"} не разобран: ${parsed.errors.join("; ")}`);
  return parsed;
}

/** Есть ли в правилах что-то действующее (пустой файл ничего не меняет). */
export function workflowActive(wf: Workflow): boolean {
  return wf.done.length > 0 || wf.protected.length > 0 || wf.hooks.before_run.trim() !== "" ||
    wf.hooks.after_done.trim() !== "" || wf.text.trim() !== "";
}

/**
 * Изменённые файлы, попавшие под защищённые пути. Путь «dir/» или «dir» — всё внутри, файл — сам файл.
 * Шаблон со «*» — «*» означает любые символы, включая «/» («docs/*» — всё в docs); шаблон без «/»
 * сопоставляется и с именем файла в любой папке: «*.env» ловит config/prod.env, «.env*» — .env.local.
 */
export function protectedHits(changed: readonly string[], protectedPaths: readonly string[]): string[] {
  // без учёта регистра: на macOS и Windows «.GitHub/» — та же папка, что «.github/»
  const rules = protectedPaths.map((p) => normPath(p).toLowerCase()).filter((p) => p !== "");
  const match = (file: string, r: string): boolean => {
    if (!r.includes("*")) {
      return file === r || file.startsWith(r.endsWith("/") ? r : r + "/") || (r.endsWith("/") && file === r.slice(0, -1));
    }
    const glob = r.replace(/\/+$/, "");
    const re = new RegExp("^" + glob.split("*").map(escapeRe).join(".*") + "(/.*)?$");
    if (re.test(file)) return true;
    return !glob.includes("/") && re.test(file.slice(file.lastIndexOf("/") + 1));
  };
  return changed.filter((f) => {
    const file = normPath(f).toLowerCase();
    return rules.some((r) => match(file, r));
  });
}

/**
 * Файлы, изменённые в ветке относительно главной (`git diff --name-only main...HEAD`, переименование — оба пути).
 * `-z`: пути с не-ASCII и спецсимволами приходят как есть, без кавычек и \-экранирования core.quotePath.
 */
export async function changedFiles(cwd: string, mainBranch: string): Promise<string[]> {
  const branch = safeBranch(mainBranch);
  const r = await git(cwd, ["diff", "--name-only", "--no-renames", "-z", `${branch}...HEAD`, "--"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `git diff ${branch}...HEAD: код ${r.code}`);
  return r.stdout.split("\0").filter((s) => s !== "");
}

export interface HookResult {
  ok: boolean;
  output: string;
}

/** Хук в рабочей копии с тем же пределом, что у setup; пустая команда — ok без запуска. */
export async function runHook(
  cwd: string,
  command: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<HookResult> {
  if (command.trim() === "") return { ok: true, output: "" };
  const limit = opts.timeoutMs ?? SETUP_TIMEOUT_MS;
  const r = await sh(cwd, command, { timeoutMs: limit, ...(opts.signal ? { signal: opts.signal } : {}) });
  const output = (r.stdout + (r.stderr ? (r.stdout ? "\n" : "") + r.stderr : "")).trim();
  if (r.timedOut) return { ok: false, output: `не уложился в ${Math.round(limit / 1000)} с${output ? "\n" + output : ""}` };
  if (r.aborted) return { ok: false, output: "остановлен" };
  return { ok: r.code === 0, output: r.code === 0 ? output : output || `код ${r.code}` };
}

/**
 * Хук before_run из WORKFLOW.md главной ветки в рабочей копии `wt`. Нет файла или хука — null.
 * Иначе — итог, запись для журнала и причина паузы при ошибке. Не бросает: сбой чтения правил или запуска —
 * своя причина паузы, а не общая «не удалось создать worktree» из prepareWorktree.
 */
export async function beforeRunHook(
  repo: string,
  wt: string,
  mainBranch: string,
  signal?: AbortSignal,
  load: typeof loadWorkflow = loadWorkflow,
): Promise<{ ok: boolean; note: string; hold: string } | null> {
  let command: string;
  let h: HookResult;
  const t0 = Date.now();
  try {
    command = (await load(repo, mainBranch))?.workflow.hooks.before_run.trim() ?? "";
    if (command === "") return null;
    h = await runHook(wt, command, signal ? { signal } : {});
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      note: `хук before_run (${WORKFLOW_PATH}) не запущен: ${why}`,
      hold: `не удалось прочитать правила ${WORKFLOW_PATH} или запустить хук before_run — агент не запускался: ${why}`,
    };
  }
  const tail = hookTail(h.output);
  if (h.ok) return { ok: true, note: `хук before_run (${WORKFLOW_PATH}) прошёл за ${Math.round((Date.now() - t0) / 1000)} с`, hold: "" };
  return {
    ok: false,
    note: `хук before_run (${WORKFLOW_PATH}) не прошёл${tail ? `: ${tail}` : ""}`,
    hold: `хук before_run из ${WORKFLOW_PATH} не прошёл — агент не запускался${tail ? `: ${tail}` : ""}`,
  };
}

/** Последние строки вывода хука — для журнала. */
export function hookTail(output: string, lines = 5, max = 500): string {
  const t = output.split("\n").map((l) => l.trim()).filter(Boolean).slice(-lines).join(" | ");
  return t.length > max ? t.slice(-max) : t;
}

/** Раздел «Правила проекта» в задание агента; правил нет — пусто. */
export function workflowPromptBlock(wf: Workflow): string {
  const out: string[] = [];
  if (wf.text.trim() !== "") out.push(wf.text.trim());
  if (wf.protected.length > 0) {
    out.push(`Защищённые пути — не меняй их, даже если они в scope (иначе done откажет): ${wf.protected.join(", ")}`);
  }
  if (wf.done.length > 0) {
    out.push(`Определение готовности — пункты уже в «Критерии готовности» файла задачи, отметь каждый [x]: ${wf.done.join("; ")}`);
  }
  if (out.length === 0) return "";
  return [`Правила проекта (${WORKFLOW_PATH} из главной ветки):`, ...out].join("\n");
}

// ---------- черновик для мастера подключения ----------

const KEY_FILE_RE = /^(\.env(\..+)?|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)|.*(secret|credential|token).*)$/i;
const KEY_FILE_SKIP = /\.(md|txt|example|sample|template|dist)$/i;

/** Файлы с ключами в корне и на один уровень ниже (только имена, содержимое не читается). */
function keyFiles(root: string): string[] {
  const out: string[] = [];
  const scan = (dir: string, rel: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      // имя с переводом строки и другими управляющими символами в строку черновика не уложить — пропуск
      if (e.name === ".git" || e.name === "node_modules" || /[\x00-\x1f\x7f]/.test(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile() && KEY_FILE_RE.test(e.name) && !KEY_FILE_SKIP.test(e.name)) out.push(r);
      else if (e.isDirectory() && depth > 0 && !e.name.startsWith(".")) scan(path.join(dir, e.name), r, depth - 1);
    }
  };
  scan(root, "", 1);
  return out.sort().slice(0, 20);
}

/** Пункт черновика: голым, если разбор вернёт его как есть; иначе в двойных кавычках с \-экранированием. */
function draftItem(s: string): string {
  const bare = s === s.trim() && !/^["'[#]/.test(s) && !/\s#/.test(s) && !/[\x00-\x1f]/.test(s);
  if (bare) return s;
  return `"${s.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/[\x00-\x1f]/g, " ")}"`;
}

/** Черновик WORKFLOW.md по осмотру папки: команда проверки, `.github/`, файлы с ключами. */
export function draftWorkflow(root: string, opts: { check?: string } = {}): string {
  const check = (opts.check ?? "").trim();
  const done = check !== "" ? [`проверка \`${check}\` проходит`] : [];
  const prot: string[] = [];
  if (fs.existsSync(path.join(root, ".github"))) prot.push(".github/");
  prot.push(...keyFiles(root));
  const lines = ["---", "done:            # определение готовности — пункты попадают в «Критерии» каждой задачи"];
  if (done.length === 0) lines[1] = "done: []         # определение готовности — пункты попадают в «Критерии» каждой задачи";
  for (const d of done) lines.push(`  - ${draftItem(d)}`);
  lines.push(prot.length > 0 ? "protected:       # пути, которые не меняет ни один scope" : "protected: []    # пути, которые не меняет ни один scope");
  for (const p of prot) lines.push(`  - ${draftItem(p)}`);
  lines.push(
    "hooks:",
    `  before_run: ""  # команда в рабочей копии перед запуском агента`,
    `  after_done: ""  # команда после закрытия, до check`,
    "---",
    "Общие правила проекта: целиком вставляются в задание агента разделом «Правила проекта».",
  );
  return lines.join("\n") + "\n";
}
