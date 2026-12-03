import { useState } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { TaskIdSchema } from "@sheberhana/shared";
import {
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  BookPlusIcon,
  MonitorIcon,
  MoonIcon,
  PanelLeftIcon,
  PlusIcon,
  SunIcon,
} from "lucide-react";

import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { useSidebar } from "@/components/ui/sidebar";
import { TaskId, useHotkey } from "@/components/app";
import { listProjects, listTasks, qk } from "../api.ts";
import { personPath } from "../auth/viewer.ts";
import { kbNewUrl } from "../pages/kb/labels.tsx";
import { useIsOwner } from "../pages/people/owner.ts";
import { navItems } from "./nav.ts";
import { THEME_LABEL, THEME_ORDER, useTheme } from "./theme.ts";
import type { ThemeChoice } from "./theme.ts";

const THEME_ICON: Record<ThemeChoice, typeof SunIcon> = { dark: MoonIcon, light: SunIcon, system: MonitorIcon };

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Текущий проект (из адреса) или `null`. */
  pid: number | null;
  /** Открыл человек со своим входом: только его разделы, без действий владельца (SPR-46-WEB-LOGIN). */
  person?: boolean;
}

/** Палитра команд: Cmd/Ctrl+K — разделы, проекты, задачи текущего проекта, действия. */
export function CommandPalette({ open, onOpenChange, pid, person = false }: CommandPaletteProps) {
  const navigate = useNavigate();
  const { setChoice } = useTheme();
  const { state, toggleSidebar } = useSidebar();
  const [search, setSearch] = useState("");

  useHotkey("mod+k", () => onOpenChange(!open));

  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects(), enabled: open });
  const tasks = useQuery({
    queryKey: qk.tasks(pid ?? 0),
    queryFn: () => listTasks(pid ?? 0),
    enabled: open && pid !== null,
  });
  // вкладки владельца («Люди») — только ему: кто открыл сайт, спрашивается, когда палитра открыта
  const owner = useIsOwner(open && !person);

  function setOpen(next: boolean) {
    if (!next) setSearch("");
    onOpenChange(next);
  }

  /** Выполнить и закрыть. */
  function run(action: () => void) {
    return () => {
      setOpen(false);
      action();
    };
  }

  const go = (to: string) => run(() => navigate(to));

  const typedId = search.trim().toUpperCase();
  const taskList = pid !== null ? (tasks.data ?? []) : [];
  const openById =
    pid !== null && TaskIdSchema.safeParse(typedId).success && !taskList.some((t) => t.id === typedId) ? typedId : null;
  const toggleLabel = state === "collapsed" ? "Развернуть" : "Свернуть";
  const visibleProjects =(projects.data ?? []).filter((p) => !p.archived);

  return (
    <CommandDialog open={open} onOpenChange={setOpen} title="Поиск и команды" description="Раздел, проект, задача или действие">
      <CommandInput placeholder="Раздел, проект, задача или команда…" value={search} onValueChange={setSearch} />
      <CommandList>
        {openById ? null : <CommandEmpty>Ничего не найдено.</CommandEmpty>}
        {openById ? (
          <CommandGroup heading="Задача" forceMount>
            <CommandItem value={`open ${openById}`} forceMount onSelect={go(`/p/${pid}/tasks/${openById}`)}>
              <FileTextIcon />
              <span>Открыть задачу {openById}</span>
            </CommandItem>
          </CommandGroup>
        ) : null}
        <CommandGroup heading="Перейти">
          {navItems(pid, undefined, owner && !person)
            .filter((item) => !person || personPath(item.to))
            .map((item) => (
              <CommandItem key={item.to} value={`go ${item.label}`} onSelect={go(item.to)}>
                <item.icon />
                <span>{item.label}</span>
              </CommandItem>
            ))}
        </CommandGroup>
        {visibleProjects.length ? (
          <CommandGroup heading="Проекты">
            {visibleProjects.map((p) => (
              <CommandItem key={p.id} value={`project ${p.id} ${p.name}`} onSelect={go(`/p/${p.id}`)}>
                <FolderIcon />
                <span>{p.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        {taskList.length ? (
          <CommandGroup heading="Задачи">
            {taskList.map((t) => (
              <CommandItem key={t.id} value={`task ${t.id} ${t.title}`} onSelect={go(`/p/${pid}/tasks/${t.id}`)}>
                <TaskId id={t.id} />
                <span className="truncate">{t.title}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        <CommandSeparator />
        <CommandGroup heading="Действия">
          {pid !== null && !person ? (
            <CommandItem value="action Новая задача" onSelect={go(`/p/${pid}/tasks/quick`)}>
              <PlusIcon />
              <span>Новая задача</span>
            </CommandItem>
          ) : null}
          {pid !== null && !person ? (
            <CommandItem value="action Новая задача — подробно" onSelect={go(`/p/${pid}/tasks/new`)}>
              <PlusIcon />
              <span>Новая задача — подробно</span>
            </CommandItem>
          ) : null}
          {pid !== null && !person ? (
            <CommandItem value="action Новая страница базы знаний" onSelect={go(kbNewUrl(pid))}>
              <BookPlusIcon />
              <span>Новая страница базы знаний</span>
            </CommandItem>
          ) : null}
          {person ? null : (
            <CommandItem value="action Подключить проект" onSelect={go("/projects/new")}>
              <FolderPlusIcon />
              <span>Подключить проект</span>
            </CommandItem>
          )}
          {THEME_ORDER.map((c) => {
            const Icon = THEME_ICON[c];
            return (
              <CommandItem key={c} value={`action Тема: ${THEME_LABEL[c]}`} onSelect={run(() => setChoice(c))}>
                <Icon />
                <span>Тема: {THEME_LABEL[c]}</span>
              </CommandItem>
            );
          })}
          <CommandItem value={`action ${toggleLabel} меню`} onSelect={run(toggleSidebar)}>
            <PanelLeftIcon />
            <span>{toggleLabel} меню</span>
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
