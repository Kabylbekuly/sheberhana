// Размер и место окна между запусками: JSON в папке данных приложения (userData).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_STATE = { width: 1280, height: 820 };

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined;
}

/** Прочитать сохранённое; битый или чужой файл — размер по умолчанию. */
export function loadState(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "window-state.json"), "utf8"));
    const width = num(raw.width);
    const height = num(raw.height);
    if (!width || !height || width < 400 || height < 300) return { ...DEFAULT_STATE };
    const state = { width, height, maximized: raw.maximized === true };
    const x = num(raw.x);
    const y = num(raw.y);
    if (x !== undefined && y !== undefined) Object.assign(state, { x, y });
    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

/** Место видно хотя бы на одном экране; иначе окно встанет по центру. */
export function visibleOn(state, displays) {
  if (state.x === undefined || state.y === undefined) return false;
  return displays.some(({ workArea: a }) => state.x < a.x + a.width - 50 && state.x + state.width > a.x + 50 && state.y >= a.y - 10 && state.y < a.y + a.height - 50);
}

export function saveState(dir, state) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "window-state.json"), JSON.stringify(state));
  } catch {
    // не сохранилось — в следующий раз окно откроется размером по умолчанию
  }
}
