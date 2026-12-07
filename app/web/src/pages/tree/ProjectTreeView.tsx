import { useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon, SearchIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { EmptyState, ErrorState, LoadingState } from "@/components/app";
import { locale, t, tNodes } from "@/i18n";
import { getProjectTree, qk } from "../../api.ts";
import { FileDetailPanel } from "./FileDetailPanel.tsx";
import { DirRow, FileRow } from "./TreeRow.tsx";
import {
  buildNewTaskUrl,
  buildTree,
  filterTree,
  flattenVisible,
  hasSelectedDescendant,
  isCoveredBySelected,
  plural,
  toggleSelection,
  type TreeLayer,
} from "./model.ts";

const LAYERS: { id: TreeLayer; label: string }[] = [
  { id: "now", label: t("Сейчас") },
  { id: "history", label: t("История") },
  { id: "zones", label: t("Зоны") },
  { id: "size", label: t("Размер") },
];

/** Порция строк при большом раскрытом списке (чтобы тысячи строк не тормозили DOM). */
const VISIBLE_STEP = 250;

/** Вкладка «Дерево» страницы «Проект»: файлы основной ветки со слоями, боковой панелью файла и созданием задачи. */
export function ProjectTreeView({ pid }: { pid: number }) {
  const navigate = useNavigate();
  const q = useQuery({ queryKey: qk.projectTree(pid), queryFn: () => getProjectTree(pid) });

  const [layer, setLayer] = useState<TreeLayer>("now");
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(VISIBLE_STEP);

  const fullTree = useMemo(() => (q.data ? buildTree(q.data.files) : null), [q.data]);
  const filtering = filter.trim().length > 0;
  const shownTree = useMemo(() => (fullTree ? filterTree(fullTree, filter) : null), [fullTree, filter]);
  const visibleRows = useMemo(
    () => (shownTree ? flattenVisible(shownTree, expanded, filtering) : []),
    [shownTree, expanded, filtering],
  );

  const onToggleExpand = useCallback((dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const onToggleSelect = useCallback((scopePath: string, isDir: boolean) => {
    setSelected((prev) => toggleSelection(prev, scopePath, isDir));
  }, []);

  const onSelectFile = useCallback((path: string) => {
    setSelectedFile(path);
  }, []);

  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (!q.data || !fullTree || !shownTree) return <LoadingState text={t("Загрузка дерева файлов…")} rows={6} />;

  const data = q.data;
  const renderedRows = visibleRows.slice(0, visibleLimit);
  const remaining = visibleRows.length - renderedRows.length;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {data.truncated ? (
        <Alert data-slot="tree-truncated" role="status" className="border-warning/60 bg-warning/10 text-warning">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertTitle>{t("Показаны первые 20 000 файлов")}</AlertTitle>
          <AlertDescription className="text-warning/90">
            {t("Всего на ветке {branch} — {total} {files}. Уточните поиск или работайте по папкам.", {
              branch: data.branch,
              total: data.total.toLocaleString(locale()),
              files: plural(data.total, "файл", "файла", "файлов"),
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <p className="m-0 text-xs text-muted-foreground">
          {tNodes("ветка {branch} · {n} {files}", {
            branch: <span key="branch" className="font-mono text-foreground">{data.branch}</span>,
            n: data.files.length,
            files: plural(data.files.length, "файл", "файла", "файлов"),
          })}
        </p>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {expanded.size > 0 && !filtering ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setExpanded(new Set())}>
              {t("Свернуть всё")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={q.isFetching}
            onClick={() => void q.refetch()}
          >
            {q.isFetching ? t("Обновление…") : t("Обновить")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          aria-label={t("Слой дерева")}
          value={layer}
          onValueChange={(v) => v && setLayer(v as TreeLayer)}
        >
          {LAYERS.map((l) => (
            <ToggleGroupItem key={l.id} value={l.id}>
              {l.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label={t("Фильтр по пути")}
            placeholder={t("Фильтр по пути…")}
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setVisibleLimit(VISIBLE_STEP);
            }}
            className="h-8 pl-8 pr-7 font-mono text-xs"
          />
          {filter ? (
            <button
              type="button"
              aria-label={t("Очистить фильтр")}
              onClick={() => {
                setFilter("");
                setVisibleLimit(VISIBLE_STEP);
              }}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer rounded border-0 bg-transparent p-1 text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {selected.size > 0 ? (
            <>
              <span data-slot="selected-count" className="text-xs text-muted-foreground">
                {t("Выбрано: {n}", { n: selected.size })}
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
                {t("Сбросить")}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={selected.size === 0}
            title={selected.size === 0 ? t("Отметьте файлы или папки в дереве") : undefined}
            onClick={() => navigate(buildNewTaskUrl(pid, selected))}
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            {t("Новая задача с этими файлами")}
          </Button>
        </div>
      </div>

      {data.files.length === 0 ? (
        <EmptyState
          title={t("В репозитории нет файлов")}
          description={t("На ветке {branch} не найдено отслеживаемых файлов.", { branch: data.branch })}
        />
      ) : visibleRows.length === 0 ? (
        <EmptyState
          title={t("Ничего не найдено")}
          description={t("По этому фильтру файлов нет.")}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFilter("");
                setVisibleLimit(VISIBLE_STEP);
              }}
            >
              {t("Сбросить фильтр")}
            </Button>
          }
        />
      ) : (
        <div className={selectedFile ? "grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]" : "flex flex-col"}>
          <div className="min-w-0">
            <div
              role="tree"
              aria-label={t("Дерево файлов проекта")}
              data-layer={layer}
              className="overflow-hidden rounded-md border border-border bg-card"
            >
              {renderedRows.map((row) =>
                row.kind === "dir" ? (
                  <DirRow
                    key={`d:${row.node.path}`}
                    node={row.node}
                    depth={row.depth}
                    layer={layer}
                    maxHistory={fullTree.maxHistory}
                    expanded={filtering || expanded.has(row.node.path)}
                    checked={selected.has(row.node.scopePath) || isCoveredBySelected(row.node.scopePath, selected)}
                    covered={isCoveredBySelected(row.node.scopePath, selected)}
                    hasSelectedInside={hasSelectedDescendant(row.node.scopePath, selected)}
                    onToggleExpand={onToggleExpand}
                    onToggleSelect={onToggleSelect}
                  />
                ) : (
                  <FileRow
                    key={`f:${row.node.path}`}
                    node={row.node}
                    depth={row.depth}
                    layer={layer}
                    maxHistory={fullTree.maxHistory}
                    selected={selectedFile === row.node.path}
                    checked={selected.has(row.node.path) || isCoveredBySelected(row.node.path, selected)}
                    covered={isCoveredBySelected(row.node.path, selected)}
                    onSelectFile={onSelectFile}
                    onToggleSelect={onToggleSelect}
                  />
                ),
              )}
            </div>
            {remaining > 0 ? (
              <div className="mt-2 flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setVisibleLimit((n) => n + VISIBLE_STEP)}
                >
                  {t("Показать ещё {n} из {total}", { n: Math.min(remaining, VISIBLE_STEP), total: remaining })}
                </Button>
              </div>
            ) : null}
          </div>

          {selectedFile ? (
            <FileDetailPanel key={selectedFile} pid={pid} path={selectedFile} onClose={() => setSelectedFile(null)} />
          ) : null}
        </div>
      )}
    </div>
  );
}
