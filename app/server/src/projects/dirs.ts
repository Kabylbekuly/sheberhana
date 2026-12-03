import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DirListingSchema, type DirEntry, type DirListing } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";

function isDenied(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

function hasGit(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

export function listDirs(p?: string, opts: { home?: string; limit?: number } = {}): DirListing {
  const home = opts.home ?? os.homedir();
  const limit = opts.limit ?? 1000;
  const raw = p === undefined || p === "" ? home : p;
  if (!path.isAbsolute(raw)) throw new BoardError("bad_request", "Путь должен начинаться с «/»");

  let dir: string;
  try {
    dir = fs.realpathSync(path.resolve(raw));
  } catch (e) {
    if (isDenied(e)) throw new BoardError("forbidden", `Нет доступа к папке ${raw}`);
    throw new BoardError("not_found", `Папки ${raw} нет`);
  }

  let dirents: fs.Dirent[];
  try {
    if (!fs.statSync(dir).isDirectory()) throw new BoardError("bad_request", `${raw} — не папка`);
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e instanceof BoardError) throw e;
    if (isDenied(e)) throw new BoardError("forbidden", `Нет доступа к папке ${raw}`);
    throw new BoardError("not_found", `Папки ${raw} нет`);
  }

  const names = dirents
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0));
  const truncated = names.length > limit;
  const entries: DirEntry[] = names.slice(0, limit).map((name) => {
    const full = path.join(dir, name);
    return { name, path: full, git: hasGit(full) };
  });

  const parent = path.dirname(dir);
  return DirListingSchema.parse({ path: dir, parent: parent === dir ? null : parent, home, entries, truncated });
}
