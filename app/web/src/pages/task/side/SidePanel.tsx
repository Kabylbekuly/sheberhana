import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PanelRightCloseIcon } from "lucide-react";
import type { Task } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { IconButton } from "@/components/app";
import { t } from "@/i18n";
import { getTaskPanel, qk } from "../../../api.ts";
import { subscribeEvents } from "../../../events.ts";
import { DiffPanel } from "../diff/DiffPanel.tsx";
import { TaskTerminal } from "../TaskTerminal.tsx";
import { ChecksTab } from "./ChecksTab.tsx";
import { DecisionBar } from "./DecisionBar.tsx";
import { FilesTab } from "./FilesTab.tsx";
import { SIDE_MIN, clampWidth, useSideWidth } from "./prefs.ts";

export const SIDE_TABS = ["changes", "checks", "terminal", "files"] as const;
export type SideTab = (typeof SIDE_TABS)[number];
export const isSideTab = (v: string | null): v is SideTab => SIDE_TABS.includes(v as SideTab);

/** Вкладка по умолчанию: агент работает — «Терминал», иначе — «Изменения». */
export const defaultSideTab = (task: Pick<Task, "status">): SideTab => (task.status === "work" ? "terminal" : "changes");

/** Ручка ширины у левого края панели: тянуть мышью или стрелками с клавиатуры; ширина запоминается. */
function Resizer({ width, setWidth, commit }: ReturnType<typeof useSideWidth>) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    start.current = { x: e.clientX, w: width };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (start.current) setWidth(start.current.w + (start.current.x - e.clientX));
  };
  const onUp = () => {
    if (!start.current) return;
    start.current = null;
    commit();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 80 : 20;
    if (e.key === "ArrowLeft") commit(width + step);
    else if (e.key === "ArrowRight") commit(width - step);
    else return;
    e.preventDefault();
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("Ширина панели задачи")}
      aria-valuenow={width}
      aria-valuemin={SIDE_MIN}
      aria-valuemax={clampWidth(Number.MAX_SAFE_INTEGER)}
      tabIndex={0}
      data-part="side-resizer"
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onKeyDown={onKey}
      className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none outline-none hover:bg-primary/20 focus-visible:bg-primary/30"
    />
  );
}

export interface SidePanelProps {
  pid: number;
  task: Task;
  tab: SideTab;
  onTab: (tab: SideTab) => void;
  onHide: () => void;
  /** Стоит справа от содержимого (широкое окно); иначе — блоком под ним, без ручки ширины. */
  docked: boolean;
  returnRequest?: number;
}

/**
 * Правая панель задачи, как у Orca: сверху — кнопки решения, ниже вкладки «Изменения», «Проверки», «Терминал»,
 * «Файлы». Всё, чтобы принять работу агента, — на одном экране.
 */
export function SidePanel({ pid, task, tab, onTab, onHide, docked, returnRequest }: SidePanelProps) {
  const client = useQueryClient();
  const size = useSideWidth();
  const id = task.id;
  const panel = useQuery({ queryKey: qk.taskPanel(pid, id), queryFn: () => getTaskPanel(pid, id) });

  // что мешает кнопкам меняется с задачей, запуском и живой сессией
  useEffect(
    () =>
      subscribeEvents((e) => {
        const mine =
          (e.type === "task.changed" && e.project_id === pid && e.task.id === id) ||
          (e.type === "run.finished" && e.run.project_id === pid && e.run.task_id === id) ||
          (e.type === "live.state" && e.project_id === pid && e.task_id === id);
        if (mine) void client.invalidateQueries({ queryKey: qk.taskPanel(pid, id) });
      }),
    [client, pid, id],
  );
  // статус задачи в кэше поменялся (кнопка на этой же странице) — причины тоже
  useEffect(() => {
    void client.invalidateQueries({ queryKey: qk.taskPanel(pid, id) });
  }, [client, pid, id, task.status, task.merged, task.pr_number]);

  return (
    <aside
      aria-label={t("Панель задачи")}
      data-part="task-side"
      data-docked={docked ? "true" : "false"}
      style={docked ? { width: size.width } : undefined}
      className={cn(
        "relative flex min-w-0 flex-col bg-background",
        docked ? "h-full shrink-0 border-l" : "w-full rounded-md border",
      )}
    >
      {docked ? <Resizer {...size} /> : null}
      <header className="flex flex-col gap-2 border-b p-3">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <DecisionBar pid={pid} task={task} panel={panel.data} returnRequest={returnRequest ?? 0} />
          </div>
          <IconButton label={t("Скрыть панель")} onClick={onHide} icon={<PanelRightCloseIcon aria-hidden="true" />} />
        </div>
        {panel.isError ? <p className="m-0 text-xs text-destructive">{t("Не удалось узнать, что мешает кнопкам")}</p> : null}
      </header>
      <Tabs
        value={tab}
        onValueChange={(v) => {
          if (isSideTab(v)) onTab(v);
        }}
        className={cn("min-h-0 gap-0", docked && "flex-1")}
      >
        <TabsList aria-label={t("Разделы панели задачи")} className="mx-3 mt-2">
          <TabsTrigger value="changes">{t("Изменения")}</TabsTrigger>
          <TabsTrigger value="checks">{t("Проверки")}</TabsTrigger>
          <TabsTrigger value="terminal">
            {t("Терминал")}
            {panel.data?.live ? <span aria-label={t("идёт живая сессия")} className="size-1.5 rounded-full bg-success" /> : null}
          </TabsTrigger>
          <TabsTrigger value="files">{t("Файлы")}</TabsTrigger>
        </TabsList>
        <div className={cn("min-w-0 p-3", docked && "min-h-0 flex-1 overflow-auto")}>
          <TabsContent value="changes">
            <DiffPanel pid={pid} taskId={id} task={task} embedded />
          </TabsContent>
          <TabsContent value="checks">
            <ChecksTab pid={pid} task={task} panel={panel.data} />
          </TabsContent>
          <TabsContent value="terminal">
            <TaskTerminal pid={pid} task={task} />
          </TabsContent>
          <TabsContent value="files">
            <FilesTab pid={pid} taskId={id} />
          </TabsContent>
        </div>
      </Tabs>
    </aside>
  );
}
