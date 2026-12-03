export const PROJECT_KEY = "sheberhana.project";

/** Последний открытый проект или `null`. */
export function loadLastProject(): number | null {
  try {
    const v = localStorage.getItem(PROJECT_KEY);
    return v && /^\d+$/.test(v) ? Number(v) : null;
  } catch {
    return null;
  }
}

export function saveLastProject(pid: number): void {
  try {
    localStorage.setItem(PROJECT_KEY, String(pid));
  } catch {
    // хранилище недоступно — не страшно
  }
}
