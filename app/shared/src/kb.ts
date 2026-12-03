import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { TaskIdSchema, TaskStatusSchema } from "./task.ts";

const Count = z.number().int().min(0);
const Id = z.number().int();

// --- страницы

export const KbPageKindSchema = z.enum(["overview", "requirements", "decisions", "questions", "free"]);
export type KbPageKind = z.infer<typeof KbPageKindSchema>;

export const KB_PAGE_KIND_LABEL: Record<KbPageKind, string> = {
  overview: "Что строим",
  requirements: "Требования",
  decisions: "Решения",
  questions: "Открытые вопросы",
  free: "Свободная",
};

/** Кто правил: владелец проекта (человек) или агент. */
export const KbAuthorKindSchema = z.enum(["owner", "agent"]);
export type KbAuthorKind = z.infer<typeof KbAuthorKindSchema>;

/** Имя владельца в авторстве правок — как везде в sheberhana. */
export const KB_OWNER = "owner";

/** Наибольшая глубина дерева страниц (корень — уровень 1). */
export const KB_MAX_DEPTH = 6;

export const KB_TITLE_MAX = 200;
export const KB_BODY_MAX = 200_000;

export const KB_ROLE_MAX = 60;
export const KB_SOURCES_MAX = 50;
export const KB_SOURCE_MAX = 300;
export const KbRoleSchema = z.string().trim().min(1).max(KB_ROLE_MAX);
export const KbSourcesSchema = z.array(z.string().trim().min(1).max(KB_SOURCE_MAX)).max(KB_SOURCES_MAX);

export const KbPageSchema = z.object({
  id: Id,
  project_id: Id,
  parent_id: Id.nullable(),
  kind: KbPageKindSchema,
  title: z.string().min(1).max(KB_TITLE_MAX),
  body: z.string(),
  position: z.number().int(),
  version: z.number().int().min(1),
  updated_by: z.string(),
  updated_by_kind: KbAuthorKindSchema,
  /** В корзине с этого времени; null — страница жива. */
  deleted: DateTimeSecSchema.nullable(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
  /** Ключ роли-владельца страницы; null — без роли. */
  role: z.string().nullable().optional(),
  /** Пути репозитория, из которых наполняется страница. */
  sources: z.array(z.string()).optional(),
  /** Страница устарела: ID задачи, которая изменила её пути-источники без правки страницы; null — свежая. */
  stale_by: z.string().nullable().optional(),
});
export type KbPage =z.infer<typeof KbPageSchema>;

/** Как применять правки базы из задачи после влития: сразу новой версией или предложением владельцу. */
export const KbUpkeepModeSchema = z.enum(["apply", "propose"]);
export type KbUpkeepMode = z.infer<typeof KbUpkeepModeSchema>;
export const KB_UPKEEP_MODE_LABEL: Record<KbUpkeepMode, string> = {
  apply: "сразу",
  propose: "предложением",
};

export const KbTreeItemSchema = KbPageSchema.omit({ body: true });
export type KbTreeItem = z.infer<typeof KbTreeItemSchema>;

export const KbTreeSchema = z.object({
  pages: z.array(KbTreeItemSchema),
  /** База пуста: страниц нет или во всех только подсказки. */
  blank: z.boolean(),
  open_questions: Count,
});
export type KbTree = z.infer<typeof KbTreeSchema>;

// --- версии

export const KbVersionSchema = z.object({
  page_id: Id,
  version: z.number().int().min(1),
  title: z.string(),
  kind: KbPageKindSchema,
  body: z.string(),
  author: z.string(),
  author_kind: KbAuthorKindSchema,
  note: z.string(),
  created: DateTimeSecSchema,
});
export type KbVersion = z.infer<typeof KbVersionSchema>;

export const KbVersionListItemSchema = KbVersionSchema.omit({ body: true });
export type KbVersionListItem = z.infer<typeof KbVersionListItemSchema>;

// --- запросы к страницам

export const CreateKbPageSchema = z.object({
  title: z.string().trim().min(1).max(KB_TITLE_MAX),
  kind: KbPageKindSchema.default("free"),
  parent_id: Id.nullable().optional(),
  body: z.string().max(KB_BODY_MAX).optional(),
  position: z.number().int().optional(),
  role: KbRoleSchema.nullable().optional(),
  sources: KbSourcesSchema.optional(),
});
export type CreateKbPage = z.infer<typeof CreateKbPageSchema>;

export const UpdateKbPageSchema = z
  .object({
    title: z.string().trim().min(1).max(KB_TITLE_MAX).optional(),
    body: z.string().max(KB_BODY_MAX).optional(),
    kind: KbPageKindSchema.optional(),
    parent_id: Id.nullable().optional(),
    position: z.number().int().optional(),
    role: KbRoleSchema.nullable().optional(),
    sources: KbSourcesSchema.optional(),
    /** Версия, которую правил человек; не совпала с текущей — конфликт. */
    base_version: z.number().int().min(1).optional(),
    note: z.string().max(200).optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.body !== undefined ||
      v.kind !== undefined ||
      v.parent_id !== undefined ||
      v.position !== undefined ||
      v.role !== undefined ||
      v.sources !== undefined,
    { message: "нечего менять: нужно хотя бы одно из title, body, kind, parent_id, position, role, sources" },
  );
export type UpdateKbPage = z.infer<typeof UpdateKbPageSchema>;

export const KbSearchResultSchema = z.object({
  page_id: Id,
  title: z.string(),
  kind: KbPageKindSchema,
  snippet: z.string(),
});
export type KbSearchResult = z.infer<typeof KbSearchResultSchema>;

export const KbDiffLineSchema = z.object({
  op: z.enum(["same", "add", "del"]),
  text: z.string(),
});
export type KbDiffLine = z.infer<typeof KbDiffLineSchema>;

// --- предложения агента

export const KbProposalStatusSchema = z.enum(["pending", "accepted", "rejected"]);
export type KbProposalStatus = z.infer<typeof KbProposalStatusSchema>;

export const KbProposalSchema = z.object({
  id: Id,
  project_id: Id,
  /** План, из которого пришло предложение; 0 — правка из задачи (см. task_id), в базе plan_id = NULL. */
  plan_id: Id,
  /** Задача, из чьей папки kb-out пришла правка; null/нет — из плана. */
  task_id: z.string().nullable().optional(),
  /** null — предложена новая страница. */
  page_id: Id.nullable(),
  file: z.string(),
  title: z.string(),
  kind: KbPageKindSchema,
  parent_id: Id.nullable(),
  body: z.string(),
  base_version: z.number().int().nullable(),
  status: KbProposalStatusSchema,
  created: DateTimeSecSchema,
  decided: DateTimeSecSchema.nullable(),
  /** Ключ роли, написавшей предложение; null — без роли (lead). */
  role: z.string().nullable().optional(),
  /** Пути репозитория, из которых написана страница. */
  sources: z.array(z.string()).optional(),
});
export type KbProposal = z.infer<typeof KbProposalSchema>;

export const KbProposalViewSchema = KbProposalSchema.extend({
  current: z
    .object({
      title: z.string(),
      kind: KbPageKindSchema,
      body: z.string(),
      version: z.number().int().min(1),
    })
    .nullable(),
  diff: z.array(KbDiffLineSchema),
  /** Страница изменилась после того, как агент её прочитал. */
  stale: z.boolean(),
});
export type KbProposalView = z.infer<typeof KbProposalViewSchema>;

export const KbProposalDecisionSchema = z.object({
  proposal: KbProposalSchema,
  page: KbPageSchema.nullable(),
});
export type KbProposalDecision = z.infer<typeof KbProposalDecisionSchema>;

/** «Принять всё» по плану: принятые и те, что принять не удалось (страница в корзине, удалена). */
export const KbAcceptAllRequestSchema = z.object({ plan_id: Id });
export type KbAcceptAllRequest = z.infer<typeof KbAcceptAllRequestSchema>;

export const KbAcceptAllResultSchema = z.object({
  accepted: z.array(KbProposalDecisionSchema),
  failed: z.array(z.object({ id: Id, error: z.string() })),
});
export type KbAcceptAllResult = z.infer<typeof KbAcceptAllResultSchema>;

// --- «Наполнить базу»: роли пишут разделы по репозиторию

export const KbFillSectionKeySchema = z.enum(["architecture", "data", "api", "web", "build", "decisions", "glossary"]);
export type KbFillSectionKey = z.infer<typeof KbFillSectionKeySchema>;

export type KbFillSection = {
  key: KbFillSectionKey;
  title: string;
  /** Ключ роли, которая пишет раздел. */
  role: string;
  kind: KbPageKind;
  /** О чём раздел — для задания роли. */
  about: string;
};

export const KB_FILL_SECTIONS: readonly KbFillSection[] = [
  { key: "architecture", title: "Архитектура", role: "architect", kind: "free", about: "как устроена система: модули, слои, как они связаны и как идут данные" },
  { key: "data", title: "Данные: схема БД и миграции", role: "architect", kind: "free", about: "таблицы, ключевые поля и связи, как пишутся и применяются миграции" },
  { key: "api", title: "API", role: "backend", kind: "free", about: "маршруты API: путь, что принимает, что отдаёт, ошибки; события" },
  { key: "web", title: "Сайт и экраны", role: "frontend", kind: "free", about: "экраны сайта, что на каких показано, навигация, общие компоненты" },
  { key: "build", title: "Сборка и проверки", role: "devops", kind: "free", about: "как собрать, запустить и проверить проект: команды, тесты, проверка типов, окружение" },
  { key: "decisions", title: "Решения (ADR)", role: "cto", kind: "decisions", about: "принятые архитектурные решения в виде «решение — почему — что отбросили»" },
  { key: "glossary", title: "Глоссарий", role: "writer", kind: "free", about: "термины проекта и их значения, по одному на строку" },
];

export function kbFillSection(key: KbFillSectionKey): KbFillSection {
  return KB_FILL_SECTIONS.find((s) => s.key === key)!;
}

export const KbFillRequestSchema = z.object({
  sections: z
    .array(KbFillSectionKeySchema)
    .min(1)
    .refine((a) => new Set(a).size === a.length, { message: "разделы повторяются" }),
  /** Потолок расхода плана, USD; нет — `default_budget_usd` проекта (нет и его — без потолка). */
  budget_usd: z.number().positive().max(1000).optional(),
  engine: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});
export type KbFillRequest = z.infer<typeof KbFillRequestSchema>;

export const KbFillSectionStatusSchema = z.enum(["pending", "running", "done", "failed", "skipped", "stopped"]);
export type KbFillSectionStatus = z.infer<typeof KbFillSectionStatusSchema>;

export const KbFillSectionStateSchema = z.object({
  key: KbFillSectionKeySchema,
  role: z.string(),
  status: KbFillSectionStatusSchema,
  run_id: Id.nullable(),
  cost_usd: z.number().min(0),
  /** Сколько предложений страниц завёл раздел. */
  proposals: Count,
  error: z.string(),
});
export type KbFillSectionState = z.infer<typeof KbFillSectionStateSchema>;

/** Оценка цены «Наполнить базу» до запуска. */
export const KbFillEstimateSchema = z.object({
  engine: z.string(),
  model: z.string().nullable(),
  sections: Count,
  /** Цена одного раздела, USD; null — у модели нет цен в каталоге. */
  per_section_usd: z.number().min(0).nullable(),
  total_usd: z.number().min(0).nullable(),
  /** Откуда оценка: прошлые запуски этой модели или типичный расход по ценам каталога. */
  source: z.enum(["history", "catalog", "none"]),
  /** Потолок плана по умолчанию (`default_budget_usd` проекта); нет — без потолка. */
  default_budget_usd: z.number().nullable(),
});
export type KbFillEstimate = z.infer<typeof KbFillEstimateSchema>;

// --- открытые вопросы

export const KbQuestionStatusSchema = z.enum(["open", "answered"]);
export type KbQuestionStatus = z.infer<typeof KbQuestionStatusSchema>;

export const KbQuestionSchema = z.object({
  id: Id,
  project_id: Id,
  page_id: Id.nullable(),
  plan_id: Id.nullable(),
  text: z.string(),
  asked_by: z.string(),
  status: KbQuestionStatusSchema,
  answer: z.string(),
  answered_by: z.string().nullable(),
  answered: DateTimeSecSchema.nullable(),
  created: DateTimeSecSchema,
});
export type KbQuestion = z.infer<typeof KbQuestionSchema>;

export const CreateKbQuestionSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  page_id: Id.optional(),
});
export type CreateKbQuestion = z.infer<typeof CreateKbQuestionSchema>;

export const AnswerKbQuestionSchema = z.object({
  answer: z.string().trim().min(1).max(20000),
});
export type AnswerKbQuestion = z.infer<typeof AnswerKbQuestionSchema>;

// --- черновик базы по идее

export const KbDraftRequestSchema = z.object({
  idea: z.string().trim().min(1).max(20000),
  engine: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});
export type KbDraftRequest = z.infer<typeof KbDraftRequestSchema>;

// --- стартовые страницы

export type KbStarterPage = { kind: KbPageKind; title: string; hint: string };

export const KB_STARTER_PAGES: readonly KbStarterPage[] = [
  {
    kind: "overview",
    title: "Что строим",
    hint: [
      "Что это за продукт и для кого он.",
      "Какую задачу решает и чем лучше того, что есть сейчас.",
      "Как поймём, что получилось: два-три признака успеха.",
    ].join("\n"),
  },
  {
    kind: "requirements",
    title: "Требования",
    hint: [
      "Что продукт обязан уметь — по пункту на строку.",
      "Ограничения: платформы, сроки, бюджет, данные.",
      "Чего точно не делаем в первой версии.",
    ].join("\n"),
  },
  {
    kind: "decisions",
    title: "Решения",
    hint: [
      "Принятые решения: что выбрали и почему.",
      "Какие варианты отбросили и по какой причине.",
    ].join("\n"),
  },
  {
    kind: "questions",
    title: "Открытые вопросы",
    hint: [
      "Что пока неясно и мешает планировать.",
      "Кто может ответить и к какому сроку нужен ответ.",
    ].join("\n"),
  },
];

/** Тело стартовой страницы: подсказка спрятана в HTML-комментарий и не видна при показе. */
export function kbStarterBody(hint: string): string {
  const safe = hint.replace(/-->/g, "-- >");
  return `<!--\n${safe}\n-->\n`;
}

/** true, если после удаления HTML-комментариев в теле остались только пробелы. */
export function kbBodyIsBlank(body: string): boolean {
  return body.replace(/<!--[\s\S]*?-->/g, "").trim() === "";
}

// --- ссылки [[...]] (SPR-22-SERVER-ADD_KB_LINKS)

/** Куда ведёт ссылка: страница базы, задача или агент. */
export const KbLinkKindSchema = z.enum(["page", "task", "agent"]);
export type KbLinkKind = z.infer<typeof KbLinkKindSchema>;

/** Откуда ссылка: из тела страницы или задачи. */
export const KbLinkSourceKindSchema = z.enum(["page", "task"]);
export type KbLinkSourceKind = z.infer<typeof KbLinkSourceKindSchema>;

/** Ссылка, найденная в тексте. `start`/`end` — границы `[[...]]` в исходном тексте. */
export type KbLinkRef = {
  kind: KbLinkKind;
  /** Текст цели как в ссылке, без подписи и пробелов по краям (для агента — с `@`). */
  target: string;
  /** Подпись после `|`; null — нет. */
  label: string | null;
  start: number;
  end: number;
};

/** Ключ сравнения заголовков страниц: без учёта регистра и пробелов по краям. */
export function kbTitleKey(title: string): string {
  return title.trim().toLowerCase();
}

/** Имя агента из цели ссылки `@имя`. */
export function kbAgentName(target: string): string {
  return target.replace(/^@/, "").trim();
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const BLANK_LINE_AHEAD = /^\n[ \t]*\n/;

/** Копия текста той же длины, где блоки кода и инлайн-код заменены пробелами (переводы строк сохранены). */
function maskCode(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };

  // блоки кода ``` и ~~~; незакрытый — до конца текста
  let fence: { ch: string; len: number; from: number } | null = null;
  let at = 0;
  for (const line of text.split("\n")) {
    const lineEnd = at + line.length;
    if (fence === null) {
      const m = FENCE_OPEN.exec(line);
      if (m) fence = { ch: m[1]!.charAt(0), len: m[1]!.length, from: at };
    } else {
      const m = FENCE_CLOSE.exec(line);
      if (m && m[1]!.charAt(0) === fence.ch && m[1]!.length >= fence.len) {
        blank(fence.from, lineEnd);
        fence = null;
      }
    }
    at = lineEnd + 1;
  }
  if (fence !== null) blank(fence.from, text.length);

  // инлайн-код: серия из n обратных кавычек до такой же серии, не через пустую строку
  const src = out.join("");
  const run = (from: number) => {
    let n = 0;
    while (src.charAt(from + n) === "`") n++;
    return n;
  };
  let i = 0;
  while (i < src.length) {
    if (src.charAt(i) !== "`") {
      i++;
      continue;
    }
    const n = run(i);
    let j = i + n;
    let close = -1;
    while (j < src.length) {
      const ch = src.charAt(j);
      if (ch === "`") {
        const k = run(j);
        if (k === n) {
          close = j + k;
          break;
        }
        j += k;
        continue;
      }
      if (ch === "\n" && BLANK_LINE_AHEAD.test(src.slice(j, j + 200))) break;
      j++;
    }
    if (close < 0) {
      i += n;
      continue;
    }
    blank(i, close);
    i = close;
  }
  return out.join("");
}

const LINK_RE = /\[\[([^[\]\n]+?)\]\]/g;

/**
 * Ссылки `[[...]]` из текста по порядку: `[[Заголовок]]` и `[[Заголовок|подпись]]` — страница,
 * `[[SPR-…]]` — задача, `[[@имя]]` — агент. Ссылки в блоках кода и инлайн-коде не считаются.
 */
export function parseKbLinks(text: string): KbLinkRef[] {
  const masked = maskCode(text);
  const out: KbLinkRef[] = [];
  for (const m of masked.matchAll(LINK_RE)) {
    const inner = m[1]!;
    const bar = inner.indexOf("|");
    const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
    const rawLabel = bar < 0 ? "" : inner.slice(bar + 1).trim();
    let kind: KbLinkKind;
    if (target.startsWith("@")) {
      if (kbAgentName(target) === "") continue;
      kind = "agent";
    } else if (TaskIdSchema.safeParse(target).success) {
      kind = "task";
    } else {
      if (target === "") continue;
      kind = "page";
    }
    const start = m.index;
    out.push({ kind, target, label: rawLabel === "" ? null : rawLabel, start, end: start + m[0].length });
  }
  return out;
}

/** Строка вокруг ссылки для «кто ссылается сюда»: строка текста целиком или окно до `max` знаков. */
export function kbLinkContext(text: string, start: number, end: number, max = 120): string {
  const ls = text.lastIndexOf("\n", start - 1) + 1;
  const nl = text.indexOf("\n", end);
  const line = text.slice(ls, nl < 0 ? text.length : nl);
  const lead = line.length - line.trimStart().length;
  const trimmed = line.trim();
  if (trimmed.length <= max) return trimmed;
  // окно вокруг середины ссылки; многоточия входят в предел
  const room = max - 2;
  const mid = Math.round((start + end) / 2) - ls - lead;
  const from = Math.max(0, Math.min(mid - Math.floor(room / 2), trimmed.length - room));
  const to = Math.min(trimmed.length, from + room);
  return `${from > 0 ? "…" : ""}${trimmed.slice(from, to)}${to < trimmed.length ? "…" : ""}`;
}

/** Исходящая ссылка с найденной целью. */
export const KbLinkOutSchema = z.object({
  kind: KbLinkKindSchema,
  target: z.string(),
  label: z.string().nullable(),
  /** id цели: страницы и агента — число строкой, задачи — её ID; null — пустая ссылка. */
  to_id: z.string().nullable(),
  /** Заголовок страницы или задачи, имя агента; null — пустая ссылка. */
  title: z.string().nullable(),
  /** Статус задачи; у прочих null. */
  status: TaskStatusSchema.nullable(),
  /** Подпись агента «роль · модель»; у прочих null. */
  subtitle: z.string().nullable(),
});
export type KbLinkOut = z.infer<typeof KbLinkOutSchema>;

/** Кто ссылается сюда: страница или задача, заголовок и строка вокруг первой ссылки. */
export const KbBacklinkSchema = z.object({
  from_kind: KbLinkSourceKindSchema,
  /** id страницы числом строкой или ID задачи. */
  from_id: z.string(),
  title: z.string(),
  /** Статус задачи-источника; у страниц null. */
  status: TaskStatusSchema.nullable(),
  context: z.string().max(120),
});
export type KbBacklink = z.infer<typeof KbBacklinkSchema>;

export const KbLinksSchema = z.object({
  links: z.array(KbLinkOutSchema),
  backlinks: z.array(KbBacklinkSchema),
});
export type KbLinks = z.infer<typeof KbLinksSchema>;

/** Ответ GET страницы: страница, исходящие ссылки и кто ссылается сюда. */
export const KbPageWithLinksSchema = KbPageSchema.extend(KbLinksSchema.shape);
export type KbPageWithLinks = z.infer<typeof KbPageWithLinksSchema>;
