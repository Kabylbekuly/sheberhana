import { Fragment, createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { Link, useInRouterContext, useLocation } from "react-router";
import { ArrowLeftIcon, MoreHorizontalIcon } from "lucide-react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { pagePath, tabTitle, type PagePath } from "../../layout/path.ts";
import { objectSwitch, type ObjectSwitch } from "../../layout/switch.ts";
import { ObjectSwitcher } from "../../layout/CrumbSwitcher.tsx";

/** Что каркас сайта даёт шапке страницы: имена проектов для пути и общую правую часть. */
export interface PageChrome {
  /** Имя проекта по номеру; пока список не загружен — `undefined`. */
  projectName: (pid: number) => string | undefined;
  /** Правая часть шапки, одна на все страницы: поиск, живой статус, «Ждёт меня». */
  status?: ReactNode;
  /** Кнопка меню для телефона — в начале шапки (на компьютере ничего не рисует). */
  menu?: ReactNode;
  /** Шапка страницы появилась (возвращает отписку): пока она есть, запасная полоса с меню не нужна. */
  headerMounted?: () => () => void;
}

export const PageChromeContext = createContext<PageChrome | null>(null);

export interface PageHeaderProps {
  /** Заголовок страницы; по умолчанию — из адреса (`pagePath`). Он же `<h1>` и вкладка браузера. */
  title?: string;
  /** Имя объекта из адреса (задача, страница базы знаний, агент, дата): встаёт в путь или в заголовок. */
  object?: string;
  /** Действия страницы справа; на телефоне — в меню «⋯». */
  actions?: ReactNode;
  /** Мелкая приписка после заголовка (счётчик, статус). */
  meta?: ReactNode;
  /** Клик по заголовку (например, переименовать); `hint` — подсказка при наведении. */
  onTitleClick?: { hint: string; run: () => void };
  className?: string;
}

const NO_PATH: PagePath = { crumbs: [], title: "", pid: null };

/**
 * Шапка страницы, одна на весь сайт: путь `Проект › Раздел › Объект` по адресу, заголовок `<h1>`,
 * действия страницы и общая правая часть (поиск, живой статус, «Ждёт меня»). Вкладку браузера
 * ставит она же: `<страница> — <проект> — SHEBERHANA`.
 */
export function PageHeader(props: PageHeaderProps) {
  return useInRouterContext() ? <RoutedHeader {...props} /> : <HeaderView {...props} path={NO_PATH} />;
}

function RoutedHeader(props: PageHeaderProps) {
  const { pathname } = useLocation();
  const chrome = useContext(PageChromeContext);
  const pid = pagePath(pathname).pid;
  const project = pid === null ? undefined : chrome?.projectName(pid);
  return (
    <HeaderView
      {...props}
      path={pagePath(pathname, { project, object: props.object })}
      project={project}
      sw={objectSwitch(pathname)}
      switchers
    />
  );
}

function HeaderView({
  title: ownTitle,
  actions,
  meta,
  onTitleClick,
  className,
  path,
  project,
  sw = null,
  switchers = false,
}: PageHeaderProps & { path: PagePath; project?: string; sw?: ObjectSwitch | null; switchers?: boolean }) {
  const chrome = useContext(PageChromeContext);
  const mobile = useIsMobile();
  const [menuOpen, setMenuOpen] = useState(false);
  const actionsId = useId();
  const title = ownTitle ?? path.title;
  const tab = tabTitle(title, project);
  useEffect(() => {
    document.title = tab;
  }, [tab]);
  const headerMounted = chrome?.headerMounted;
  useEffect(() => headerMounted?.(), [headerMounted]);

  const crumbs = path.crumbs;
  const back = crumbs.findLast((c) => c.to !== undefined);
  return (
    <header
      data-slot="page-header"
      className={cn(
        "flex min-h-13 shrink-0 flex-wrap items-center md:flex-nowrap gap-x-3 gap-y-1.5 border-b border-border bg-background/85 px-4 py-2 backdrop-blur-md md:px-5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 md:min-w-36">
        {chrome?.menu}
        {back?.to ? (
          // на телефоне от пути остаётся последнее звено — заголовок — и стрелка на звено выше
          <Button asChild variant="ghost" size="icon-sm" className="shrink-0 text-foreground! md:hidden">
            <Link to={back.to} aria-label={t("Назад: {label}", { label: back.label })} data-slot="page-back">
              <ArrowLeftIcon aria-hidden="true" />
            </Link>
          </Button>
        ) : null}
        {crumbs.length ? (
          <Breadcrumb aria-label={t("Путь")} className="min-w-0 shrink text-[13px] max-md:hidden">
            <BreadcrumbList className="flex-nowrap">
              {crumbs.map((c, i) => (
                <Fragment key={i}>
                  {/* проекты переключают в дереве бокового меню — у звена проекта своего переключателя нет */}
                  <BreadcrumbItem className="min-w-0 gap-0.5">
                    {c.to ? (
                      <BreadcrumbLink asChild>
                        <Link to={c.to} className="max-w-48 truncate">
                          {c.label}
                        </Link>
                      </BreadcrumbLink>
                    ) : (
                      <span className="max-w-48 truncate">{c.label}</span>
                    )}
                  </BreadcrumbItem>
                  <BreadcrumbSeparator />
                </Fragment>
              ))}
            </BreadcrumbList>
          </Breadcrumb>
        ) : null}
        <h1 title={onTitleClick ? undefined : title} className="m-0 min-w-0 truncate font-display text-title font-semibold tracking-[-0.012em] text-foreground">
          {onTitleClick ? (
            <button
              type="button"
              data-slot="title-button"
              title={`${title} — ${onTitleClick.hint}`}
              onClick={onTitleClick.run}
              className="max-w-full cursor-text truncate rounded-md px-1 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            >
              {title}
            </button>
          ) : (
            title
          )}
        </h1>
        {switchers && sw ? <ObjectSwitcher sw={sw} title={title} /> : null}
        {meta ? <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">{meta}</div> : null}
      </div>
      {actions && mobile ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("Действия")}
          aria-expanded={menuOpen}
          aria-controls={actionsId}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <MoreHorizontalIcon aria-hidden="true" />
        </Button>
      ) : null}
      {/* действия остаются на своём месте в дереве и на телефоне: состояние кнопок и их окон не теряется */}
      {actions ? (
        <div
          id={actionsId}
          data-slot="page-actions"
          hidden={mobile && !menuOpen}
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-2 md:justify-end [&>*]:shrink-0",
            mobile && "order-last basis-full border-t border-border pt-1.5",
          )}
        >
          {actions}
        </div>
      ) : null}
      {chrome?.status ? (
        // без разделителя: правая часть часто пустая (никто не работает, лимит в норме, ничего не ждёт)
        <div data-slot="page-status" className="flex shrink-0 items-center gap-1.5">
          {chrome.status}
        </div>
      ) : null}
    </header>
  );
}

export interface PageProps {
  header?: ReactNode;
  children?: ReactNode;
  /** На всю высоту без прокрутки самой страницы (доска): прокручивают дети. */
  fill?: boolean;
  className?: string;
}

/** Обёртка страницы: заголовок сверху и содержимое с отступами. */
export function Page({ header, children, fill, className }: PageProps) {
  return (
    <div
      data-slot="page"
      data-fill={fill ? "true" : undefined}
      className={cn("flex min-h-0 flex-col text-ui text-foreground", fill ? "h-full overflow-hidden" : "min-h-full")}
    >
      {header}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-5 p-4 md:px-6 md:py-5",
          // без fill содержимое прокручивается целиком: блоки не сжимаются, иначе вылезают друг на друга
          fill ? "overflow-hidden" : "overflow-auto [&>*]:shrink-0",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}
