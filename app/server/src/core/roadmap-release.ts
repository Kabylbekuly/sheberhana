import type { DatabaseSync } from "node:sqlite";
import type { RoadmapItem } from "@sheberhana/shared";
import { getProject } from "../db/projects.ts";
import { getRoadmapItem, listRoadmapItems, roadmapLinks, roadmapTaskFacts, updateRoadmapItem } from "../db/roadmap.ts";
import type { RoadmapTaskFacts } from "../db/roadmap.ts";
import { withTx } from "../db/tx.ts";
import { git } from "../git/exec.ts";
import type { ExecResult, RunOpts } from "../git/exec.ts";
import { commitFileOnMain } from "../git/release-commit.ts";
import { changelogDate, insertChangelogSection, releaseNumber, releaseTagName } from "./changelog-file.ts";
import { BoardError } from "./errors.ts";

// Релиз версии дорожной карты: сборка раздела CHANGELOG.md, коммит на основную ветку и аннотированный тег.
// Реэкспортируется из core/roadmap.ts.

const AREA_GROUPS: { area: string; title: string }[] = [
  { area: "SERVER", title: "Сервис" },
  { area: "WEB", title: "Сайт" },
  { area: "DOCS", title: "Документы" },
];

/** Текст поля данных в одну строку: переводы строк и пробелы схлопываются, чтобы ни одна строка раздела не начиналась с «## ». */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Список изменений версии: влитые задачи по областям SERVER / WEB / DOCS / прочее, внутри — по времени слияния. */
export function buildChangelog(version: RoadmapItem, tasks: RoadmapTaskFacts[], time: string): string {
  const merged = tasks.filter((t) => t.merged).sort((a, b) => a.merged!.localeCompare(b.merged!) || a.id.localeCompare(b.id));
  const goal = oneLine(version.goal);
  const title = oneLine(version.title);
  const lead = goal ? `**${title}.** ${goal}` : `**${title}.**`;
  const lines = [`## ${releaseNumber(version.key)} — ${changelogDate(time)}`, "", lead];
  const known = new Set(AREA_GROUPS.map((g) => g.area));
  const groups = [
    ...AREA_GROUPS.map((g) => ({ title: g.title, list: merged.filter((t) => t.area === g.area) })),
    { title: "Прочее", list: merged.filter((t) => !known.has(t.area)) },
  ];
  for (const g of groups) {
    if (g.list.length === 0) continue;
    lines.push("", `### ${g.title}`, "");
    for (const t of g.list) lines.push(`- ${oneLine(t.title)} (${t.id})`);
  }
  if (merged.length === 0) lines.push("", "Влитых задач нет.");
  return lines.join("\n") + "\n";
}

export interface ReleaseResult {
  item: RoadmapItem;
  tag: string;
  forced: string[];
}

interface ReleaseState {
  version: RoadmapItem;
  unmerged: string[];
  changelog: string;
}

/** Задачи самой версии и её вех в порядке карты (версия, затем вехи по position, id). */
function versionTaskIds(db: DatabaseSync, projectId: number, versionId: number): string[] {
  const items = listRoadmapItems(db, projectId);
  const links = roadmapLinks(db, projectId);
  const tasksOf = new Map<number, string[]>();
  for (const [task, item] of links) {
    const list = tasksOf.get(item) ?? [];
    list.push(task);
    tasksOf.set(item, list);
  }
  const milestones = items.filter((m) => m.parent_id === versionId);
  return [...(tasksOf.get(versionId) ?? []), ...milestones.flatMap((m) => tasksOf.get(m.id) ?? [])];
}

/** Состав версии и её вех, проверка невлитых и changelog — по текущему состоянию базы. */
function releaseState(db: DatabaseSync, projectId: number, itemId: number, force: boolean, time: string): ReleaseState {
  const version = Number.isSafeInteger(itemId) ? getRoadmapItem(db, projectId, itemId) : undefined;
  if (!version) throw new BoardError("not_found", `Элемент карты ${itemId} не найден`);
  if (version.kind !== "version") throw new BoardError("bad_request", "Релиз бывает только у версии, не у вехи");
  if (version.status === "released") throw new BoardError("conflict", `Версия ${version.key} уже выпущена (${version.tag ?? ""})`);
  const ids = versionTaskIds(db, projectId, version.id);
  const facts = roadmapTaskFacts(db, projectId);
  const tasks = ids.map((t) => facts.get(t)).filter((t): t is RoadmapTaskFacts => t !== undefined);
  const unmerged = tasks.filter((t) => !t.merged && t.status !== "old").map((t) => t.id);
  if (unmerged.length > 0 && !force) {
    throw new BoardError("conflict", `В версии ${version.key} есть невлитые задачи: ${unmerged.join(", ")}. Релиз без них — force: true`);
  }
  return { version, unmerged, changelog: buildChangelog(version, tasks, time) };
}

/** Замок вокруг коммита записи и тега: в сервисе — очередь слияния проекта (mergeQueue.exclusive). */
export type ReleaseSerialize = <T>(job: () => Promise<T>) => Promise<T>;

export interface ReleaseOpts {
  force?: boolean | undefined;
  time: string;
  git?: GitRunner;
  /** по умолчанию — сразу job(): без замка */
  serialize?: ReleaseSerialize | undefined;
  /** файл списка изменений относительно корня репозитория; по умолчанию CHANGELOG.md */
  changelogFile?: string | undefined;
}

/**
 * Релиз версии: все задачи версии и её вех влиты (иначе отказ, если не force); раздел changelog из влитых задач
 * коммитом «Release vX.Y.Z» в CHANGELOG.md на основной ветке, аннотированный тег v<key> на этом коммите (без push);
 * статус released. Папку проекта не трогает: коммит идёт в отдельной рабочей копии (git/release-commit.ts).
 * Состав версии читается заново после каждого ожидания git: сообщение тега — по составу после проверок git,
 * а запись released — в транзакции, которая сверяет состав ещё раз; разошёлся — тег снимается, релиз отказывает.
 */
export async function releaseVersion(db: DatabaseSync, projectId: number, itemId: number, opts: ReleaseOpts): Promise<ReleaseResult> {
  // Один релиз версии за раз: иначе второй, упав на git tag, снял бы метку «в процессе» первого.
  let running = releasing.get(db);
  if (!running) releasing.set(db, (running = new Set()));
  const key = `${projectId}:${itemId}`;
  if (running.has(key)) throw new BoardError("conflict", "Релиз этой версии уже идёт: дождитесь его окончания");
  running.add(key);
  try {
    return await releaseOnce(db, projectId, itemId, {
      force: opts.force === true,
      time: opts.time,
      git: opts.git ?? git,
      serialize: opts.serialize ?? ((job) => job()),
      changelogFile: opts.changelogFile ?? CHANGELOG_FILE,
    });
  } finally {
    running.delete(key);
  }
}

const CHANGELOG_FILE = "CHANGELOG.md";

/** Запуск git в каталоге проекта; подменяется только в тестах, чтобы вклиниться между шагами релиза. */
export type GitRunner = (cwd: string, args: string[], opts?: RunOpts) => Promise<ExecResult>;

/** Предел на каждый вызов git релиза, как в остальном сервисе: зависший git (подпись тега) не держит метку «в процессе». */
export const GIT_TIMEOUT_MS = 60_000;
const GIT_OPTS: RunOpts = { timeoutMs: GIT_TIMEOUT_MS };

const releasing = new WeakMap<DatabaseSync, Set<string>>();

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface ReleaseRun {
  force: boolean;
  time: string;
  git: GitRunner;
  serialize: ReleaseSerialize;
  changelogFile: string;
}

/**
 * Коммит основной ветки (от `head` вниз), который добавил в файл раздел ровно с этим текстом: последний коммит,
 * где число вхождений текста изменилось (git log -S). Не нашёлся — отказ: тег на нынешний main
 * захватил бы задачи, влитые после раздела.
 */
async function sectionCommit(
  git: GitRunner,
  repo: string,
  head: string,
  file: string,
  section: string,
  tag: string,
  projectId: number,
): Promise<string> {
  const text = section.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\n+$/, ""); // как его вставляет insertChangelogSection
  const r = await git(repo, ["log", "-1", "--format=%H", `-S${text}`, head, "--", file], GIT_OPTS);
  const sha = r.stdout.trim();
  if (r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  console.error(`релиз ${tag} (проект ${projectId}): раздел уже в ${file}, но коммит раздела не найден — git log код ${r.code} ${r.stderr.trim()}`);
  throw new BoardError("conflict", `Раздел ${tag} уже в ${file}, но коммит, который его добавил, не найден: тег не поставлен, подробности — в журнале сервиса`);
}

async function releaseOnce(db: DatabaseSync, projectId: number, itemId: number, run: ReleaseRun): Promise<ReleaseResult> {
  const { force, git } = run;
  const opts = { time: run.time };
  const first = releaseState(db, projectId, itemId, force, opts.time); // быстрый отказ до git
  const project = getProject(db, projectId);
  if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);

  const tag = releaseTagName(first.version.key);
  const exists = await git(project.path, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], GIT_OPTS);
  const branch = await git(project.path, ["rev-parse", "-q", "--verify", `refs/heads/${project.main_branch}^{commit}`], GIT_OPTS);
  if (branch.code !== 0) throw new BoardError("bad_request", `Нет основной ветки ${project.main_branch}`);

  // пока ждали git, задачи могли привязать или влить, а версию — переименовать: перечитываем
  const state = releaseState(db, projectId, itemId, force, opts.time);
  if (state.version.key !== first.version.key) {
    throw new BoardError("conflict", `Ключ версии сменился во время релиза (${first.version.key} → ${state.version.key}): повторите релиз`);
  }
  // Тег уже есть: свой (прошлый релиз записал метку tag и упал до released) — ставится заново поверх,
  // чужой — отказ. Метка «в процессе» пишется в базу до git tag: падение процесса между тегом и записью
  // released не оставляет тег, о котором база не знает.
  const resume = exists.code === 0;
  if (resume && state.version.tag !== tag) {
    // Чужой для базы тег: если он в истории основной ветки — версия уже выпущена им, тег не трогаем.
    const anc = await git(project.path, ["merge-base", "--is-ancestor", `refs/tags/${tag}^{commit}`, branch.stdout.trim()], GIT_OPTS);
    if (anc.code !== 0) throw new BoardError("conflict", `Тег ${tag} уже есть в репозитории проекта`);
    // сообщение есть только у аннотированного тега: у лёгкого %(contents) — это сообщение коммита
    const msg = await git(project.path, ["tag", "-l", "--format=%(objecttype)%0a%(contents)", tag], GIT_OPTS);
    const [kind = "", ...rest] = msg.stdout.split("\n");
    const text = rest.join("\n").trim();
    const fromTag = msg.code === 0 && kind === "tag" && text !== "" ? text + "\n" : state.changelog;
    const item = withTx(db, () => {
      const now = releaseState(db, projectId, itemId, force, opts.time); // состав и ключ — после последнего ожидания
      if (now.version.key !== first.version.key) {
        throw new BoardError("conflict", `Ключ версии сменился во время релиза (${first.version.key} → ${now.version.key}): повторите релиз`);
      }
      return { written: updateRoadmapItem(db, projectId, itemId, { status: "released", tag, released_at: opts.time, changelog: fromTag, updated: opts.time })!, unmerged: now.unmerged };
    });
    return { item: item.written, tag, forced: item.unmerged };
  }
  if (!resume) updateRoadmapItem(db, projectId, itemId, { tag, updated: opts.time });
  const clearMark = (): void => {
    try {
      const cur = getRoadmapItem(db, projectId, itemId);
      if (cur && cur.status !== "released" && cur.tag === tag) updateRoadmapItem(db, projectId, itemId, { tag: null, updated: opts.time });
    } catch {
      // метка осталась — не беда: повтор релиза примет свой тег
    }
  };

  // Всё, что дальше, — под замком очереди слияния: состав и changelog, SHA основной ветки, коммит раздела,
  // тег и запись released. Слияние задачи, пока релиз ждал замок, уже в составе; во время коммита и тега
  // слияний нет. Свой тег уже стоит (resume): файл не пишется, тег переставляется на нынешний main.
  // Повтор после сбоя второго коммита не делает: раздел с тем же номером заменяется тем же текстом,
  // а тег встаёт на коммит, который этот раздел добавил (sectionCommit), даже если main с тех пор ушёл вперёд.
  return run.serialize(async () => {
    let changelog: string;
    let target: string;
    try {
      const locked = releaseState(db, projectId, itemId, force, opts.time); // состав — после ожидания замка
      if (locked.version.key !== first.version.key) {
        throw new BoardError("conflict", `Ключ версии сменился во время релиза (${first.version.key} → ${locked.version.key}): повторите релиз`);
      }
      changelog = locked.changelog;
      if (resume) {
        const head = await git(project.path, ["rev-parse", "-q", "--verify", `refs/heads/${project.main_branch}^{commit}`], GIT_OPTS);
        if (head.code !== 0) throw new BoardError("bad_request", `Нет основной ветки ${project.main_branch}`);
        target = head.stdout.trim();
      } else {
        let committed: { sha: string; changed: boolean };
        try {
          committed = await commitFileOnMain({
            repo: project.path,
            main: project.main_branch,
            file: run.changelogFile,
            update: (old) => insertChangelogSection(old, changelog),
            message: `Release ${tag}`,
          });
        } catch (err) {
          console.error(`релиз ${tag} (проект ${projectId}): раздел в ${run.changelogFile} не закоммичен — ${errText(err)}`);
          throw new BoardError(
            "conflict",
            `Раздел ${tag} в ${run.changelogFile} не закоммичен: основная ветка не сдвинута (незакоммиченные правки в папке проекта?), подробности — в журнале сервиса`,
          );
        }
        // Раздел уже был записан (прошлый релиз упал после коммита): тег — на коммит, добавивший раздел,
        // а не на нынешний main, куда после него могли влиться задачи не из этого раздела.
        target = committed.changed ? committed.sha : await sectionCommit(git, project.path, committed.sha, run.changelogFile, changelog, tag, projectId);
      }
    } catch (err) {
      if (!resume) clearMark(); // коммита нет — тега нет — и метки нет
      throw err;
    }

    const r = await git(project.path, ["tag", "-a", ...(resume ? ["-f"] : []), "--cleanup=verbatim", tag, "-m", changelog, target], GIT_OPTS);
    if (r.code !== 0) {
      if (!resume) clearMark(); // тега нет — и метки нет; коммит раздела остаётся, повтор его не задвоит
      console.error(`релиз ${tag} (проект ${projectId}): git tag код ${r.code} — ${r.stderr.trim()}`);
      throw new BoardError("conflict", `Тег ${tag} не поставлен: git tag завершился с кодом ${r.code}`);
    }

    // Тег и запись в базе — одно действие: не записалось — тег и метка снимаются, иначе повтор упрётся в «Тег уже есть».
    try {
      return withTx(db, () => {
        // состав сверяется в той же транзакции, что и запись: изменения за время git (привязка задач) не теряются
        const now = releaseState(db, projectId, itemId, force, opts.time);
        if (now.version.key !== first.version.key || now.changelog !== changelog) {
          throw new BoardError("conflict", `Состав версии ${first.version.key} изменился во время релиза: повторите релиз`);
        }
        const written = updateRoadmapItem(db, projectId, itemId, {
          status: "released",
          tag,
          released_at: opts.time,
          changelog,
          updated: opts.time,
        })!;
        return { item: written, tag, forced: now.unmerged };
      });
    } catch (err) {
      const undo = await git(project.path, ["tag", "-d", tag], GIT_OPTS);
      if (undo.code === 0) {
        clearMark();
        throw err;
      }
      // не снялся — метка остаётся, повтор примет свой тег
      console.error(`релиз ${tag} (проект ${projectId}): git tag -d код ${undo.code} — ${undo.stderr.trim()}`);
      throw new BoardError(
        "conflict",
        `Версия ${first.version.key} не записана как выпущенная, а тег ${tag} снять не удалось (git tag -d, код ${undo.code}) — удалите его руками`,
      );
    }
  });
}
