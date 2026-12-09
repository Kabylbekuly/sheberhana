import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon, FileWarningIcon, MessageSquarePlusIcon, RefreshCwIcon } from "lucide-react";
import { RETURN_COMMENT_MAX } from "@sheberhana/shared";
import type { DiffFile, FindingSeverity, LensFinding, ReturnComment, Task, TaskDiff } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, ErrorState, IconButton, LoadingState } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { subscribeEvents } from "../../../events.ts";
import { diffKey, getTaskDiff } from "./api.ts";
import { useReturnDrafts } from "./drafts.ts";
import type { CommentSpot, ReturnDrafts } from "./drafts.ts";
import {
  LENS_LABEL,
  SEVERITY_LABEL,
  findingsSummary,
  groupFindingsByLine,
  groupFindingsByPath,
  maxSeverity,
} from "./findings.ts";
import { lineKinds, lineNumbers, splitPatch } from "./patch.ts";
import type { LineKind, LineNo, PatchChunk } from "./patch.ts";
import { ReviewPanel, spotLabel } from "./ReviewPanel.tsx";
import { outOfScope } from "../side/scope.ts";

/** Больше стольких файлов — блоки диффа свёрнуты по умолчанию. */
export const COLLAPSE_OVER = 20;

const KIND: Record<DiffFile["status"], { sign: string; label: string; tone: string }> = {
  added: { sign: "A", label: "добавлен", tone: "border-success/40 bg-success/15 text-success" },
  modified: { sign: "M", label: "изменён", tone: "border-warning/40 bg-warning/15 text-warning" },
  deleted: { sign: "D", label: "удалён", tone: "border-destructive/40 bg-destructive/15 text-destructive" },
  renamed: { sign: "R", label: "переименован", tone: "border-info/40 bg-info/15 text-info" },
  other: { sign: "?", label: "другое", tone: "border-border bg-muted text-muted-foreground" },
};

/** Фон и цвет строк диффа — токенами темы с прозрачностью, читаемо в обеих темах. */
const LINE: Record<LineKind, string> = {
  add: "bg-success/15",
  del: "bg-destructive/15",
  hunk: "bg-info/10 text-info",
  meta: "font-semibold text-muted-foreground",
  ctx: "",
};

const SEVERITY_BADGE: Record<FindingSeverity, string> = {
  critical: "border-destructive/40 bg-destructive/15 text-destructive hover:bg-destructive/25",
  major: "border-warning/40 bg-warning/15 text-warning hover:bg-warning/25",
  minor: "border-border bg-muted text-muted-foreground hover:bg-accent",
};

const SEVERITY_BORDER: Record<FindingSeverity, string> = {
  critical: "border-l-destructive",
  major: "border-l-warning",
  minor: "border-l-info",
};

const SEVERITY_PANEL: Record<FindingSeverity, string> = {
  critical: "border-l-destructive bg-destructive/10 text-destructive",
  major: "border-l-warning bg-warning/10 text-warning",
  minor: "border-l-info bg-info/10 text-info",
};

const SEVERITY_SUMMARY: Record<FindingSeverity, string> = {
  critical: "font-medium text-destructive",
  major: "font-medium text-warning",
  minor: "text-muted-foreground",
};

export function sourceText(d: Pick<TaskDiff, "source" | "base" | "head">): string {
  switch (d.source) {
    case "worktree":
      return t("рабочая копия (вместе с незакоммиченным) · {base}…{head}", { base: d.base, head: d.head });
    case "branch":
      return t("ветка {head} от {base}", { head: d.head, base: d.base });
    case "merged":
      return t("влито коммитом {head}", { head: d.head });
    case "none":
      return t("изменений нет: ветки нет и задача не влита");
  }
}

function Counts({ added, removed }: { added: number | null; removed: number | null }) {
  if (added === null || removed === null) {
    return <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{t("двоичный")}</span>;
  }
  return (
    <span className="shrink-0 font-mono text-xs whitespace-nowrap">
      <span className="text-success">+{added}</span> <span className="text-destructive">−{removed}</span>
    </span>
  );
}

function FilePath({ file, className }: { file: Pick<DiffFile, "path" | "old_path">; className?: string }) {
  const text = file.old_path && file.old_path !== file.path ? `${file.old_path} → ${file.path}` : file.path;
  return <span className={cn("min-w-0 font-mono text-xs break-all", className)}>{text}</span>;
}

function totals(files: DiffFile[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    added += f.added ?? 0;
    removed += f.removed ?? 0;
  }
  return { added, removed };
}

type Chunk = PatchChunk & { kinds: LineKind[]; nums: LineNo[] };

/** Переход к строке из списка замечаний; `n` растёт с каждым нажатием, чтобы повторный переход сработал. */
export interface Jump {
  spot: CommentSpot;
  n: number;
}

/** Можно ли принимать задачу: закрыта, но ещё не влита. */
export function canReview(task: Pick<Task, "status" | "merged"> | undefined): boolean {
  return task !== undefined && task.status === "done" && !task.merged;
}

const lineKey = (s: CommentSpot) => `${s.side}:${s.line}`;

/** Место замечания у строки: новая версия — добавленная и контекст, старая — удалённая; у прочих строк его нет. */
function spotOf(path: string, kind: LineKind, no: LineNo): CommentSpot | null {
  if ((kind === "add" || kind === "ctx") && no.new !== undefined) return { path, side: "new", line: no.new };
  if (kind === "del" && no.old !== undefined) return { path, side: "old", line: no.old };
  return null;
}

const lineButtonLabel = (s: CommentSpot) =>
  s.side === "old" ? t("Замечание к удалённой строке {line}", { line: s.line }) : t("Замечание к строке {line}", { line: s.line });

/** Поле замечания под строкой: «Сохранить» (и Cmd/Ctrl+Enter) / «Отмена» (и Esc). */
function CommentEditor({
  spot,
  initial,
  onSave,
  onCancel,
}: {
  spot: CommentSpot;
  initial: string;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const blank = value.trim() === "";
  const save = () => {
    if (!blank) onSave(value.trim());
  };
  return (
    <form
      className="m-0 flex flex-col gap-1.5"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <Textarea
        autoFocus
        rows={2}
        aria-label={t("Замечание к {spot}", { spot: spotLabel(spot) })}
        placeholder={t("Что не так в этой строке")}
        maxLength={RETURN_COMMENT_MAX}
        className="[field-sizing:fixed] resize-y bg-background"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("Отмена")}
        </Button>
        <Button type="submit" size="sm" disabled={blank}>
          {t("Сохранить")}
        </Button>
      </div>
    </form>
  );
}

/** Метки находок линз у строки: клик раскрывает текст находки под строкой, как комментарий владельца. */
function FindingBadges({
  lineFindings,
  lineKey: lk,
  open,
  onToggle,
}: {
  lineFindings: LensFinding[];
  lineKey: string;
  open: Record<string, boolean>;
  onToggle: (id: string) => void;
}) {
  return (
    <span className="ml-2 inline-flex items-center gap-1 align-middle font-sans whitespace-normal">
      {lineFindings.map((f, fi) => {
        const fid = `${lk}:${fi}`;
        const expanded = open[fid] ?? false;
        const lens = t(LENS_LABEL[f.lens]);
        const sev = t(SEVERITY_LABEL[f.severity]);
        return (
          <button
            key={fid}
            type="button"
            data-lens-badge={f.lens}
            data-severity={f.severity}
            aria-expanded={expanded}
            aria-label={t("{lens}, {severity} — строка {line}", { lens, severity: sev, line: f.line })}
            onClick={() => onToggle(fid)}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0 text-[11px] leading-[1.4] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
              SEVERITY_BADGE[f.severity],
            )}
          >
            <span>{lens}</span>
            <span aria-hidden="true" className="opacity-70">
              ·
            </span>
            <span>{sev}</span>
          </button>
        );
      })}
    </span>
  );
}

/** Раскрытые тексты находок линз под строкой диффа. */
function FindingPanels({
  lineFindings,
  lineKey: lk,
  open,
  onToggle,
}: {
  lineFindings: LensFinding[];
  lineKey: string;
  open: Record<string, boolean>;
  onToggle: (id: string) => void;
}) {
  return (
    <>
      {lineFindings.map((f, fi) => {
        const fid = `${lk}:${fi}`;
        if (!open[fid]) return null;
        return (
          <div
            key={fid}
            data-lens-finding={lk}
            data-lens={f.lens}
            data-severity={f.severity}
            className={cn(
              "sticky left-0 box-border w-full max-w-2xl border-l-2 px-2.5 py-1.5 font-sans text-ui leading-relaxed whitespace-normal",
              SEVERITY_PANEL[f.severity],
            )}
          >
            <div className="mb-0.5 flex items-center justify-between gap-2 text-xs">
              <span className="font-medium">
                {t(LENS_LABEL[f.lens])} · {t(SEVERITY_LABEL[f.severity])}
              </span>
              <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => onToggle(fid)}>
                {t("Свернуть")}
              </Button>
            </div>
            <p className="m-0 break-words whitespace-pre-wrap text-foreground">{f.text}</p>
          </div>
        );
      })}
    </>
  );
}

/** Строки файла без режима приёмки: с метками и раскрытием находок линз, если они есть. */
function ReadOnlyLines({ chunk, findings }: { chunk: Chunk; findings: LensFinding[] }) {
  const [openFindings, setOpenFindings] = useState<Record<string, boolean>>({});
  const byLine = useMemo(() => groupFindingsByLine(findings), [findings]);
  const toggleFinding = (id: string) => setOpenFindings((o) => ({ ...o, [id]: !o[id] }));

  return (
    <>
      {chunk.lines.map((l, i) => {
        const kind = chunk.kinds[i]!;
        const spot = spotOf(chunk.path, kind, chunk.nums[i] ?? {});
        const key = spot ? lineKey(spot) : null;
        const lineFindings = spot && spot.side === "new" ? (byLine.get(spot.line) ?? []) : [];
        const topSev = maxSeverity(lineFindings);
        return (
          <Fragment key={i}>
            <div
              data-kind={kind}
              data-line={key ?? undefined}
              data-finding={topSev}
              className={cn(
                "whitespace-pre",
                topSev ? cn("border-l-2 pr-2.5 pl-2", SEVERITY_BORDER[topSev]) : "px-2.5",
                LINE[kind],
              )}
            >
              {l === "" ? " " : l}
              {key && lineFindings.length > 0 ? (
                <FindingBadges lineFindings={lineFindings} lineKey={key} open={openFindings} onToggle={toggleFinding} />
              ) : null}
            </div>
            {key && lineFindings.length > 0 ? (
              <FindingPanels lineFindings={lineFindings} lineKey={key} open={openFindings} onToggle={toggleFinding} />
            ) : null}
          </Fragment>
        );
      })}
    </>
  );
}

/** Строки файла в режиме приёмки: у строк кода — кнопка замечания, под строкой — находки линз и замечание или поле ввода. */
function ReviewLines({ chunk, drafts, findings }: { chunk: Chunk; drafts: ReturnDrafts; findings: LensFinding[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [openFindings, setOpenFindings] = useState<Record<string, boolean>>({});
  const mine = useMemo(() => {
    const m = new Map<string, ReturnComment>();
    for (const c of drafts.draft.comments) if (c.path === chunk.path) m.set(lineKey(c), c);
    return m;
  }, [drafts.draft.comments, chunk.path]);
  const byLine = useMemo(() => groupFindingsByLine(findings), [findings]);
  const toggleFinding = (id: string) => setOpenFindings((o) => ({ ...o, [id]: !o[id] }));

  return (
    <>
      {chunk.lines.map((l, i) => {
        const kind = chunk.kinds[i]!;
        const spot = spotOf(chunk.path, kind, chunk.nums[i] ?? {});
        const key = spot ? lineKey(spot) : null;
        const saved = key ? mine.get(key) : undefined;
        const isEditing = key !== null && editing === key;
        const lineFindings = spot && spot.side === "new" ? (byLine.get(spot.line) ?? []) : [];
        const topSev = maxSeverity(lineFindings);
        return (
          <Fragment key={i}>
            <div
              data-kind={kind}
              data-line={key ?? undefined}
              data-commented={saved ? "" : undefined}
              data-finding={topSev}
              className={cn(
                "group/line border-l-2 border-l-transparent pr-2.5 pl-7 whitespace-pre",
                LINE[kind],
                topSev && SEVERITY_BORDER[topSev],
                saved && "border-l-warning",
              )}
            >
              {spot ? (
                <button
                  type="button"
                  aria-label={lineButtonLabel(spot)}
                  title={lineButtonLabel(spot)}
                  aria-expanded={isEditing}
                  onClick={() => setEditing(isEditing ? null : key)}
                  className={cn(
                    "sticky left-1 m-0 mr-2 -ml-6 inline-flex h-[1.45em] w-4 cursor-pointer items-center justify-center rounded-sm border-0 bg-primary p-0 align-top text-primary-foreground opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                    (saved || isEditing) && "opacity-100",
                  )}
                >
                  <MessageSquarePlusIcon aria-hidden="true" className="size-3" />
                </button>
              ) : null}
              {l === "" ? " " : l}
              {key && lineFindings.length > 0 ? (
                <FindingBadges lineFindings={lineFindings} lineKey={key} open={openFindings} onToggle={toggleFinding} />
              ) : null}
            </div>
            {key && lineFindings.length > 0 ? (
              <FindingPanels lineFindings={lineFindings} lineKey={key} open={openFindings} onToggle={toggleFinding} />
            ) : null}
            {spot && (saved || isEditing) ? (
              <div
                data-line-comment={key ?? undefined}
                className="sticky left-0 box-border w-full max-w-2xl border-l-2 border-l-warning bg-warning/10 px-2.5 py-1.5 font-sans text-ui leading-relaxed whitespace-normal"
              >
                {isEditing ? (
                  <CommentEditor
                    spot={spot}
                    initial={saved?.text ?? ""}
                    onCancel={() => setEditing(null)}
                    onSave={(text) => {
                      drafts.setComment({ ...spot, text });
                      setEditing(null);
                    }}
                  />
                ) : saved ? (
                  <div className="flex min-w-0 items-start gap-2">
                    <p className="m-0 min-w-0 flex-1 break-words whitespace-pre-wrap">{saved.text}</p>
                    <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => setEditing(key)}>
                      {t("Изменить")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="shrink-0"
                      aria-label={t("Убрать замечание к {spot}", { spot: spotLabel(spot) })}
                      onClick={() => drafts.removeComment(spot)}
                    >
                      {t("Убрать")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </Fragment>
        );
      })}
    </>
  );
}

/** Обёртка: хук черновика вызывается только в режиме приёмки. */
function ReviewChunk({ chunk, pid, taskId, findings }: { chunk: Chunk; pid: number; taskId: string; findings: LensFinding[] }) {
  const drafts = useReturnDrafts(pid, taskId);
  return <ReviewLines chunk={chunk} drafts={drafts} findings={findings} />;
}

function DiffBody({
  diff,
  review,
  jump,
  scope,
}: {
  diff: TaskDiff;
  review?: { pid: number; taskId: string };
  jump?: Jump | null;
  /** scope задачи: файлы вне него отмечены в списке. */
  scope?: string[] | undefined;
}) {
  const chunks = useMemo(
    () =>
      splitPatch(diff.patch).map((c): Chunk => {
        const kinds = lineKinds(c.lines);
        return { ...c, kinds, nums: lineNumbers(c.lines, kinds) };
      }),
    [diff.patch],
  );
  const byPath = useMemo(() => {
    const m = new Map<string, PatchChunk>();
    for (const c of chunks) m.set(c.path, c);
    return m;
  }, [chunks]);
  const fileByPath = useMemo(() => new Map(diff.files.map((f) => [f.path, f])), [diff.files]);
  const findingsByPath = useMemo(() => groupFindingsByPath(diff.findings ?? []), [diff.findings]);
  const unanchored = useMemo(() => {
    const list = diff.findings ?? [];
    if (list.length === 0) return [];
    const seen = new Set<string>();
    for (const c of chunks) {
      for (let i = 0; i < c.lines.length; i++) {
        const spot = spotOf(c.path, c.kinds[i]!, c.nums[i] ?? {});
        if (spot && spot.side === "new") seen.add(`${c.path}\n${spot.line}`);
      }
    }
    return list.filter((f) => !seen.has(`${f.path}\n${f.line}`));
  }, [chunks, diff.findings]);
  const defaultOpen = Math.max(chunks.length, diff.files.length) <= COLLAPSE_OVER;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const [scrollTo, setScrollTo] = useState<string | null>(null);

  useEffect(() => {
    if (scrollTo === null) return;
    blockRefs.current.get(scrollTo)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    setScrollTo(null);
  }, [scrollTo]);

  const isOpen = (path: string) => open[path] ?? defaultOpen;
  const toggle = (path: string) => setOpen((o) => ({ ...o, [path]: !(o[path] ?? defaultOpen) }));
  const reveal = (path: string) => {
    setOpen((o) => ({ ...o, [path]: true }));
    setScrollTo(path);
  };

  // переход к строке замечания: раскрыть файл, прокрутить к строке и поставить фокус на её кнопку
  const [lineTo, setLineTo] = useState<CommentSpot | null>(null);
  const seenJump = useRef(jump?.n ?? 0);
  useEffect(() => {
    if (!jump || jump.n === seenJump.current) return;
    seenJump.current = jump.n;
    setOpen((o) => ({ ...o, [jump.spot.path]: true }));
    setLineTo(jump.spot);
  }, [jump]);
  useEffect(() => {
    if (lineTo === null) return;
    const block = blockRefs.current.get(lineTo.path);
    const line = [...(block?.querySelectorAll<HTMLElement>("[data-line]") ?? [])].find(
      (el) => el.dataset.line === lineKey(lineTo),
    );
    if (line) {
      line.scrollIntoView?.({ behavior: "smooth", block: "center" });
      line.querySelector("button")?.focus({ preventScroll: true });
    } else {
      block?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
    setLineTo(null);
  }, [lineTo]);

  return (
    <div className="flex flex-col gap-3">
      <ul className="m-0 list-none divide-y divide-border rounded-md border p-0">
        {diff.files.map((f) => {
          const kind = KIND[f.status];
          const has = byPath.has(f.path);
          const fileFindings = findingsByPath.get(f.path) ?? [];
          const topSev = maxSeverity(fileFindings);
          return (
            <li key={f.path} data-diff-file="" className="flex min-w-0 items-center gap-2 px-2 py-1">
              <Badge
                variant="outline"
                title={t(kind.label)}
                aria-label={t(kind.label)}
                className={cn("size-4 shrink-0 rounded px-0 py-0 font-mono text-[10px] leading-none font-semibold", kind.tone)}
              >
                {kind.sign}
              </Badge>
              {has ? (
                <button
                  type="button"
                  className="m-0 min-w-0 flex-1 cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                  onClick={() => reveal(f.path)}
                >
                  <FilePath file={f} />
                </button>
              ) : (
                <FilePath file={f} className="flex-1" />
              )}
              {scope && outOfScope(f.path, scope) ? (
                <Badge
                  variant="outline"
                  data-out-of-scope=""
                  title={t("файл вне scope задачи")}
                  className="shrink-0 border-warning/40 bg-warning/15 px-1.5 text-[11px] font-medium text-warning"
                >
                  {t("вне scope")}
                </Badge>
              ) : null}
              {topSev ? (
                <Badge
                  variant="outline"
                  data-file-findings={fileFindings.length}
                  title={t("находок линз: {n}", { n: fileFindings.length })}
                  className={cn("shrink-0 px-1.5 text-[11px] font-medium", SEVERITY_BADGE[topSev])}
                >
                  {t("линзы: {n}", { n: fileFindings.length })}
                </Badge>
              ) : null}
              <Counts added={f.added} removed={f.removed} />
            </li>
          );
        })}
      </ul>
      {diff.truncated ? (
        <Alert role="note" className="border-warning/50 px-3 py-2 text-warning">
          <FileWarningIcon aria-hidden="true" />
          <AlertDescription className="text-warning">
            <span>
              {tNodes("дифф обрезан, полностью — {cmd} в репозитории", {
                cmd: (
                  <code key="cmd" className="font-mono">
                    git diff
                  </code>
                ),
              })}
            </span>
          </AlertDescription>
        </Alert>
      ) : null}
      {unanchored.length > 0 ? (
        <section
          aria-label={t("Находки вне текущего диффа")}
          data-unanchored-findings=""
          className="flex flex-col gap-1.5 rounded-md border bg-card p-2.5"
        >
          <div className="text-xs font-medium text-muted-foreground">{t("Находки вне строк текущего диффа")}</div>
          <ul className="m-0 list-none divide-y divide-border p-0">
            {unanchored.map((f, i) => (
              <li key={`${f.path}:${f.line}:${f.lens}:${i}`} className="flex flex-col gap-1 py-1.5 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-mono text-foreground">
                    {f.path}:{f.line}
                  </span>
                  <Badge variant="outline" className={cn("px-1.5 text-[11px] font-medium", SEVERITY_BADGE[f.severity])}>
                    {t(LENS_LABEL[f.lens])} · {t(SEVERITY_LABEL[f.severity])}
                  </Badge>
                </div>
                <p className="m-0 break-words whitespace-pre-wrap text-ui text-foreground">{f.text}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div className="flex flex-col gap-2">
        {chunks.map((c) => {
          const opened = isOpen(c.path);
          const file = fileByPath.get(c.path);
          const chunkFindings = findingsByPath.get(c.path) ?? [];
          const chunkSev = maxSeverity(chunkFindings);
          return (
            <section
              key={c.path}
              data-diff-block=""
              data-path={c.path}
              className="scroll-mt-3 overflow-hidden rounded-md border bg-card"
              ref={(el) => {
                if (el) blockRefs.current.set(c.path, el);
                else blockRefs.current.delete(c.path);
              }}
            >
              <div className="max-h-[70vh] overflow-auto">
                <button
                  type="button"
                  aria-expanded={opened}
                  onClick={() => toggle(c.path)}
                  className={cn(
                    "sticky top-0 left-0 z-10 m-0 flex w-full cursor-pointer items-center gap-2 border-0 bg-muted px-2.5 py-1.5 text-left text-ui text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    opened && "border-b",
                  )}
                >
                  <ChevronRightIcon
                    aria-hidden="true"
                    className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", opened && "rotate-90")}
                  />
                  <FilePath file={{ path: c.path, old_path: c.oldPath }} className="flex-1" />
                  {chunkSev ? (
                    <Badge
                      variant="outline"
                      className={cn("shrink-0 px-1.5 text-[11px] font-medium", SEVERITY_BADGE[chunkSev])}
                    >
                      {t("линзы: {n}", { n: chunkFindings.length })}
                    </Badge>
                  ) : null}
                  {file ? <Counts added={file.added} removed={file.removed} /> : null}
                </button>
                {opened ? (
                  <pre data-diff-code="" className="m-0 w-max min-w-full py-1.5 font-mono text-xs leading-[1.45]">
                    {review ? (
                      <ReviewChunk chunk={c} pid={review.pid} taskId={review.taskId} findings={chunkFindings} />
                    ) : (
                      <ReadOnlyLines chunk={c} findings={chunkFindings} />
                    )}
                  </pre>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Вкладка «Изменения». С `task` готовой, но не влитой задачи — режим приёмки: блок «Приёмка» над диффом
 * и кнопки замечаний у строк; иначе дифф только для чтения.
 */
export function DiffPanel({
  pid,
  taskId,
  task,
  embedded = false,
}: {
  pid: number;
  taskId: string;
  task?: Pick<Task, "status" | "merged"> & Partial<Pick<Task, "scope">>;
  /**
   * Внутри правой панели задачи: общее замечание и «Вернуть» — в кнопках решения сверху панели, поэтому блока
   * «Приёмка» здесь нет; замечания к строкам ставятся как обычно.
   */
  embedded?: boolean;
}) {
  const client = useQueryClient();
  const reviewing = canReview(task);
  const [jump, setJump] = useState<Jump | null>(null);
  const q = useQuery({ queryKey: diffKey(pid, taskId), queryFn: () => getTaskDiff(pid, taskId) });

  useEffect(
    () =>
      subscribeEvents((e) => {
        const mine =
          (e.type === "task.changed" && e.project_id === pid && e.task.id === taskId) ||
          (e.type === "run.finished" && e.run.project_id === pid && e.run.task_id === taskId);
        if (mine) void client.invalidateQueries({ queryKey: diffKey(pid, taskId) });
      }),
    [client, pid, taskId],
  );

  const d = q.data;
  const hasBody = d !== undefined && d.source !== "none" && !(d.files.length === 0 && d.patch === "");
  const sum = d ? totals(d.files) : null;
  const findingsSev = d?.findings ? maxSeverity(d.findings) : undefined;

  return (
    <section className="flex flex-col gap-3 text-ui" data-pid={pid} data-task={taskId}>
      <h2 className="sr-only">{t("Изменения в коде")}</h2>
      <header className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
        {d ? <span className="min-w-0 font-mono text-xs break-all text-muted-foreground">{sourceText(d)}</span> : null}
        {hasBody && sum ? (
          <span data-diff-total="" className="text-xs whitespace-nowrap text-muted-foreground">
            {t("файлов: {n}", { n: d.files.length })} ·{" "}
            <span className="font-mono">
              <span className="text-success">+{sum.added}</span> <span className="text-destructive">−{sum.removed}</span>
            </span>
          </span>
        ) : null}
        {d?.findings !== undefined ? (
          <span
            data-diff-findings=""
            className={cn("text-xs whitespace-nowrap", findingsSev ? SEVERITY_SUMMARY[findingsSev] : "text-muted-foreground")}
          >
            {findingsSummary(d.findings)}
          </span>
        ) : null}
        <IconButton
          label={t("обновить")}
          className="ml-auto"
          aria-busy={q.isFetching || undefined}
          onClick={() => void q.refetch()}
          icon={
            <RefreshCwIcon
              aria-hidden="true"
              className={cn(q.isFetching && "animate-spin motion-reduce:animate-none")}
            />
          }
        />
      </header>
      {reviewing && !embedded ? (
        <ReviewPanel pid={pid} taskId={taskId} onJump={(spot) => setJump((j) => ({ spot, n: (j?.n ?? 0) + 1 }))} />
      ) : null}
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState error={q.error} title={t("Не удалось загрузить изменения")} onRetry={() => void q.refetch()} />
      ) : q.data.source === "none" ? null : !hasBody ? (
        <EmptyState title={t("изменений в коде нет")} />
      ) : (
        <DiffBody
          key={`${q.data.base}…${q.data.head}`}
          diff={q.data}
          review={reviewing ? { pid, taskId } : undefined}
          jump={reviewing ? jump : null}
          scope={task?.scope}
        />
      )}
    </section>
  );
}
