import fs from "node:fs";
import path from "node:path";
import { ancestorDirs, linkTargets } from "./sandbox.ts";
import type { ChatIsolation } from "./types.ts";

/**
 * Правила профиля песочницы хода чата проекта (EngineJob.chatIsolation → SandboxOptions.chat): сверх секретов закрыты
 * весь SHEBERHANA_HOME (кроме папки чата и kbDir хода), папки других проектов и их папки Claude Code; свой проект — только
 * на чтение. Строку SBPL из них собирает sandboxProfile (sandbox.ts).
 */

/** Правила профиля чата в порядке профиля (subpath, кроме metadata — literal). */
export interface ChatRules {
  /** Закрытые целиком: SHEBERHANA_HOME, `~/.claude/projects`, другие проекты (и лежащие выше своего). */
  deny: string[];
  /** Свой проект — открыт обратно на чтение (может лежать внутри закрытого: другого проекта выше или SHEBERHANA_HOME). */
  own: string[];
  /** Свой проект закрыт на запись: ход чата только читает. Пусто, если в нём лежит `~/.claude` (см. chatSandboxRules). */
  ownNoWrite: string[];
  /** Закрытые, что лежат внутри своего проекта, — закрыты снова. */
  denyInOwn: string[];
  /** Папки хода (чат, kbDir) и своя папка Claude Code — открыты на чтение и запись последними. */
  allow: string[];
  /**
   * Только метаданные (stat, realpath, переход по ссылке), не список и не чтение: папки над своим проектом и папками
   * хода внутри закрытых и закрытые пути, которые сами — симлинки (SHEBERHANA_HOME через ссылку).
   */
  metadata: string[];
}

/**
 * Формы пути для Seatbelt (он сравнивает настоящий путь): как задан (абсолютный), realpath, если путь есть, и
 * realpath папки + имя (папки ещё нет, а её родитель — симлинк, например /var → /private/var).
 */
export function pathForms(p: string): string[] {
  const abs = path.resolve(p);
  const out = new Set([abs, ...linkTargets(abs)]);
  try {
    out.add(path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)));
  } catch {
    // родителя нет — хватит заданной формы
  }
  return [...out];
}

/** Имя папки Claude Code для проекта в `~/.claude/projects/`: каждый символ, кроме латиницы и цифр, — «-». */
export function claudeProjectDirName(dir: string): string {
  return path.resolve(dir).replace(/[^a-zA-Z0-9]/g, "-");
}

/** `a` лежит внутри `b` или совпадает с ним. Папка с именем на «..» (`..backup`) — внутри: выход наверх — только `..` целиком. */
export function within(a: string, b: string): boolean {
  const rel = path.relative(b, a);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Правила профиля хода чата: закрыты SHEBERHANA_HOME целиком (база доски с -wal/-shm, backups/, logs/, планы, чужие
 * чаты), `~/.claude/projects/` (память и сессии Claude Code всех проектов) и папки других проектов — и те, что лежат
 * выше своего (их прочие подпапки тоже чужие). Свой проект открыт обратно только на чтение (он может лежать внутри
 * другого проекта или SHEBERHANA_HOME) и закрыт на запись; закрытое внутри своего проекта закрыто снова, затем открыты на
 * чтение и запись папки хода (`iso.allow`: папка чата и kbDir) и своя папка Claude Code (по пути проекта: там сессии
 * claude). Папкам над открытыми, если они внутри закрытых, — только метаданные: stat и realpath пути работают, список и
 * чтение файлов — нет. Закрытый путь — симлинк (SHEBERHANA_HOME через ссылку): переход по ссылке — тоже метаданные, иначе
 * путь через ссылку к папке чата не открылся бы; цель ссылки закрыта своим правилом. Другой проект по тому же пути,
 * что свой, не закрывается.
 *
 * Что не защищено: прочие файлы `~/.claude/` (history.jsonl и др. — нужны самому claude), пути проектов вне
 * таблицы projects; папка Claude Code для очень длинного пути (claude укорачивает имя хэшем) не откроется; метаданные
 * (имя, размер, время) папок над своим проектом внутри закрытых. Свой проект, в котором лежит `~/.claude` или
 * `~/.claude.json` (проект — домашняя папка или выше), на запись не закрывается: claude пишет туда своё состояние.
 */
export function chatSandboxRules(home: string, userHome: string, iso: ChatIsolation): ChatRules {
  const own = pathForms(iso.projectDir);
  const claudeProjects = pathForms(path.join(userHome, ".claude", "projects"));
  const deny = new Set([...pathForms(home), ...claudeProjects]);
  for (const other of iso.otherProjects) {
    for (const f of pathForms(other)) {
      if (!own.some((o) => path.relative(o, f) === "")) deny.add(f);
    }
  }
  const denyInOwn = [...deny].filter((d) => own.some((o) => within(d, o) && path.relative(o, d) !== ""));
  const claudeState = [".claude", ".claude.json"].flatMap((f) => pathForms(path.join(userHome, f)));
  const ownNoWrite = own.some((o) => claudeState.some((c) => within(c, o))) ? [] : own;
  const allow = new Set<string>();
  for (const a of iso.allow) for (const f of pathForms(a)) allow.add(f);
  for (const c of claudeProjects) for (const o of own) allow.add(path.join(c, claudeProjectDirName(o)));
  const metadata = new Set(ancestorDirs([...own, ...allow]).filter((a) => [...deny].some((d) => within(a, d))));
  for (const d of deny) if (isLink(d)) metadata.add(d);
  return { deny: [...deny], own, ownNoWrite, denyInOwn, allow: [...allow], metadata: [...metadata] };
}
