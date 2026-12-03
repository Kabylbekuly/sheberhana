import fs from "node:fs";
import path from "node:path";

// Файл .git рабочей копии (SPR-62-SERVER-GIT_HARDEN). Агент пишет в свою копию и может подменить строку
// «gitdir: …»: тогда git сервиса возьмёт config и hooks из подложенной папки. Копии сервиса лежат в
// <проект>-wt/<имя> (git/worktree.ts: worktreeBase); у такой копии .git — обычный файл с одной строкой
// «gitdir: <проект>/.git/worktrees/<имя>», как его пишет `git worktree add`.

const WT_SUFFIX = "-wt";
const MAX_GITFILE = 4096;

function real(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Папка репозитория, которому принадлежит копия dir (<repo>-wt/<имя>), если её .git — папка; иначе null. */
function ownerGitDir(dir: string): string | null {
  const parent = path.dirname(path.resolve(dir));
  const base = path.basename(parent);
  if (!base.endsWith(WT_SUFFIX) || base.length === WT_SUFFIX.length) return null;
  const repo = path.join(path.dirname(parent), base.slice(0, -WT_SUFFIX.length));
  const st = fs.lstatSync(path.join(repo, ".git"), { throwIfNoEntry: false });
  if (!st?.isDirectory()) return null;
  return real(path.join(repo, ".git"));
}

/** Текст отказа для копии dir. */
export function worktreeGitFileError(dir: string, why: string): string {
  return `файл .git рабочей копии ${path.basename(path.resolve(dir))} изменён (${why}) — git сервиса в ней не запускается. ` +
    "Его мог подменить агент: удалите копию вручную (git worktree remove --force) или верните строку gitdir от git worktree add";
}

/**
 * Проверка копии сервиса перед git в ней: null — можно (или dir не копия сервиса), иначе текст отказа.
 * Проверяется только папка вида <проект>-wt/<имя>, у проекта которой .git — папка.
 */
export function checkWorktreeGitFile(dir: string): string | null {
  // контракт — текст или null: сбой чтения (снятое право на .git копии, EACCES) тоже отказ, а не исключение
  try {
    return checkUnsafe(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return worktreeGitFileError(dir, `не прочитать: ${code ?? (e instanceof Error ? e.message : String(e))}`);
  }
}

function checkUnsafe(dir: string): string | null {
  const common = ownerGitDir(dir);
  if (common === null) return null;
  if (!fs.existsSync(dir)) return null; // копии нет — git сам откажет, подменять нечего
  const file = path.join(dir, ".git");
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return worktreeGitFileError(dir, "его нет");
  if (!st.isFile()) return worktreeGitFileError(dir, st.isDirectory() ? "это папка, а не файл" : "это не обычный файл");
  if (st.size > MAX_GITFILE) return worktreeGitFileError(dir, "слишком большой");
  const text = fs.readFileSync(file, "utf8");
  const m = /^gitdir: ([^\n\r]+)\r?\n?$/.exec(text);
  if (!m) return worktreeGitFileError(dir, "не одна строка gitdir");
  const target = path.resolve(dir, m[1]!);
  const gd = real(target);
  if (gd === null) return worktreeGitFileError(dir, `gitdir указывает в несуществующую папку ${m[1]}`);
  if (path.dirname(gd) !== path.join(common, "worktrees")) {
    return worktreeGitFileError(dir, `gitdir указывает не в ${path.join(common, "worktrees")}`);
  }
  // commondir в папке копии тоже определяет, чью настройку читать
  const cd = path.join(gd, "commondir");
  if (fs.existsSync(cd)) {
    const rel = fs.readFileSync(cd, "utf8").trim();
    if (real(path.resolve(gd, rel)) !== common) return worktreeGitFileError(dir, "commondir копии указывает в чужую папку");
  }
  return null;
}

/** То же, исключением: для операций, где отказ — ошибка (удаление копии, слияние). */
export function assertWorktreeGitFile(dir: string): void {
  const err = checkWorktreeGitFile(dir);
  if (err !== null) throw new Error(err);
}
