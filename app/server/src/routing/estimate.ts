import { COMPLEXITY_LABEL } from "@sheberhana/shared";
import type { Complexity, ComplexityEstimate, ComplexityEstimateRequest } from "@sheberhana/shared";

// Оценка сложности без модели: чистая функция, сумма очков по признакам.
// Очки — «насколько легко ошибиться и насколько дорого исправлять», а не объём работы.

// Число путей: чем больше файлов, тем больше мест для ошибки и конфликтов.
const PATHS_FEW_MAX = 2; // 1–2 пути — точечная правка
const PATHS_MID_MAX = 6; // 3–6 — обычная задача
const PATHS_MANY_MAX = 11; // 7–11 — широкая
const PATHS_FEW_POINTS = -1;
const PATHS_MANY_POINTS = 1;
const PATHS_HUGE_POINTS = 2; // 12+ — сквозная правка

// Вид пути: правки в этих местах ломают остальной код, поэтому тяжелее. Каждый вид — один раз.
const KIND_POINTS = 1;
const KIND_MAX_POINTS = 3;
// Только документация, тексты или конфиги — почти нет логики, легче.
const LIGHT_PATHS_POINTS = -1;

// Слова в заголовке и теле: «лёгкие» — механическая работа, «тяжёлые» — проектирование и риск.
const EASY_WORD_POINTS = -1;
const EASY_WORDS_MIN_POINTS = -2;
const HARD_WORD_POINTS = 1;
const HARD_WORDS_MAX_POINTS = 3;

// Пункты «Что сделать»: больше шагов — больше связей между ними.
const ITEMS_FEW_MAX = 2;
const ITEMS_MID_MAX = 5;
const ITEMS_MANY_MAX = 8;
const ITEMS_FEW_POINTS = -1;
const ITEMS_MANY_POINTS = 1;
const ITEMS_HUGE_POINTS = 2;

// Две и больше зависимостей — задача стоит на чужих изменениях.
const DEPS_MIN = 2;
const DEPS_POINTS = 1;

// Границы уровней по сумме очков.
const EASY_MAX_SCORE = -2;
const HARD_MIN_SCORE = 3;

const REASON_MAX_LEN = 140;
const REASON_MAX_FEATURES = 3;
const REASON_EMPTY = "явных признаков нет";

const EASY_WORDS: [string, string][] = [
  ["переименов", "переименование"], ["удал", "удаление"], ["почист", "чистка"], ["мусор", "мусор"],
  ["опечат", "опечатки"], ["роли", "роли"], ["роль", "роли"], ["сид", "сиды"], ["seed", "сиды"],
  ["перевод", "переводы"], ["текст", "тексты"], ["rename", "переименование"], ["typo", "опечатки"],
  ["cleanup", "чистка"],
];
const HARD_WORDS: [string, string][] = [
  ["схем", "схема"], ["архитектур", "архитектура"], ["миграц", "миграции"], ["спроектир", "проектирование"],
  ["безопасн", "безопасность"], ["гонк", "гонки"], ["race", "гонки"], ["рефакторинг ядр", "рефакторинг ядра"],
  ["транзакц", "транзакции"], ["конкурентн", "конкурентность"], ["параллел", "параллельность"],
];

const HEAVY_KINDS: { re: RegExp; label: string }[] = [
  { re: /migration/, label: "миграция" },
  { re: /schema|\.sql$/, label: "схема" },
  { re: /(^|\/)db\//, label: "db/" },
  { re: /(^|\/)shared\/|types/, label: "общие типы" },
  { re: /(^|\/)(core|runner|engines)\//, label: "ядро" },
];
const LIGHT_PATH_RE = /\.md$|(^|\/)docs\/|i18n|locales|l10n|\.arb$|\.po$|\.json$|\.ya?ml$|\.toml$/;

interface Feature {
  points: number;
  label: string;
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function stripBody(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, "");
}

// Непустые пункты `- [ ]` / `- [x]` в разделе «## Что сделать».
function countItems(body: string): number {
  let inSection = false;
  let n = 0;
  for (const line of body.split("\n")) {
    if (/^##\s/.test(line)) {
      inSection = /^##\s+Что сделать\s*$/i.test(line);
      continue;
    }
    if (!inSection) continue;
    const m = /^\s*[-*]\s+\[[ xX]\]\s*(.*)$/.exec(line);
    if (m && m[1]!.trim() !== "") n++;
  }
  return n;
}

function matchWords(text: string, words: [string, string][]): string[] {
  const found: string[] = [];
  for (const [stem, label] of words) {
    const re = new RegExp(`(^|[^а-яёa-z0-9])${stem}`);
    if (re.test(text) && !found.includes(label)) found.push(label);
  }
  return found;
}

export function estimateComplexity(i: ComplexityEstimateRequest): ComplexityEstimate {
  const features: Feature[] = [];
  const body = stripBody(i.body ?? "");
  const text = `${i.title}\n${body}`.toLowerCase();

  const paths = (i.scope ?? []).map((p) => p.trim()).filter((p) => p !== "" && p !== "-");
  const n = paths.length;
  if (n > 0) {
    const pts = n <= PATHS_FEW_MAX ? PATHS_FEW_POINTS : n <= PATHS_MID_MAX ? 0 : n <= PATHS_MANY_MAX ? PATHS_MANY_POINTS : PATHS_HUGE_POINTS;
    if (pts !== 0) features.push({ points: pts, label: `${n} ${plural(n, "путь", "пути", "путей")} в scope` });
    const lower = paths.map((p) => p.toLowerCase());
    const kinds = HEAVY_KINDS.filter((k) => lower.some((p) => k.re.test(p)));
    const kindPts = Math.min(kinds.length * KIND_POINTS, KIND_MAX_POINTS);
    if (kindPts > 0) {
      const labels = kinds.slice(0, KIND_MAX_POINTS).map((k) => k.label);
      features.push({ points: kindPts, label: `${labels.join(" и ")} в scope` });
    }
    if (lower.every((p) => LIGHT_PATH_RE.test(p))) features.push({ points: LIGHT_PATHS_POINTS, label: "только доки, тексты или конфиги" });
  }

  const easy = matchWords(text, EASY_WORDS);
  if (easy.length > 0) {
    features.push({ points: Math.max(easy.length * EASY_WORD_POINTS, EASY_WORDS_MIN_POINTS), label: easy.slice(0, 2).map((w) => `«${w}»`).join(", ") });
  }
  const hard = matchWords(text, HARD_WORDS);
  if (hard.length > 0) {
    features.push({ points: Math.min(hard.length * HARD_WORD_POINTS, HARD_WORDS_MAX_POINTS), label: hard.slice(0, 3).map((w) => `«${w}»`).join(", ") });
  }

  const items = countItems(body);
  if (items > 0) {
    const pts = items <= ITEMS_FEW_MAX ? ITEMS_FEW_POINTS : items <= ITEMS_MID_MAX ? 0 : items <= ITEMS_MANY_MAX ? ITEMS_MANY_POINTS : ITEMS_HUGE_POINTS;
    if (pts !== 0) features.push({ points: pts, label: `${items} ${plural(items, "пункт", "пункта", "пунктов")}` });
  }
  const deps = (i.depends_on ?? []).length;
  if (deps >= DEPS_MIN) features.push({ points: DEPS_POINTS, label: `${deps} зависимости` });

  const score = features.reduce((s, f) => s + f.points, 0);
  const level: Complexity = score <= EASY_MAX_SCORE ? "easy" : score >= HARD_MIN_SCORE ? "hard" : "normal";

  const top = [...features]
    .sort((a, b) => Math.abs(b.points) - Math.abs(a.points))
    .slice(0, REASON_MAX_FEATURES)
    .map((f) => f.label);
  let reason = `${COMPLEXITY_LABEL[level]}: ${top.length > 0 ? top.join(", ") : REASON_EMPTY}`;
  if (reason.length > REASON_MAX_LEN) reason = `${reason.slice(0, REASON_MAX_LEN - 1)}…`;
  return { level, reason };
}
