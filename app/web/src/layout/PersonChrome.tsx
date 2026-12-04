import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, ChevronsUpDownIcon, InboxIcon, LogOutIcon, SearchIcon, UserRoundIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { SidebarMenuButton } from "@/components/ui/sidebar";
import { isMac, notifyError } from "@/components/app";
import { t } from "@/i18n";
import { qk } from "../api.ts";
import type { Me } from "../api.ts";
import { getMyWaiting, logout, meKeys } from "../api/me.ts";
import { personPath, roleIn } from "../auth/viewer.ts";
import { PROJECT_ROLE_LABEL } from "../pages/people/labels.ts";
import type { NavGroup } from "./nav.ts";

// Меню и шапка для человека со своим входом (SPR-46-WEB-LOGIN): только его разделы и проекты, кто вошёл, «Выйти».

/** Меню человека: из главной части — только открытые ему разделы; низ панели (расход, настройки) — владельцу. */
export function personNavGroups(groups: NavGroup[]): NavGroup[] {
  return groups
    .filter((g) => g.place === "main")
    .map((g) => ({ ...g, items: g.items.filter((item) => personPath(item.to)) }));
}

/** Переключатель проекта человека: только проекты, где он участник, с его ролью. */
export function PersonProjectSwitcher({ pid, me }: { pid: number | null; me: Me }) {
  const navigate = useNavigate();
  const current = pid === null ? undefined : me.projects.find((p) => p.id === pid);
  const title = pid === null ? t("Выберите проект") : (current?.name ?? t("проект {pid}", { pid }));
  const role = current ? PROJECT_ROLE_LABEL[current.role] : pid === null ? t("проект не выбран") : t("вы не участник");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton
          size="lg"
          aria-label={t("Проект")}
          tooltip={`${title} · ${role}`}
          className="h-auto min-h-12 py-2 shadow-[inset_0_0_0_1px_var(--color-sidebar-border)] hover:shadow-[inset_0_0_0_1px_var(--color-input)]"
        >
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-sidebar-primary font-display text-sm font-semibold text-sidebar-primary-foreground shadow-sm"
          >
            {pid === null ? "?" : title.slice(0, 1).toUpperCase()}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 leading-tight">
            <span data-slot="project-name" className="truncate font-display text-[15px] font-semibold tracking-[-0.005em]">
              {title}
            </span>
            <span className="truncate text-xs text-sidebar-foreground/70">{role}</span>
          </span>
          <ChevronsUpDownIcon className="ml-auto" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" className="w-(--radix-dropdown-menu-trigger-width) min-w-60">
        <DropdownMenuLabel className="text-xs text-muted-foreground">{t("Ваши проекты")}</DropdownMenuLabel>
        {me.projects.length === 0 ? <DropdownMenuItem disabled>{t("вас пока не добавили в проекты")}</DropdownMenuItem> : null}
        {me.projects.map((p) => (
          <DropdownMenuItem key={p.id} onSelect={() => navigate(`/p/${p.id}`)} className="items-start">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate">{p.name}</span>
              <span className="truncate text-xs text-muted-foreground">{PROJECT_ROLE_LABEL[p.role]}</span>
            </span>
            {p.id === pid ? <CheckIcon className="mt-0.5" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const PILL =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2 text-[13px] whitespace-nowrap no-underline tabular-nums text-muted-foreground! transition-colors hover:bg-accent hover:text-foreground! hover:no-underline";

/** Кто вошёл: имя и роль в текущем проекте; в меню — «Выйти». */
export function WhoAmI({ pid, me }: { pid: number | null; me: Me }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const name = me.user?.name ?? me.actor.name;
  const role = roleIn(me, pid);
  const roleText = role ? PROJECT_ROLE_LABEL[role] : null;
  const out = useMutation({
    mutationFn: logout,
    onSuccess: async () => {
      // всё прочитанное от имени человека — забыть; «кто я» заново — 401, и сайт покажет «Войдите»
      client.removeQueries({ predicate: (q) => q.queryKey[0] !== qk.me()[0] });
      await client.resetQueries({ queryKey: qk.me(), exact: true });
      navigate("/", { replace: true });
    },
    onError: (e) => notifyError(e, t("Не удалось выйти")),
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-slot="who-am-i"
          aria-label={roleText ? t("Вы вошли: {name}, {role}", { name, role: roleText }) : t("Вы вошли: {name}", { name })}
          className={cn(PILL, "cursor-pointer bg-transparent")}
        >
          <UserRoundIcon aria-hidden="true" className="size-3.5" />
          <span className="max-w-40 truncate text-foreground">{name}</span>
          {roleText ? <span className="max-md:hidden">· {roleText}</span> : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        <DropdownMenuLabel className="flex flex-col gap-0.5">
          <span className="truncate">{name}</span>
          <span className="text-xs font-normal text-muted-foreground">{roleText ?? t("вход по ссылке из Telegram")}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={out.isPending} onSelect={() => out.mutate()}>
          <LogOutIcon />
          {t("Выйти")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Правая часть шапки человека: поиск, его «Ждёт меня» и кто вошёл. */
export function PersonStatus({ pid, me, onSearch }: { pid: number | null; me: Me; onSearch: () => void }) {
  const waiting = useQuery({ queryKey: meKeys.myWaiting(), queryFn: getMyWaiting, refetchInterval: 60_000 });
  const mac = isMac();
  const count = waiting.data?.items.filter((i) => i.mine).length ?? 0;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={t("Поиск")}
        aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
        title={t("Поиск и команды")}
        onClick={onSearch}
        className="h-8 gap-2 border-border bg-card px-2 text-muted-foreground shadow-none"
      >
        <SearchIcon aria-hidden="true" />
        <Kbd className="max-md:hidden">{mac ? "⌘K" : "Ctrl K"}</Kbd>
      </Button>
      <Link
        to="/"
        data-slot="waiting-count"
        data-tone={count > 0 ? "attention" : undefined}
        aria-label={t("Ждёт меня: {n}", { n: count })}
        title={t("Ждёт меня: {n}", { n: count })}
        className={cn(PILL, count > 0 && "bg-signal font-semibold text-signal-foreground! hover:bg-signal/88 hover:text-signal-foreground!")}
      >
        <InboxIcon aria-hidden="true" className="size-3.5" />
        {count}
      </Link>
      <WhoAmI pid={pid} me={me} />
    </>
  );
}
