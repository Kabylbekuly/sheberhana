import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MyWaitingItem, MyWaitingKind } from "../../../api/me.ts";
import { getMyWaiting, markRemindersRead, meKeys } from "../../../api/me.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { ago } from "../../../format.ts";
import { t } from "@/i18n";

/** Подпись вида пункта личного «Ждёт меня»: русская строка — ключ словаря, переводится при показе. */
export const MY_WAITING_KIND_LABEL: Record<MyWaitingKind, string> = {
  signal: "сигнал",
  author: "ждут вашего ответа",
  retest: "перепроверка",
  task: "ваша задача",
  conclusion: "вывод темы",
  due: "срок темы",
  duty: "зовут дежурного",
  mention: "упоминание",
};

/** Адрес на сайте из ссылки сервиса: путь — как есть, полный адрес — его путь; не разобрать — `null`. */
export function sitePath(link: string): string | null {
  if (link.startsWith("/") && !link.startsWith("//")) return link;
  try {
    const u = new URL(link);
    return u.protocol === "http:" || u.protocol === "https:" ? u.pathname + u.search + u.hash : null;
  } catch {
    return null;
  }
}

/** Ссылка пункта: адрес от сервиса; не разобрать — в тему или задачу по полям пункта. */
export function itemLink(i: MyWaitingItem): string {
  const path = sitePath(i.link);
  if (path !== null) return path;
  if (i.task_id !== null) return `/p/${i.project_id}/tasks/${encodeURIComponent(i.task_id)}`;
  return i.topic_num === null ? `/p/${i.project_id}/chat` : `/p/${i.project_id}/room/${i.topic_num}`;
}

function Item({ item }: { item: MyWaitingItem }) {
  return (
    <li data-slot="my-waiting-item" className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={item.overdue ? "destructive" : "secondary"}>{t(MY_WAITING_KIND_LABEL[item.kind])}</Badge>
        <span className="truncate">{item.project_name}</span>
        <span>· {ago(item.since)}</span>
        {item.overdue ? <span className="font-medium text-destructive">{t("· просрочено")}</span> : null}
      </div>
      <Link to={itemLink(item)} className="min-w-0 break-words text-sm font-medium">
        {item.text || item.title}
      </Link>
    </li>
  );
}

/**
 * Личное «Ждёт меня» человека со своим входом (`GET /api/me/waiting`): перепроверки, его задачи, темы, где ждут
 * его ответа, упоминания — только в его проектах; каждый пункт ведёт в тему или задачу. Ниже — напоминания.
 */
export function MyWaitingList() {
  const client = useQueryClient();
  const waiting = useQuery({ queryKey: meKeys.myWaiting(), queryFn: getMyWaiting, refetchInterval: 60_000 });
  const read = useMutation({
    mutationFn: () => markRemindersRead(),
    onSuccess: () => client.invalidateQueries({ queryKey: meKeys.myWaiting() }),
  });

  if (waiting.isError) {
    return <ErrorState error={waiting.error} title={t("Не удалось загрузить «Ждёт меня»")} onRetry={() => void waiting.refetch()} />;
  }
  if (!waiting.data) return <LoadingState text={t("загружаю, что ждёт вас…")} />;

  const items = waiting.data.items.filter((i) => i.mine);
  const reminders = waiting.data.reminders;
  return (
    <div className="flex w-full min-w-0 flex-col gap-5">
      {items.length === 0 ? (
        <EmptyState
          title={t("Ничего не ждёт")}
          description={t("Когда вас позовут в теме, назначат задачу или перепроверку — она появится здесь.")}
        />
      ) : (
        <ul aria-label={t("Ждёт меня")} className="m-0 flex list-none flex-col gap-2 p-0">
          {items.map((i) => (
            <Item key={`${i.kind}-${i.project_id}-${i.topic_num ?? ""}-${i.task_id ?? ""}-${i.since}`} item={i} />
          ))}
        </ul>
      )}
      {reminders.length > 0 ? (
        <section aria-label={t("Напоминания")} className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-sm font-semibold">
              {waiting.data.unread > 0 ? t("Напоминания · новых {n}", { n: waiting.data.unread }) : t("Напоминания")}
            </h2>
            {waiting.data.unread > 0 ? (
              <Button size="sm" variant="outline" disabled={read.isPending} onClick={() => read.mutate()}>
                {t("Отметить прочитанными")}
              </Button>
            ) : null}
          </div>
          <InlineError error={read.error} />
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {reminders.map((r) => (
              <li key={r.id} data-read={r.read ? "true" : undefined} className="text-sm data-[read=true]:text-muted-foreground">
                <Link to={sitePath(r.link) ?? "/"}>{r.text}</Link>
                <span className="text-xs text-muted-foreground"> · {ago(r.sent)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
