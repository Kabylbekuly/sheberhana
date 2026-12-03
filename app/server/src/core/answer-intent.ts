// Разбор текстового ответа владельца на вопрос агента с вариантами: какой вариант он имел в виду.
// Возвращает номер варианта с 1 или null, если смысл неоднозначен (тогда ответ остаётся заметкой).

const ORDINALS: Record<string, number> = {
  первый: 1,
  второй: 2,
  третий: 3,
  четвертый: 4,
  первая: 1,
  вторая: 2,
  третья: 3,
  четвертая: 4,
  первое: 1,
  второе: 2,
  третье: 3,
  четвертое: 4,
};

const CONSENT = new Set(["да", "ок", "окей", "ага", "делай", "давай", "согласен", "согласна", "поехали", "yes", "ok", "go", "+", "👍"]);

// Нижний регистр, ё → е, лишние пробелы и знаки по краям убраны.
function squash(s: string): string {
  return s
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[\s!.,;:)(«»"'`]+/g, " ")
    .trim();
}

// Только буквы и цифры: для сравнения с текстом варианта без знаков и пробелов.
function letters(s: string): string {
  return s.toLowerCase().replaceAll("ё", "е").replace(/[^\p{L}\p{N}]/gu, "");
}

export function parseAnswerIntent(text: string, options: readonly string[]): number | null {
  if (options.length === 0) return null;
  const t = squash(text);
  if (t === "") return null;
  const inRange = (n: number): number | null => (n >= 1 && n <= options.length ? n : null);

  const num = /^(?:(?:вариант|variant|option|номер|№|#)\s*)?(\d{1,2})(?:\s*(?:вариант|variant))?$/u.exec(t);
  if (num) return inRange(Number(num[1]));
  const ord = /^(?:вариант\s+)?(\S+)(?:\s+вариант)?$/u.exec(t);
  if (ord && ORDINALS[ord[1] ?? ""] !== undefined) return inRange(ORDINALS[ord[1] ?? ""] ?? 0);

  const flat = letters(text);
  if (flat !== "") {
    const hit = options.findIndex((o) => letters(o) === flat);
    if (hit >= 0) return hit + 1;
  }

  if (CONSENT.has(t)) return 1;
  return null;
}
