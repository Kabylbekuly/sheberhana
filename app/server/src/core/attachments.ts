import fs from "node:fs/promises";
import path from "node:path";
import { attachmentType, safeFileName, type Attachment } from "@sheberhana/shared";

/**
 * Вложения задачи на диске: `<filesDir>/<проект>/<ID задачи>/<имя>`. Отдельной таблицы нет —
 * папка и есть список; имя файла — то, на что ссылается текст задачи (`attachment:<имя>`).
 */

export function taskFilesDir(filesDir: string, pid: number, taskId: string): string {
  return path.join(filesDir, String(pid), taskId);
}

/** Адрес файла на сервисе. */
export function attachmentUrl(pid: number, taskId: string, name: string): string {
  return `/api/projects/${pid}/tasks/${encodeURIComponent(taskId)}/files/${encodeURIComponent(name)}`;
}

/** Вложения задачи по имени; папки нет — пустой список. */
export async function listAttachments(filesDir: string, pid: number, taskId: string): Promise<Attachment[]> {
  const dir = taskFilesDir(filesDir, pid, taskId);
  let names: string[];
  try {
    names = (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b));
  const out: Attachment[] = [];
  for (const name of names) {
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (!st) continue;
    out.push({ name, size: st.size, type: attachmentType(name), url: attachmentUrl(pid, taskId, name) });
  }
  return out;
}

/**
 * Путь файла вложения по имени из адреса или `null`, если имя небезопасно (путь, `..`).
 * Имя должно совпадать со своей безопасной формой — тогда выйти из папки задачи нельзя.
 */
export function attachmentPath(filesDir: string, pid: number, taskId: string, name: string): string | null {
  if (name === "" || safeFileName(name) !== name) return null;
  return path.join(taskFilesDir(filesDir, pid, taskId), name);
}

/** Сохраняет файл под безопасным именем; файл с тем же именем заменяется. */
export async function saveAttachment(
  filesDir: string,
  pid: number,
  taskId: string,
  rawName: string,
  data: Buffer,
): Promise<Attachment> {
  const name = safeFileName(rawName);
  const dir = taskFilesDir(filesDir, pid, taskId);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, path.join(dir, name));
  return { name, size: data.length, type: attachmentType(name), url: attachmentUrl(pid, taskId, name) };
}

/** Удаляет вложения задачи, чьи имена начинаются с prefix; возвращает удалённые имена. */
export async function removeAttachments(filesDir: string, pid: number, taskId: string, prefix: string): Promise<string[]> {
  const dir = taskFilesDir(filesDir, pid, taskId);
  const gone: string[] = [];
  for (const a of await listAttachments(filesDir, pid, taskId)) {
    if (!a.name.startsWith(prefix)) continue;
    await fs.rm(path.join(dir, a.name), { force: true });
    gone.push(a.name);
  }
  return gone;
}

/** Снимки экрана до/после у задач сайта: `снимок-NN-<страница>-до.png` / `-после.png`. */
export const SHOT_PREFIX = "снимок-";
export const SHOT_BEFORE = "до";
export const SHOT_AFTER = "после";

/** Имя файла снимка: номер страницы с 1, путь страницы, сторона. */
export function shotName(n: number, page: string, side: "before" | "after"): string {
  const slug = page.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "").replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 40) || "root";
  return safeFileName(`${SHOT_PREFIX}${String(n).padStart(2, "0")}-${slug}-${side === "before" ? SHOT_BEFORE : SHOT_AFTER}.png`);
}

const isShot = (name: string) => name.startsWith(SHOT_PREFIX) && name.endsWith(".png");

/** Копирует вложения задачи в папку исполнителя; возвращает имена (пусто — вложений нет). */
export async function copyAttachments(filesDir: string, pid: number, taskId: string, to: string): Promise<string[]> {
  const list = await listAttachments(filesDir, pid, taskId);
  if (list.length === 0) return [];
  await fs.rm(to, { recursive: true, force: true });
  await fs.mkdir(to, { recursive: true });
  const from = taskFilesDir(filesDir, pid, taskId);
  for (const a of list) await fs.copyFile(path.join(from, a.name), path.join(to, a.name));
  return list.map((a) => a.name);
}

/**
 * Блок задания исполнителя и проверяющего о вложениях: где лежат и как читать ссылки `attachment:` в тексте;
 * снимки до/после — отдельным списком с подписью.
 */
export function attachmentsPromptBlock(dir: string, names: string[]): string {
  if (names.length === 0) return "";
  const own = names.filter((n) => !isShot(n));
  const shots = names.filter(isShot);
  const lines: string[] = [];
  if (own.length > 0) {
    lines.push(
      `Вложения владельца к задаче (скриншоты, видео, файлы) лежат в папке ${dir}:`,
      ...own.map((n) => `- ${path.join(dir, n)}`),
      `Ссылка вида attachment:<имя> в файле задачи — это файл из этой папки. Картинки открывай инструментом чтения файлов и смотри их; видео опиши по имени и тексту задачи.`,
      `Если в задаче есть раздел «Варианты», делай вариант с пометкой «✓ выбран»; остальные — только для сравнения.`,
    );
  }
  if (shots.length > 0) {
    lines.push(
      `Снимки экрана сайта (1280×800, тёмная тема) сняты сервисом после закрытия задачи: «-${SHOT_BEFORE}» — основная ветка, «-${SHOT_AFTER}» — ветка задачи. ` +
        `Открой их инструментом чтения файлов и сравни попарно: не сломана ли вёрстка.`,
      ...shots.map((n) => `- ${path.join(dir, n)}`),
    );
  }
  return lines.join("\n");
}
