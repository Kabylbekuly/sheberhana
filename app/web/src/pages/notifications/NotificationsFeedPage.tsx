import { Link, useSearchParams } from "react-router";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { EmptyState, ErrorState, InlineError, LoadingState, Page, PageHeader, SwitchField } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { listNotifications, qk, unreadCount } from "../../api.ts";
import { t } from "@/i18n";
import { NotificationRow, useNotificationActions, useProjectName } from "./items.tsx";

const PAGE = 50;

/** Все уведомления: новые сверху, фильтр «только непрочитанные» (в адресе `?unread=1`), «Показать ещё» по `before`. */
export function NotificationsFeedPage() {
  const [params, setParams] = useSearchParams();
  const unread = params.get("unread") === "1";
  const feed = useInfiniteQuery({
    queryKey: qk.notificationsFeed(unread),
    queryFn: ({ pageParam }) =>
      listNotifications({ limit: PAGE, ...(unread ? { unread } : {}), ...(pageParam !== null ? { before: pageParam } : {}) }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.next_before,
  });
  const count = useQuery({ queryKey: qk.notificationsUnread(), queryFn: () => unreadCount() });
  const projectName = useProjectName();
  const actions = useNotificationActions();
  const items = feed.data?.pages.flatMap((p) => p.items) ?? [];
  const n = count.data?.count ?? 0;

  return (
    <Page header={<PageHeader />}>
      <div className="flex max-w-3xl flex-wrap items-center justify-between gap-3">
        <SwitchField
          label={t("Только непрочитанные")}
          checked={unread}
          onCheckedChange={(on) => setParams(on ? { unread: "1" } : {}, { replace: true })}
        />
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={n === 0 || actions.readAllPending} onClick={actions.readAll}>
            {n > 0 ? t("Прочитать все ({n})", { n }) : t("Прочитать все")}
          </Button>
          <Button asChild variant="ghost" size="sm">
            <Link to="/notifications" className="text-foreground! no-underline">
              {t("Настройки")}
            </Link>
          </Button>
        </div>
      </div>
      {feed.isError && !feed.data ? (
        <ErrorState error={feed.error} onRetry={() => void feed.refetch()} />
      ) : !feed.data ? (
        <LoadingState />
      ) : items.length === 0 ? (
        <EmptyState
          title={unread ? t("Непрочитанных нет") : t("Уведомлений пока нет")}
          description={
            unread
              ? t("Все уведомления прочитаны.")
              : t("Сюда попадают вопросы агентов, сбои, задачи на приёмку и другие события по правилам на странице «Уведомления».")
          }
        />
      ) : (
        <div className="flex max-w-3xl flex-col gap-2">
          <ul aria-label={t("Уведомления")} className="m-0 flex list-none flex-col gap-0.5 p-0">
            {items.map((item) => (
              <li key={item.id}>
                <NotificationRow n={item} projectName={projectName(item.project_id)} onOpen={actions.open} />
              </li>
            ))}
          </ul>
          {feed.isFetchNextPageError ? <InlineError error={feed.error} /> : null}
          {feed.hasNextPage ? (
            <div>
              <Button
                type="button"
                variant="outline"
                disabled={feed.isFetchingNextPage}
                aria-busy={feed.isFetchingNextPage || undefined}
                onClick={() => void feed.fetchNextPage()}
              >
                {feed.isFetchingNextPage ? <Spinner aria-hidden="true" /> : null}
                {t("Показать ещё")}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </Page>
  );
}
