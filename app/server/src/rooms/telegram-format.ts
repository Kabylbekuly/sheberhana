// Текст чата проекта → сообщение Telegram (parse_mode HTML): фильтр секретов, Markdown → HTML с экранированием,
// нарезка по пределу Telegram. Всё, что уходит в группу (сообщения людей и агентов, заголовки тем, ответы бота),
// проходит scrubOutgoing — тот же фильтр токенов, что у уведомлений, плюс пути ~/.sheberhana и строки .env.

/** Предел длины сообщения Telegram (символов после разбора сущностей; считаем по HTML — с запасом). */
export const TG_TEXT_MAX = 4096;
/** Предел названия темы форума. */
export const TG_TOPIC_NAME_MAX = 128;
const HIDDEN = "[скрыто]";
const SYSTEM_MAX = 300;

export interface ScrubOptions {
  /** Известные секреты (токен сервиса и т. п.): короче 6 символов не вырезаются. */
  secrets?: readonly string[];
  /** Домашняя папка сервиса: пути <home>/.sheberhana вырезаются. */
  home?: string;
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// токен бота Telegram — как scrubToken у уведомлений
const TG_TOKEN_RE = /\d{5,}:[A-Za-z0-9_-]{20,}/g;
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
];
// ~/.sheberhana, $HOME/.sheberhana, /Users/<имя>/.sheberhana, /home/<имя>/.sheberhana — служебная папка сервиса (токен, база, логи).
const SHEBERHANA_HOME_RE = /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s]+|\/home\/[^/\s]+|\/root|\/var\/root)\/\.sheberhana(?![\w-])[^\s'"`)<>]*/g;
// Строки .env с секретами: KEY=значение, где в имени TOKEN/SECRET/KEY/PASSWORD…
const ENV_LINE_RE = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|PWD|CREDENTIALS?|AUTH)[A-Za-z0-9_]*\s*[=:]\s*)\S.*$/gim;

/** Вырезает из текста токены ботов и сервисов, известные секреты, пути ~/.sheberhana и значения секретов из .env. */
export function scrubOutgoing(text: string, opts: ScrubOptions = {}): string {
  let s = text;
  for (const secret of opts.secrets ?? []) {
    if (secret && secret.length >= 6) s = s.split(secret).join(HIDDEN);
  }
  s = s.replace(TG_TOKEN_RE, HIDDEN);
  for (const re of SECRET_PATTERNS) s = s.replace(re, HIDDEN);
  if (opts.home) {
    const home = opts.home.replace(/\/+$/, "");
    if (home) s = s.replace(new RegExp(`${escRe(home)}/\\.sheberhana(?![\\w-])[^\\s'"\`)<>]*`, "g"), HIDDEN);
  }
  s = s.replace(SHEBERHANA_HOME_RE, HIDDEN);
  s = s.replace(ENV_LINE_RE, `$1${HIDDEN}`);
  return s;
}

/** Экранирование для HTML Telegram: & < > и кавычки (в атрибуте ссылки). */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Строчная разметка куска без кода: ссылки http(s), **жирный**, *курсив* / _курсив_, заголовки # → жирный. */
function inline(raw: string): string {
  let s = escapeHtml(raw);
  s = s.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  // ссылка: адрес уже экранирован (кавычка — &quot;), из атрибута не выйти; другие схемы остаются текстом
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>");
  s = s.replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?![\w*])/g, "$1<i>$2</i>");
  s = s.replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, "$1<i>$2</i>");
  return s;
}

/** Markdown чата → HTML Telegram. Всё, что не разметка, экранировано: теги из текста не проходят. */
export function markdownToTelegramHtml(md: string): string {
  const out: string[] = [];
  const parts = md.split(/```[^\n`]*\n?([\s\S]*?)```/g);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i % 2 === 1) {
      out.push(`<pre><code>${escapeHtml(part.replace(/\n$/, ""))}</code></pre>`);
      continue;
    }
    const bits = part.split(/`([^`\n]+)`/g);
    out.push(bits.map((b, j) => (j % 2 === 1 ? `<code>${escapeHtml(b)}</code>` : inline(b))).join(""));
  }
  return out.join("");
}

/** Режет текст на куски не длиннее max: по строке, если можно, иначе по пробелу, иначе посреди слова. */
export function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, "");
  }
  if (rest.length > 0 || out.length === 0) out.push(rest);
  return out;
}

/**
 * Сообщение для группы: подпись (уже HTML) и текст (Markdown) → куски HTML ≤ TG_TEXT_MAX.
 * Подпись — только в первом куске. Кусок, который после разметки и экранирования вырос сверх предела, режется мельче.
 */
export function renderChunks(headerHtml: string, markdown: string, opts: ScrubOptions = {}, max = TG_TEXT_MAX): string[] {
  const body = scrubOutgoing(markdown, opts);
  const out: string[] = [];
  const render = (piece: string, size: number): void => {
    const prefix = out.length === 0 && headerHtml ? `${headerHtml}\n` : "";
    const html = prefix + markdownToTelegramHtml(piece);
    if (html.length <= max) {
      out.push(html);
      return;
    }
    // экранирование раздуло кусок (& → &amp;): режем мельче; совсем мелкий — без разметки, обрезкой
    if (size <= 64) {
      out.push((prefix + escapeHtml(piece)).slice(0, max).replace(/&[a-z]*$/, ""));
      return;
    }
    const half = Math.floor(size / 2);
    for (const p of splitText(piece, half)) render(p, half);
  };
  const size = Math.max(64, Math.floor(max * 0.85) - headerHtml.length);
  for (const piece of splitText(body, size)) render(piece, size);
  return out;
}

/** Системное сообщение: курсивом, одной строкой, коротко. */
export function renderSystem(text: string, opts: ScrubOptions = {}): string {
  const line = scrubOutgoing(text, opts).replace(/\s+/g, " ").trim();
  const short = line.length > SYSTEM_MAX ? `${line.slice(0, SYSTEM_MAX - 1)}…` : line;
  return `<i>${escapeHtml(short)}</i>`;
}

/** Название темы форума: «BUG-12 · Не работает авторизация», не длиннее предела Telegram. */
export function topicName(code: string, title: string, opts: ScrubOptions = {}): string {
  const name = `${code} · ${scrubOutgoing(title, opts).replace(/\s+/g, " ").trim()}`;
  return name.length > TG_TOPIC_NAME_MAX ? `${name.slice(0, TG_TOPIC_NAME_MAX - 1)}…` : name;
}

/** Подпись агента: роль с большой буквы и короткое имя модели — «Аналитик · Sonnet». */
export function agentSignature(roleTitle: string, model: string | null, agentName: string): string {
  const role = roleTitle ? roleTitle[0]!.toUpperCase() + roleTitle.slice(1) : "Агент";
  const family = /(opus|sonnet|haiku|fable|gpt-?[\w.]*|gemini|o\d)/i.exec(model ?? "")?.[1];
  const label = family ? family[0]!.toUpperCase() + family.slice(1).toLowerCase() : (model ?? agentName);
  return label ? `${role} · ${label}` : role;
}
