import { Link, Navigate, Outlet, useLocation, useParams } from "react-router";
import { SettingsIcon } from "lucide-react";
import { useIsOwner } from "../people/owner.ts";
import { settingsTabUrl, visibleSettingsTabs } from "./tabs.ts";

const TAB =
  "relative inline-flex h-10 shrink-0 items-center justify-center gap-1.5 px-2.5 text-[13px] font-medium whitespace-nowrap text-muted-foreground! no-underline transition-colors hover:text-foreground! hover:no-underline focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-transparent aria-[current=page]:text-foreground! aria-[current=page]:after:bg-primary [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:opacity-70 aria-[current=page]:[&_svg]:opacity-100";

/**
 * «Настройки» — одна страница со вкладками: полоса вкладок над страницей раздела. Каждая вкладка —
 * прежняя страница по прежнему адресу, поэтому старые ссылки открываются той же вкладкой.
 */
export function SettingsLayout() {
  const { pathname } = useLocation();
  // вкладки владельца («Люди») — только ему
  const tabs = visibleSettingsTabs(useIsOwner());
  return (
    <div data-slot="settings" className="flex h-full min-h-0 flex-col">
      <div
        data-slot="settings-tabs"
        className="flex shrink-0 items-center gap-3 border-b border-border bg-background px-4 md:px-5"
      >
        <span className="flex shrink-0 items-center gap-1.5 pr-1 font-display text-[13px] font-semibold text-foreground max-md:hidden">
          <SettingsIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          Настройки
        </span>
        <nav
          aria-label="Вкладки настроек"
          className="min-w-0 flex-1 overflow-x-auto [mask-image:linear-gradient(to_right,#000_calc(100%-32px),transparent)] [scrollbar-width:none]"
        >
          {/* без <ul>/<li>: списки страницы раздела (роли, агенты) не смешиваются со вкладками */}
          <div className="inline-flex items-center gap-0.5 pr-8">
            {tabs.map((t) => (
              <Link key={t.id} to={t.to} aria-current={t.active(pathname) ? "page" : undefined} className={TAB}>
                <t.icon aria-hidden="true" />
                {t.label}
              </Link>
            ))}
          </div>
        </nav>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <Outlet />
      </div>
    </div>
  );
}

/** `/settings` — первая вкладка; `/settings/<вкладка>` — её страница по прежнему адресу; неизвестная — первая. */
export function SettingsRedirect() {
  const { tab } = useParams();
  return <Navigate to={settingsTabUrl(tab) ?? settingsTabUrl(undefined)!} replace />;
}
