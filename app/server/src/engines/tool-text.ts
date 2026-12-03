// Короткий текст шага для ленты запуска: команда или путь из данных инструмента.
// Чистые функции, общие для адаптеров codex и antigravity (вынесены из них ради потолка 500 строк).

type Json = Record<string, unknown>;
const obj = (x: unknown): Json => (x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {});
const short = (s: string) => s.slice(0, 200);

/** `/bin/zsh -lc ls` → `ls` (обёртку оболочки не показываем). */
export function unwrapShell(command: string): string {
  const m = /^\S*\/?(?:ba|z|da|k)?sh\s+-l?c\s+([\s\S]*)$/.exec(command.trim());
  if (!m) return command;
  let c = m[1]!.trim();
  if (c.length >= 2 && ((c.startsWith("'") && c.endsWith("'")) || (c.startsWith('"') && c.endsWith('"')))) c = c.slice(1, -1);
  return c;
}

const TOOL_KEYS = ["command", "command_line", "commandLine", "file_path", "absolute_path", "target_file", "path", "uri",
  "url", "query", "pattern", "summary"];
const NESTED_KEYS = ["args", "arguments", "input", "parameters"];

/** Команда/путь из `tool_info` (объект или JSON-строка): известный ключ, вложенные аргументы, первая строка. */
export function toolText(info: unknown): string {
  if (typeof info === "string") {
    try {
      if (info.trim().startsWith("{")) return toolText(JSON.parse(info));
    } catch { /* не JSON — как есть */ }
    return short(info);
  }
  const o = obj(info);
  for (const k of TOOL_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim() !== "") return short(v);
    if (Array.isArray(v) && v.length > 0) return short(v.map(String).join(" "));
  }
  for (const k of NESTED_KEYS) {
    const t = o[k] === undefined ? "" : toolText(o[k]);
    if (t) return t;
  }
  for (const v of Object.values(o)) if (typeof v === "string" && v.trim() !== "") return short(v);
  return "";
}
