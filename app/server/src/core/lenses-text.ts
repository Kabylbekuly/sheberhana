import {
  COMPLEXITY_ORDER,
  DEFAULT_REVIEW_LENSES,
  DEFAULT_REVIEW_LENSES_FROM,
  FindingSeveritySchema,
  formatReturnMessage,
  isDocArea,
} from "@sheberhana/shared";
import type { LensFinding, LensKey, Project, ReturnComment, Task } from "@sheberhana/shared";
import { chainComplexity, chainMiddle, chainStrictSecurity } from "./rules.ts";
import { taskSection } from "./taskfile.ts";

/** Сколько текста раздела «Известные пределы» идёт в задание линзы. */
const LIMITS_PROMPT_MAX = 3000;

// Чистые функции линз (без раннера): задание линзы, разбор находок, якоря диффа и тексты замечаний.

/** Короткие инструкции линз. */
export const LENS_INSTRUCTIONS: Record<LensKey, string> = {
  security:
    "Линза security — безопасность: секреты и токены в коде, логах и ответах; инъекции (SQL, команды оболочки, пути файлов, HTML); " +
    "проверка прав и доступа (кто может вызвать, чьи данные отдаются); небезопасные значения по умолчанию.",
  errors:
    "Линза errors — ошибки и границы: пустые данные, null/undefined, выход за границы, повторный вызов, гонки и порядок операций, " +
    "необработанные исключения и отказы промисов, ресурсы, которые не освобождаются при ошибке.",
  tests:
    "Линза tests — тесты: проверяют ли новые и изменённые тесты именно это изменение; какое новое поведение или ветка ошибки " +
    "осталось без теста; тесты, которые пройдут и при сломанном коде.",
  editor:
    "Линза editor — редактура текста документа (строки Markdown). Смотри только файлы документа, код проекта не проверяй. " +
    "Ясность и точность формулировок; факты: цифры, имена и источники не выдуманы и не противоречат задаче; тон соответствует цели и " +
    "читателю; орфография и грамматика; структура (заголовки, порядок, повторы); противоречия внутри текста.",
};

export const LENS_LABEL: Record<LensKey, string> = {
  security: "безопасность",
  errors: "ошибки",
  tests: "тесты",
  editor: "редактор",
};

/** Строже minor — задача возвращается исполнителю. */
export function isBlocking(f: Pick<LensFinding, "severity">): boolean {
  return f.severity !== "minor";
}

/**
 * Линзы для задачи: пустой список — не запускать. По умолчанию задача на доверии — линз нет (решение владельца
 * 09.12.2026); галочка «Безопасность» (strict_security) включает линзу security, если проект её не выключил
 * (review_lenses без security, пустой список — линзы выключены). Сложность задачи линзы больше не включает.
 */
export function lensesFor(
  project: Pick<Project, "review_lenses" | "review_lenses_from">,
  task: Pick<Task, "complexity" | "strict_security"> & { area?: string },
): LensKey[] {
  if (task.area && isDocArea(task.area)) return ["editor"];
  const list = project.review_lenses ?? DEFAULT_REVIEW_LENSES;
  return task.strict_security === true && list.includes("security") ? ["security"] : [];
}

/**
 * Линзы с учётом режима цепочки: промежуточное звено — без линз; у конца цепочки и большой задачи галочка
 * «Безопасность» — у любого звена под ним (линзы смотрят общий дифф стопки от основной ветки). Без цепочки — как lensesFor.
 */
export function chainLensesFor(project: Pick<Project, "review_lenses" | "review_lenses_from">, task: Task, all: Task[]): LensKey[] {
  if (chainMiddle(task, all)) return [];
  return lensesFor(project, { complexity: chainComplexity(task, all), strict_security: chainStrictSecurity(task, all), area: task.area });
}

/** Память линзы для повторного круга (core/lens-memory.ts). */
export interface LensPromptMemory {
  /** Какой это круг для линзы: 2, 3, … */
  round: number;
  /** Коммит, который смотрел прошлый круг этой линзы. */
  head: string;
  /** Прежние замечания этой линзы за все круги, как были записаны. */
  earlier: LensFinding[];
}

/** Строки задания о прошлых кругах и «Известных пределах»; первого круга без пределов — ничего. */
function memoryLines(
  br: string,
  memory: LensPromptMemory | null | undefined,
  limits: string | null | undefined,
  outside?: string | null,
): string[] {
  const out: string[] = [];
  if (memory) {
    out.push(
      `Это ${memory.round}-й круг линз по задаче. Прошлый круг смотрел коммит ${memory.head.slice(0, 12)}. Предмет проверки — только ` +
        `дифф от него: git diff ${memory.head}..${br} (общий дифф main...${br} — для контекста, не для новых претензий), и прежние замечания ниже.`,
      `Код, который прошлый круг уже видел, заново не разбирай: новые находки пиши только на строках, изменённых с прошлого круга. ` +
        `Находки строже minor на нетронутых строках понижаются до minor, если не повторяют прежнее неисправленное замечание.`,
    );
    if (memory.earlier.length > 0) {
      out.push(
        "Прежние замечания этой линзы (замечания строже minor исполнитель должен был исправить или объяснить в «Известных пределах»):",
        ...findingLines(memory.earlier),
        "Исправленное не повторяй. Не исправленное и не объяснённое — повтори той же строкой и с той же важностью. Прежние мелкие (minor) замечания не повторяй.",
      );
    } else {
      out.push("Прошлый круг замечаний этой линзы не дал.");
    }
  }
  if (limits) {
    const text = limits.length > LIMITS_PROMPT_MAX ? `${limits.slice(0, LIMITS_PROMPT_MAX)}…` : limits;
    out.push("Раздел «Известные пределы» файла задачи — пределы, которые исполнитель оставил сознательно; названное там не пиши:", text);
  }
  if (outside) {
    const text = outside.length > LIMITS_PROMPT_MAX ? `${outside.slice(0, LIMITS_PROMPT_MAX)}…` : outside;
    out.push(
      "Раздел «Вне задачи» файла задачи — границы: что сознательно не входит в работу. Замечания о названном там не пиши; " +
        "упоминание файла не отменяет проверку других дефектов в нём:",
      text,
    );
  }
  return out;
}

/** Задание линзы; memory — прошлый круг этой линзы, limits — раздел «Известные пределы» файла задачи. */
export function lensPrompt(o: {
  lens: LensKey;
  taskId: string;
  taskFile: string;
  cwd: string;
  mainBranch: string;
  memory?: LensPromptMemory | null;
  limits?: string | null;
  outside?: string | null;
}): string {
  const br = `task/${o.taskId}`;
  return [
    `Ты линза «${o.lens}» в системе SHEBERHANA: узкий проверяющий только на чтение. Задача ${o.taskId}, ветка ${br}.`,
    `Файл задачи (цель и критерии): ${o.taskFile}`,
    `Ты в рабочей копии задачи ${o.cwd}. Ничего не меняй, не коммить, команд доски не вызывай — только читай.`,
    `Изменения задачи: git diff ${o.mainBranch}...${br} (можно git show и git log).`,
    LENS_INSTRUCTIONS[o.lens],
    ...memoryLines(br, o.memory, o.limits, o.outside),
    `Смотри только в свою линзу. Пиши только то, что можешь доказать конкретной строкой диффа: ` +
      `path — путь файла от корня репозитория, line — номер строки в НОВОЙ версии файла, и эта строка входит в изменённый кусок диффа. ` +
      `Догадки, общие советы, стиль и всё, что не привязано к строке диффа, не пиши — такие находки отбрасываются.`,
    `severity: critical — сломает работу или безопасность; major — ошибка, которую надо исправить до слияния; minor — мелочь, можно позже.`,
    `Ответ — последним сообщением, только JSON-массив без пояснений:`,
    `[{"path": "src/a.ts", "line": 12, "severity": "major", "text": "что не так и почему, одной-двумя фразами"}]`,
    `Находок нет — ответь [].`,
  ].join("\n");
}

const str = (x: unknown): string | null => (typeof x === "string" && x.trim() !== "" ? x.trim() : null);

/** Путь находки без «a/», «b/», «./» в начале. */
function cleanPath(p: string): string {
  return p.replace(/^(?:[ab]\/|\.\/)+/, "");
}

/** Один кусок текста модели → массив находок; не JSON-массив — null. */
function parseArray(text: string, lens: LensKey): LensFinding[] | null {
  const fence = /```(?:json)?\s*([\s\S]*?)```/g;
  const candidates: string[] = [];
  for (const m of text.matchAll(fence)) candidates.push(m[1]!);
  const a = text.indexOf("[");
  const b = text.lastIndexOf("]");
  if (a >= 0 && b > a) candidates.push(text.slice(a, b + 1));
  for (const c of candidates.reverse()) {
    let raw: unknown;
    try {
      raw = JSON.parse(c.trim());
    } catch {
      continue;
    }
    if (!Array.isArray(raw)) continue;
    const out: LensFinding[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const path = str(o.path);
      const line = typeof o.line === "string" ? Number(o.line) : o.line;
      const sev = FindingSeveritySchema.safeParse(typeof o.severity === "string" ? o.severity.trim().toLowerCase() : o.severity);
      const t = str(o.text);
      if (!path || typeof line !== "number" || !Number.isInteger(line) || line < 1 || !sev.success || !t) continue;
      out.push({ lens, path: cleanPath(path), line, severity: sev.data, text: t });
    }
    return out;
  }
  return null;
}

/** Ответ линзы (текстовые сообщения модели по порядку) → находки; ответа-массива нет — null. Берётся последний. */
export function parseFindings(lens: LensKey, texts: string[]): LensFinding[] | null {
  for (let i = texts.length - 1; i >= 0; i--) {
    const r = parseArray(texts[i]!, lens);
    if (r) return r;
  }
  return null;
}

/** Изменённые куски диффа: путь новой версии → диапазоны строк новой версии [от, до]. */
export type DiffAnchors = Map<string, [number, number][]>;

/** Разбор `git diff`: по каждому файлу — диапазоны «+c,d» заголовков кусков. Удалённые файлы не попадают. */
export function diffAnchors(patch: string): DiffAnchors {
  const out: DiffAnchors = new Map();
  let file: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      file = p === "/dev/null" ? null : cleanPath(p.replace(/^"|"$/g, ""));
      continue;
    }
    if (line.startsWith("diff --git ")) {
      file = null;
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count === 0) continue;
      const list = out.get(file) ?? [];
      list.push([start, start + count - 1]);
      out.set(file, list);
    }
  }
  return out;
}

/** Находка указывает на строку изменённого куска диффа. */
export function anchored(f: Pick<LensFinding, "path" | "line">, anchors: DiffAnchors): boolean {
  return (anchors.get(f.path) ?? []).some(([a, b]) => f.line >= a && f.line <= b);
}

/** Находка в виде замечания к строке диффа — тот же вид, что у замечаний владельца. */
export function findingComment(f: LensFinding): ReturnComment {
  return { path: f.path, line: f.line, side: "new", text: `[${f.lens}, ${f.severity}] ${f.text}` };
}

/** Строки «- путь:строка — [линза, важность] текст» — как замечания владельца к строкам. */
export function findingLines(findings: LensFinding[]): string[] {
  if (findings.length === 0) return [];
  return formatReturnMessage({ text: "", comments: findings.map(findingComment) }).split("\n").slice(1);
}

/** Раздел замечаний линз в конце описания задачи. */
export function lensReturnSection(n: number, findings: LensFinding[]): string {
  return [
    `## Замечания линз — возврат ${n}`,
    "Линзы нашли ошибки, привязанные к строкам диффа. Исправь каждое замечание, затем заново отметь критерии и обнови «Итог».",
    "Замечание, которое сознательно не исправляешь (вне цели задачи, ложная тревога, предел решения), запиши в раздел «## Известные пределы» файла задачи строкой «- путь:строка — почему»: следующий круг линз его не повторит.",
    "",
    ...findingLines(findings),
  ].join("\n");
}

/** Кусок диффа одного файла (от «diff --git» до следующего). */
export function fileDiff(patch: string, file: string): string {
  const parts = patch.split(/^(?=diff --git )/m);
  return parts.find((p) => p.split("\n", 1)[0]!.endsWith(` b/${file}`)) ?? "";
}

/** Заголовок блока оставшихся minor внутри раздела «Итог». */
export const LENS_SUMMARY_HEADING = "### Замечания линз, принятые без возврата";

/**
 * Тело задачи с оставшимися minor в разделе «Итог»: авторский текст и критерии не трогаются, блок с тем же заголовком
 * заменяется (повторная доставка не даёт дублей). Раздела «Итог» нет — он создаётся в конце. Замечаний нет — тело как есть.
 */
export function withLensSummary(body: string, minor: LensFinding[]): string {
  if (minor.length === 0) return body;
  const block = [LENS_SUMMARY_HEADING, ...findingLines(minor)];
  const lines = body.replace(/\s+$/, "").split("\n");
  const own = lines.indexOf(LENS_SUMMARY_HEADING);
  if (own >= 0) {
    let end = own + 1;
    while (end < lines.length && !lines[end]!.startsWith("#")) end++;
    lines.splice(own, end - own, ...block, ...(end < lines.length ? [""] : []));
    return lines.join("\n") + "\n";
  }
  const start = lines.findIndex((l) => taskSection(l)?.kind === "summary");
  if (start < 0) return `${lines.join("\n")}\n\n## Итог\n\n${block.join("\n")}\n`;
  let end = lines.findIndex((l, k) => k > start && l.startsWith("## "));
  if (end < 0) end = lines.length;
  while (end > start + 1 && lines[end - 1]!.trim() === "") end--;
  lines.splice(end, 0, "", ...block);
  return lines.join("\n") + "\n";
}
