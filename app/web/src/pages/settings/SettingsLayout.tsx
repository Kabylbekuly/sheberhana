import { Link, Navigate, Outlet, useLocation, useParams } from "react-router";
import { SettingsIcon } from "lucide-react";
import { t } from "@/i18n";
import { Disclosure } from "@/components/app/disclosure";
import { useIsOwner } from "../people/owner.ts";
import { SETTINGS_GROUPS, settingsTabUrl, visibleSettingsTabs } from "./tabs.ts";

const ITEM =
  "relative inline-flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-[13px] font-medium whitespace-nowrap text-muted-foreground! no-underline transition-colors hover:bg-accent hover:text-foreground! hover:no-underline focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-accent aria-[current=page]:text-foreground! md:flex md:w-full [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:opacity-70 aria-[current=page]:[&_svg]:opacity-100";

/**
 * «Настройки» — одна страница с разделами: на широком экране слева колонка разделов по группам
 * («Исполнители ИИ», «Работа», «Дополнительно»), на телефоне — прокручиваемая полоса над страницей.
 * Каждый раздел — прежняя страница по прежнему адресу, поэтому старые ссылки открываются тем же разделом.
 */
export function SettingsLayout() {
  const { pathname } = useLocation();
  // разделы владельца («Люди») — только ему
  const tabs = visibleSettingsTabs(useIsOwner());
  return (
    <div data-slot="settings" className="flex h-full min-h-0 flex-col md:flex-row">
      <aside
        data-slot="settings-tabs"
        className="flex shrink-0 flex-col border-border bg-background max-md:border-b md:w-56 md:overflow-y-auto md:border-r md:px-3 md:py-4"
      >
        <span className="flex items-center gap-1.5 px-2.5 pb-3 font-display text-[13px] font-semibold text-foreground max-md:hidden">
          <SettingsIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          {t("Настройки")}
        </span>
        <nav
          aria-label={t("Вкладки настроек")}
          className="max-md:overflow-x-auto max-md:px-4 max-md:py-1.5 max-md:[mask-image:linear-gradient(to_right,#000_calc(100%-32px),transparent)] max-md:[scrollbar-width:none]"
        >
          {/* без <ul>/<li>: списки страницы раздела (роли, агенты) не смешиваются с разделами */}
          <div className="inline-flex items-center gap-0.5 max-md:pr-8 md:flex md:flex-col md:items-stretch md:gap-4">
            {SETTINGS_GROUPS.map((g) => {
              const items = tabs.filter((tab) => tab.group === g.id);
              if (items.length === 0) return null;
              const links = items.map((tab) => (
                <Link key={tab.id} to={tab.to} aria-current={tab.active(pathname) ? "page" : undefined} className={ITEM}>
                  <tab.icon aria-hidden="true" />
                  {tab.label}
                </Link>
              ));
              // открыт, если в нём текущий раздел; «Люди» появляются, когда станет известно, что это владелец, —
              // ключ с признаком открытия раскрывает группу и тогда
              const open = items.some((tab) => tab.active(pathname));
              if (g.id === "more") return (
                <div key={g.id} role="group" aria-label={g.label} className="contents">
                  <Disclosure key={`${pathname}:${open}`} title={g.label} defaultOpen={open}
                    className="flex items-center md:flex-col md:items-stretch"
                    contentClassName="flex items-center gap-0.5 md:flex-col md:items-stretch">
                    {links}
                  </Disclosure>
                </div>
              );
              return (
                <div key={g.id} role="group" aria-label={g.label} className="contents md:flex md:flex-col md:gap-0.5">
                  <span aria-hidden="true" className="px-2.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase max-md:hidden">
                    {g.label}
                  </span>
                  {links}
                </div>
              );
            })}
          </div>
        </nav>
      </aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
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
