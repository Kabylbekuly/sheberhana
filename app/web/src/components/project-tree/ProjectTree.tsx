import { useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRightIcon,
  FileTextIcon,
  KanbanIcon,
  LayoutDashboardIcon,
  MessageSquarePlusIcon,
  MessageSquareIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import type { ProjectState } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import { createChat, getDashboard, listChats, listProjects, qk } from "../../api.ts";
import { CHATS_SHOWN, UNTITLED_CHAT, activeItem, isOpen, loadOpen, saveOpen, sortChats } from "./tree.ts";

/** Базовое правило `a` красит ссылки акцентом — в меню задаём свой цвет (как в `layout/Layout.tsx`). */
const LINK_COLOR = "text-sidebar-foreground hover:text-sidebar-accent-foreground data-[active=true]:text-sidebar-accent-foreground";

const STATE_DOT: Record<ProjectState, string> = {
  working: "bg-success",
  waiting: "bg-warning",
  idle: "bg-muted-foreground",
  error: "bg-destructive",
};

/** Точка цвета состояния проекта (как `StateDot` в `layout/Layout.tsx`). */
function StateDot({ state, className }: { state: ProjectState; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-state={state}
      data-slot="state-dot"
      className={cn("size-2 shrink-0 rounded-full", STATE_DOT[state], className)}
    />
  );
}

function ProjectChats({ id, active }: { id: number; active: number | null }) {
  const [all, setAll] = useState(false);
  const chats = useQuery({ queryKey: qk.chatList(id, false), queryFn: () => listChats(id, false), retry: false });
  if (chats.isPending) {
    return (
      <SidebarMenuSubItem>
        <span className="block px-2 py-1 text-xs text-sidebar-foreground/70">{t("чаты загружаются…")}</span>
      </SidebarMenuSubItem>
    );
  }
  if (chats.isError) {
    return (
      <SidebarMenuSubItem>
        <span className="block px-2 py-1 text-xs text-sidebar-foreground/70">{t("чаты не загрузились")}</span>
      </SidebarMenuSubItem>
    );
  }
  const sorted = sortChats(chats.data);
  const shown = all ? sorted : sorted.slice(0, CHATS_SHOWN);
  const rest = sorted.length - shown.length;
  return (
    <>
      {shown.map((c) => (
        <SidebarMenuSubItem key={c.id}>
          <SidebarMenuSubButton
            asChild
            size="sm"
            isActive={active === c.id}
            className={LINK_COLOR}
          >
            <Link to={`/p/${id}/c/${c.id}`} aria-current={active === c.id ? "page" : undefined} title={c.title || UNTITLED_CHAT}>
              <MessageSquareIcon />
              <span>{c.title || UNTITLED_CHAT}</span>
            </Link>
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      ))}
      {rest > 0 ? (
        <SidebarMenuSubItem>
          <SidebarMenuSubButton asChild size="sm" className={LINK_COLOR}>
            <button type="button" onClick={() => setAll(true)}>
              <span>{t("Ещё {n}", { n: rest })}</span>
            </button>
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      ) : null}
    </>
  );
}

function NewChatItem({ id }: { id: number }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const busy = useRef(false);
  const create = useMutation({
    mutationFn: () => createChat(id, {}),
    onSuccess: (chat) => {
      void client.invalidateQueries({ queryKey: ["chats", id, "list"] });
      navigate(`/p/${id}/c/${chat.id}`);
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  return (
    <SidebarMenuSubItem>
      <SidebarMenuSubButton asChild size="sm" className={LINK_COLOR}>
        <button
          type="button"
          disabled={create.isPending}
          onClick={() => {
            if (busy.current) return;
            busy.current = true;
            create.mutate();
          }}
        >
          <MessageSquarePlusIcon />
          <span>{t("Новый чат")}</span>
        </button>
      </SidebarMenuSubButton>
      {create.isError ? <span role="alert" className="block px-2 text-xs text-destructive">{t("не удалось создать чат")}</span> : null}
    </SidebarMenuSubItem>
  );
}

/**
 * Дерево проектов бокового меню: проект раскрывается в «О проекте», «Новый чат», чаты, «Доску», «Документы» и «Настройки».
 * Раскрытые проекты запоминаются в localStorage; чаты грузятся только у раскрытых.
 */
export function ProjectTree({ pid }: { pid: number | null }) {
  const { pathname } = useLocation();
  const [open, setOpen] = useState(loadOpen);
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const dash = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });

  const toggle = (id: number) => {
    const next = new Map(open);
    next.set(id, !isOpen(open, id, pid));
    setOpen(next);
    saveOpen(next);
  };

  const visible = [...(projects.data ?? [])].filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const stateOf = new Map((dash.data?.projects ?? []).map((d) => [d.id, d.state] as const));

  return (
    <SidebarMenu data-slot="project-tree">
      {projects.isPending ? (
        <SidebarMenuItem>
          <span className="block px-2 py-1 text-xs text-sidebar-foreground/70 group-data-[collapsible=icon]:hidden">
            {t("проекты загружаются…")}
          </span>
        </SidebarMenuItem>
      ) : projects.isError ? (
        <SidebarMenuItem>
          <span className="block px-2 py-1 text-xs text-sidebar-foreground/70 group-data-[collapsible=icon]:hidden">
            {t("проекты не загрузились")}
          </span>
        </SidebarMenuItem>
      ) : null}
      {visible.map((p) => {
        const expanded = isOpen(open, p.id, pid);
        const state = stateOf.get(p.id);
        const active = activeItem(pathname, p.id);
        return (
          <SidebarMenuItem key={p.id}>
            <SidebarMenuButton asChild tooltip={p.name} className={LINK_COLOR}>
              <Link to={`/p/${p.id}`}>
                <span
                  aria-hidden="true"
                  className="flex size-5 shrink-0 items-center justify-center rounded-md bg-sidebar-primary font-display text-xs font-semibold text-sidebar-primary-foreground"
                >
                  {p.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="truncate">{p.name}</span>
                {state ? <StateDot state={state} className="ml-auto mr-5" /> : null}
              </Link>
            </SidebarMenuButton>
            <SidebarMenuAction
              type="button"
              aria-label={expanded ? t("Свернуть проект {name}", { name: p.name }) : t("Развернуть проект {name}", { name: p.name })}
              aria-expanded={expanded}
              onClick={() => toggle(p.id)}
            >
              <ChevronRightIcon className={cn("transition-transform", expanded && "rotate-90")} />
            </SidebarMenuAction>
            {expanded ? (
              <SidebarMenuSub>
                <SidebarMenuSubItem>
                  <SidebarMenuSubButton asChild size="sm" isActive={active === "overview"} className={LINK_COLOR}>
                    <Link to={`/p/${p.id}/overview`} aria-current={active === "overview" ? "page" : undefined}>
                      <LayoutDashboardIcon />
                      <span>{t("О проекте")}</span>
                    </Link>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
                <NewChatItem id={p.id} />
                <ProjectChats id={p.id} active={typeof active === "object" && active ? active.chat : null} />
                <SidebarMenuSubItem>
                  <SidebarMenuSubButton asChild size="sm" isActive={active === "board"} className={LINK_COLOR}>
                    <Link to={`/p/${p.id}`} aria-current={active === "board" ? "page" : undefined}>
                      <KanbanIcon />
                      <span>{t("Доска")}</span>
                    </Link>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
                <SidebarMenuSubItem>
                  <SidebarMenuSubButton asChild size="sm" isActive={active === "docs"} className={LINK_COLOR}>
                    <Link to={`/p/${p.id}/docs`} aria-current={active === "docs" ? "page" : undefined}>
                      <FileTextIcon />
                      <span>{t("Документы")}</span>
                    </Link>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
                <SidebarMenuSubItem>
                  <SidebarMenuSubButton asChild size="sm" isActive={active === "settings"} className={LINK_COLOR}>
                    <Link to={`/projects/${p.id}/edit`} aria-current={active === "settings" ? "page" : undefined}>
                      <SettingsIcon />
                      <span>{t("Настройки")}</span>
                    </Link>
                  </SidebarMenuSubButton>
                </SidebarMenuSubItem>
              </SidebarMenuSub>
            ) : null}
          </SidebarMenuItem>
        );
      })}
      {projects.isSuccess && visible.length === 0 ? (
        <SidebarMenuItem>
          <span className="block px-2 py-1 text-xs text-sidebar-foreground/70 group-data-[collapsible=icon]:hidden">
            {t("проектов нет")}
          </span>
        </SidebarMenuItem>
      ) : null}
      <SidebarMenuItem>
        <SidebarMenuButton asChild tooltip={t("Подключить новый проект")} className={LINK_COLOR}>
          <Link to="/projects/new" aria-label={t("Подключить новый проект")}>
            <PlusIcon />
            <span>{t("Подключить новый проект")}</span>
          </Link>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
