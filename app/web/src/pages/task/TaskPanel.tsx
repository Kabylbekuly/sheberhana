import { useContext, useEffect, useRef } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { getTask, qk } from "../../api.ts";
import { RunStepLine } from "../board/run-step.tsx";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { t } from "@/i18n";
import { TaskContent } from "./TaskPage.tsx";
import { PanelNavigation } from "./panel-navigation.tsx";

export function TaskPanel() {
  const navigate = useNavigate();
  const location = useLocation();
  const state = useContext(PanelNavigation);
  const content = useRef<HTMLDivElement>(null);
  const origin = useRef(state?.origin);
  // тот же запрос, что у содержимого панели: второго обращения к сервису нет; шаг обновляет событие `run.step`
  const params = useParams();
  const pid = Number(params.pid);
  const id = params.id ?? "";
  const task = useQuery({ queryKey: qk.task(pid, id), queryFn: () => getTask(pid, id) });
  const step = task.data?.status === "work" ? task.data.last_step : undefined;
  // фокус уже внутри панели (поле ответа) — не отбираем
  const focusPanel = () => { if (!content.current?.contains(document.activeElement)) content.current?.focus(); };
  useEffect(focusPanel, [location.pathname]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if ((e.target as Element)?.closest?.("input, textarea, select, [contenteditable=true], [role=menu]")) return;
      if (document.querySelector('[role=alertdialog], [role=dialog]:not([data-task-panel])')) return;
      const delta = e.key.toLowerCase() === "j" ? 1 : e.key.toLowerCase() === "k" ? -1 : 0;
      if (!delta) return;
      const links = [...document.querySelectorAll<HTMLAnchorElement>("a[data-panel-task]")];
      const current = links.find((a) => a.pathname === location.pathname);
      const column = current?.closest("section");
      const siblings = links.filter((a) => a.closest("section") === column);
      const next = current && siblings[siblings.indexOf(current) + delta];
      if (next) {
        e.preventDefault();
        navigate(next.getAttribute("href")!, { replace: true, state: state && { ...state, reply: undefined } });
        content.current?.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [location.pathname, navigate, state]);
  return (
    <Sheet open modal={false} onOpenChange={(open) => { if (!open) navigate(-1); }}>
      <SheetContent ref={content} data-task-panel tabIndex={-1}
        className="w-full overflow-y-auto sm:w-[720px] sm:max-w-[min(760px,90vw)]"
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => { e.preventDefault(); focusPanel(); }}
        onInteractOutside={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          // списки без `data-panel-task` («Сегодня») — первая ссылка на ту же задачу вне панели
          const links = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].filter((a) => a.getAttribute("href") === origin.current && !a.closest("[data-task-panel]"));
          (links.find((a) => a.hasAttribute("data-panel-task")) ?? links[0])?.focus();
        }}>
        <SheetTitle className="sr-only">{t("Карточка задачи")}</SheetTitle>
        {step ? (
          // pr-10 — место под крестик панели
          <div data-part="last-step" className="min-w-0 border-b px-4 py-2 pr-10">
            <RunStepLine step={step} className="text-xs" />
          </div>
        ) : null}
        <TaskContent key={location.pathname} panel />
      </SheetContent>
    </Sheet>
  );
}
