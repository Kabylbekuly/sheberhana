import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon, FileIcon, FolderIcon } from "lucide-react";
import type { TaskTreeEntry } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { EmptyState, ErrorState, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getTaskFile, getTaskTree, qk } from "../../../api.ts";

const ROW =
  "m-0 flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent py-0.5 pr-1 text-left text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/** Одна папка дерева: записи грузятся, когда папку раскрыли. */
function Dir({
  pid,
  taskId,
  dir,
  depth,
  selected,
  onSelect,
}: {
  pid: number;
  taskId: string;
  dir: string;
  depth: number;
  selected: string | null;
  onSelect: (path: string) => void;
}) {
  const q = useQuery({ queryKey: qk.taskTree(pid, taskId, dir), queryFn: () => getTaskTree(pid, taskId, dir) });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (q.isPending) return <div style={{ paddingLeft: depth * 12 }} className="py-1 text-xs text-muted-foreground">{t("Загрузка…")}</div>;
  if (q.isError) return <ErrorState error={q.error} title={t("Не удалось прочитать папку")} onRetry={() => void q.refetch()} />;
  if (q.data.source === "none") return <EmptyState title={t("У задачи нет ни рабочей копии, ни ветки")} />;
  const pad = { paddingLeft: 4 + depth * 12 };
  return (
    <ul role={depth === 0 ? "tree" : "group"} aria-label={depth === 0 ? t("Файлы рабочей копии") : undefined} className="m-0 list-none p-0">
      {q.data.entries.map((e: TaskTreeEntry) =>
        e.kind === "dir" ? (
          <li key={e.path} role="treeitem" aria-expanded={!!open[e.path]}>
            <button type="button" className={ROW} style={pad} onClick={() => setOpen((o) => ({ ...o, [e.path]: !o[e.path] }))}>
              <ChevronRightIcon aria-hidden="true" className={cn("size-3 shrink-0 text-muted-foreground transition-transform", open[e.path] && "rotate-90")} />
              <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{e.name}</span>
            </button>
            {open[e.path] ? (
              <Dir pid={pid} taskId={taskId} dir={e.path} depth={depth + 1} selected={selected} onSelect={onSelect} />
            ) : null}
          </li>
        ) : (
          <li key={e.path} role="treeitem" aria-selected={selected === e.path}>
            <button
              type="button"
              data-file={e.path}
              className={cn(ROW, selected === e.path && "bg-accent font-medium")}
              style={{ paddingLeft: pad.paddingLeft + 15 }}
              onClick={() => onSelect(e.path)}
            >
              <FileIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{e.name}</span>
            </button>
          </li>
        ),
      )}
      {q.data.truncated ? <li className="py-0.5 text-xs text-muted-foreground" style={pad}>{t("… папка показана не целиком")}</li> : null}
    </ul>
  );
}

/** Просмотр файла только для чтения: номера строк, большой файл — начало, двоичный — без содержимого. */
function FileView({ pid, taskId, path }: { pid: number; taskId: string; path: string }) {
  const q = useQuery({ queryKey: qk.taskFile(pid, taskId, path), queryFn: () => getTaskFile(pid, taskId, path) });
  if (q.isPending) return <LoadingState />;
  if (q.isError) return <ErrorState error={q.error} title={t("Не удалось открыть файл")} onRetry={() => void q.refetch()} />;
  const f = q.data;
  const lines = f.content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return (
    <section data-part="file-view" aria-label={path} className="flex min-h-0 flex-col overflow-hidden rounded-md border bg-card">
      <header className="flex min-w-0 items-center gap-2 border-b bg-muted px-2.5 py-1.5">
        <span className="min-w-0 flex-1 font-mono text-xs break-all">{path}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{t("{n} байт", { n: f.size })}</span>
      </header>
      {f.binary ? (
        <p className="m-0 p-3 text-xs text-muted-foreground">{t("Двоичный файл — содержимое не показывается")}</p>
      ) : (
        <div className="max-h-[60vh] overflow-auto">
          <pre className="m-0 w-max min-w-full py-1.5 font-mono text-xs leading-[1.45]">
            {lines.map((l, i) => (
              <div key={i} className="flex">
                <span aria-hidden="true" className="sticky left-0 w-10 shrink-0 bg-card pr-2 text-right text-muted-foreground select-none">
                  {i + 1}
                </span>
                <span className="pr-2.5 whitespace-pre">{l === "" ? " " : l}</span>
              </div>
            ))}
          </pre>
        </div>
      )}
      {f.truncated ? <p className="m-0 border-t px-2.5 py-1 text-xs text-warning">{t("Показано только начало файла")}</p> : null}
    </section>
  );
}

/** Вкладка «Файлы»: дерево рабочей копии задачи (без игнорируемых git) и просмотр выбранного файла. */
export function FilesTab({ pid, taskId }: { pid: number; taskId: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="max-h-[45vh] overflow-auto rounded-md border p-1">
        <Dir pid={pid} taskId={taskId} dir="" depth={0} selected={selected} onSelect={setSelected} />
      </div>
      {selected ? <FileView key={selected} pid={pid} taskId={taskId} path={selected} /> : (
        <p className="m-0 text-xs text-muted-foreground">{t("Выберите файл, чтобы посмотреть его. Только чтение.")}</p>
      )}
    </div>
  );
}
