import { memo } from "react";
import { ChevronDownIcon, ChevronRightIcon, FileTextIcon, FolderIcon, FolderOpenIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { t } from "@/i18n";
import {
  LARGE_FILE_LINES,
  formatBytes,
  formatIsoDate,
  heatLevel,
  plural,
  type DirNode,
  type FileNode,
  type TreeLayer,
} from "./model.ts";

const HEAT_CLASS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: "",
  1: "bg-warning/10",
  2: "bg-warning/20",
  3: "bg-warning/30",
  4: "bg-destructive/20",
};

interface DirRowProps {
  node: DirNode;
  depth: number;
  layer: TreeLayer;
  maxHistory: number;
  expanded: boolean;
  checked: boolean;
  covered: boolean;
  hasSelectedInside: boolean;
  onToggleExpand: (dirPath: string) => void;
  onToggleSelect: (scopePath: string, isDir: boolean) => void;
}

export const DirRow = memo(function DirRow({
  node,
  depth,
  layer,
  maxHistory,
  expanded,
  checked,
  covered,
  hasSelectedInside,
  onToggleExpand,
  onToggleSelect,
}: DirRowProps) {
  const { stats } = node;
  const dirHeat = layer === "history" ? heatLevel(stats.maxHistory, maxHistory) : 0;

  return (
    <div
      role="treeitem"
      aria-expanded={expanded}
      data-node="dir"
      data-path={node.path}
      data-active-files={stats.activeFiles}
      data-history-changes={stats.historyChanges}
      data-heat={layer === "history" ? dirHeat : undefined}
      style={{ paddingLeft: `${8 + depth * 18}px` }}
      className={cn(
        "flex min-h-8 items-center gap-2 border-b border-border/60 pr-3 py-1 text-sm transition-colors last:border-b-0 hover:bg-accent/50",
        layer === "history" && HEAT_CLASS[dirHeat],
      )}
    >
      <Checkbox
        checked={checked}
        disabled={covered}
        aria-label={t("Выбрать папку {path}", { path: node.scopePath })}
        title={covered ? t("Входит в выбранную родительскую папку") : t("Добавить {path} в задачу", { path: node.scopePath })}
        onCheckedChange={() => onToggleSelect(node.scopePath, true)}
      />
      <button
        type="button"
        onClick={() => onToggleExpand(node.path)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-foreground outline-none focus-visible:underline"
      >
        {expanded ? (
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        {expanded ? (
          <FolderOpenIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
        ) : (
          <FolderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate font-mono text-xs font-medium">{node.name}/</span>
        {hasSelectedInside && !checked ? (
          <span
            aria-label={t("Внутри есть выбранные файлы")}
            title={t("Внутри есть выбранные файлы")}
            className="size-1.5 shrink-0 rounded-full bg-primary"
          />
        ) : null}
      </button>
      <span
        data-slot="dir-summary"
        className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5 text-xs text-muted-foreground tabular-nums"
      >
        {stats.activeFiles > 0 ? (
          <Badge variant="outline" className="h-5 border-warning/60 bg-warning/10 px-1.5 text-[11px] font-normal text-warning">
            {t("занято {n}", { n: stats.activeFiles })}
          </Badge>
        ) : null}
        {layer === "now" && stats.newFiles > 0 ? (
          <span className="text-[11px] opacity-75">{t("новых: {n}", { n: stats.newFiles })}</span>
        ) : null}
        {stats.historyChanges > 0 ? (
          <span>
            {t("меняли {n} {times}", { n: stats.historyChanges, times: plural(stats.historyChanges, "раз", "раза", "раз") })}
          </span>
        ) : null}
        {layer === "zones" && stats.conflictFiles > 0 ? (
          <Badge variant="outline" className="h-5 border-destructive/60 bg-destructive/10 px-1.5 text-[11px] font-normal text-destructive">
            {t("конфликт: {n}", { n: stats.conflictFiles })}
          </Badge>
        ) : null}
        {layer === "zones" && stats.appendOnlyFiles > 0 ? (
          <Badge variant="outline" className="h-5 border-info/60 bg-info/10 px-1.5 text-[11px] font-normal text-info">
            {t("дописывать: {n}", { n: stats.appendOnlyFiles })}
          </Badge>
        ) : null}
        {layer === "size" && stats.largeFiles > 0 ? (
          <Badge variant="outline" className="h-5 border-warning/60 bg-warning/10 px-1.5 text-[11px] font-normal text-warning">
            &gt;{LARGE_FILE_LINES}: {stats.largeFiles}
          </Badge>
        ) : null}
        <span>
          {stats.fileCount} {plural(stats.fileCount, "файл", "файла", "файлов")}
        </span>
      </span>
    </div>
  );
});

interface FileRowProps {
  node: FileNode;
  depth: number;
  layer: TreeLayer;
  maxHistory: number;
  selected: boolean;
  checked: boolean;
  covered: boolean;
  onSelectFile: (path: string) => void;
  onToggleSelect: (scopePath: string, isDir: boolean) => void;
}

export const FileRow = memo(function FileRow({
  node,
  depth,
  layer,
  maxHistory,
  selected,
  checked,
  covered,
  onSelectFile,
  onToggleSelect,
}: FileRowProps) {
  const { file } = node;
  const active = file.now.active;
  const planned = file.now.new;
  const heldState = active.length > 0 ? "active" : planned.length > 0 ? "new" : "none";
  const heat = layer === "history" ? heatLevel(file.history.count, maxHistory) : 0;
  const isConflict = file.zones.includes("conflict_zone");
  const isAppendOnly = file.zones.includes("append_only");
  const isLarge = file.lines !== null && file.lines > LARGE_FILE_LINES;

  const rowBg =
    layer === "now"
      ? heldState === "active"
        ? "bg-warning/12 border-l-2 border-l-warning"
        : heldState === "new"
          ? "bg-muted/50"
          : ""
      : layer === "history"
        ? HEAT_CLASS[heat]
        : layer === "zones"
          ? isConflict
            ? "bg-destructive/10"
            : isAppendOnly
              ? "bg-info/10"
              : ""
          : layer === "size" && isLarge
            ? "bg-warning/12"
            : "";

  return (
    <div
      role="treeitem"
      aria-selected={selected}
      data-node="file"
      data-path={file.path}
      data-held={layer === "now" ? heldState : undefined}
      data-heat={layer === "history" ? heat : undefined}
      data-large={layer === "size" && isLarge ? "true" : undefined}
      style={{ paddingLeft: `${8 + depth * 18}px` }}
      className={cn(
        "flex min-h-8 items-center gap-2 border-b border-border/60 pr-3 py-1 text-sm transition-colors last:border-b-0 hover:bg-accent/60",
        rowBg,
        selected && "bg-accent ring-1 ring-inset ring-primary/40",
      )}
    >
      <Checkbox
        checked={checked}
        disabled={covered}
        aria-label={t("Выбрать файл {path}", { path: file.path })}
        title={covered ? t("Входит в выбранную родительскую папку") : t("Добавить {path} в задачу", { path: file.path })}
        onCheckedChange={() => onToggleSelect(file.path, false)}
      />
      <button
        type="button"
        onClick={() => onSelectFile(file.path)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-foreground outline-none focus-visible:underline"
      >
        <span aria-hidden="true" className="w-3.5 shrink-0" />
        <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          title={file.path}
          className={cn(
            "truncate font-mono text-xs",
            layer === "now" && heldState === "active" && "font-medium",
            layer === "now" && heldState === "new" && "text-muted-foreground",
          )}
        >
          {node.name}
        </span>
      </button>
      <span data-slot="file-meta" className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5 text-xs tabular-nums">
        {layer === "now" ? (
          <>
            {active.slice(0, 2).map((task) => (
              <Badge
                key={task.id}
                variant="outline"
                data-task-kind="active"
                title={task.owner ? `${task.id} (${task.owner})` : task.id}
                className="h-5 border-warning/60 bg-warning/15 px-1.5 font-mono text-[11px] font-medium text-warning"
              >
                {task.id}
              </Badge>
            ))}
            {active.length > 2 ? (
              <span className="text-[11px] text-warning" title={active.map((task) => task.id).join(", ")}>
                +{active.length - 2}
              </span>
            ) : null}
            {planned.slice(0, active.length > 0 ? 1 : 2).map((task) => (
              <Badge
                key={task.id}
                variant="outline"
                data-task-kind="new"
                title={t("Новая задача: {id}", { id: task.id })}
                className="h-5 border-border/70 px-1.5 font-mono text-[11px] font-normal text-muted-foreground opacity-65"
              >
                {task.id}
              </Badge>
            ))}
            {planned.length > (active.length > 0 ? 1 : 2) ? (
              <span className="text-[11px] text-muted-foreground opacity-65" title={planned.map((task) => task.id).join(", ")}>
                +{planned.length - (active.length > 0 ? 1 : 2)}
              </span>
            ) : null}
          </>
        ) : null}

        {layer === "history" ? (
          file.history.count > 0 ? (
            <span
              className="text-foreground"
              title={file.history.last ? t("Последнее слияние: {date}", { date: formatIsoDate(file.history.last) }) : undefined}
            >
              {file.history.count} {plural(file.history.count, "задача", "задачи", "задач")}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )
        ) : null}

        {layer === "zones" ? (
          file.zones.length > 0 ? (
            <>
              {isConflict ? (
                <Badge
                  variant="outline"
                  data-zone="conflict_zone"
                  className="h-5 border-destructive/60 bg-destructive/10 px-1.5 text-[11px] font-normal text-destructive"
                >
                  {t("Конфликтная")}
                </Badge>
              ) : null}
              {isAppendOnly ? (
                <Badge
                  variant="outline"
                  data-zone="append_only"
                  className="h-5 border-info/60 bg-info/10 px-1.5 text-[11px] font-normal text-info"
                >
                  {t("Только дописывать")}
                </Badge>
              ) : null}
            </>
          ) : (
            <span className="text-muted-foreground">—</span>
          )
        ) : null}

        {layer === "size" ? (
          file.lines !== null ? (
            <span
              className={cn("inline-flex items-center gap-1", isLarge ? "font-medium text-warning" : "text-muted-foreground")}
              title={isLarge ? t("Файл длиннее {n} строк ({size})", { n: LARGE_FILE_LINES, size: formatBytes(file.size) }) : formatBytes(file.size)}
            >
              {isLarge ? <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
              {file.lines} {plural(file.lines, "строка", "строки", "строк")}
            </span>
          ) : (
            <span className="text-muted-foreground" title={t("Число строк не посчитано (двоичный, > 1 МБ или симлинк)")}>
              {formatBytes(file.size)}
            </span>
          )
        ) : null}
      </span>
    </div>
  );
});
