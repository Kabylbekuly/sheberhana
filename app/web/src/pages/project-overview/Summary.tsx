import type { ReactNode } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import type { AttentionItem, ProjectSummary } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState, ErrorState, TaskRef } from "@/components/app";
import { getDashboard, getProjectSummary, qk } from "../../api.ts";
import { STATUS_LABEL, ago, money } from "../../format.ts";
import { ATTENTION_KIND_LABEL, taskUrl } from "../dashboard/labels.tsx";
import { Block, Loading } from "./Block.tsx";
import { percent } from "./Estimates.tsx";

const LIST = "m-0 flex list-none flex-col gap-1 p-0";

function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const dd = n % 100;
  if (d === 1 && dd !== 11) return one;
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return few;
  return many;
}

function Answer({ id, title, aside, children }: { id: string; title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <Card className="gap-0 py-3">
      <CardContent className="px-4">
        <Block id={id} title={title} aside={aside}>
          {children}
        </Block>
      </CardContent>
    </Card>
  );
}

/** Главное число блока и подпись к нему. */
function Big({ slot, value, label }: { slot: string; value: ReactNode; label: ReactNode }) {
  return (
    <p className="m-0 flex items-baseline gap-2">
      <b data-slot={slot} className="text-2xl font-semibold tabular-nums">
        {value}
      </b>
      <span className="text-sm text-muted-foreground">{label}</span>
    </p>
  );
}

function WaitingRow({ item, pid }: { item: AttentionItem; pid: number }) {
  const kind = ATTENTION_KIND_LABEL[item.kind];
  return (
    <li className="flex min-w-0 items-baseline gap-2 text-sm">
      <span className="shrink-0 text-xs text-muted-foreground">{kind}</span>
      {item.task_id ? (
        <TaskRef id={item.task_id} title={item.title} to={taskUrl(pid, item.task_id)} />
      ) : (
        <Link to="/" className="min-w-0 truncate underline-offset-4 hover:underline">
          {item.title ?? item.text}
        </Link>
      )}
    </li>
  );
}

/** Ждёт меня: сколько и три первых пункта. */
function Waiting({ s, pid }: { s: ProjectSummary; pid: number }) {
  const n = s.waiting.count;
  return (
    <Answer id="waiting" title="Ждёт меня" aside={n > 0 ? <Link to="/">Все</Link> : null}>
      {n === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">Ничего не ждёт — решать нечего</p>
      ) : (
        <>
          <Big slot="summary-waiting" value={n} label={`${plural(n, "пункт ждёт", "пункта ждут", "пунктов ждут")} решения`} />
          <ul className={LIST}>
            {s.waiting.top3.map((it, i) => (
              <WaitingRow key={`${it.kind}:${it.task_id ?? it.plan_id ?? it.question_id ?? i}`} item={it} pid={pid} />
            ))}
          </ul>
        </>
      )}
    </Answer>
  );
}

/** Идёт ли работа: работают N или стоит; застрявшие задачи. */
function Work({ s, pid }: { s: ProjectSummary; pid: number }) {
  const n = s.live.length;
  return (
    <Answer id="work" title="Работа" aside={<Link to={`/p/${pid}/overview?tab=agents`}>Исполнители</Link>}>
      <p data-slot="work-state" className="m-0 text-sm">
        {n > 0 ? (
          <>
            работают <b className="tabular-nums">{n}</b>
          </>
        ) : (
          <span className="text-muted-foreground">стоит — никто не работает</span>
        )}
      </p>
      {s.stuck.count > 0 ? (
        <div className="flex flex-col gap-1" data-slot="stuck">
          <p className="m-0 text-xs text-warning">
            Застряли дольше суток: <b className="tabular-nums">{s.stuck.count}</b>
          </p>
          <ul className={LIST}>
            {s.stuck.top3.map((t) => (
              <li key={t.task_id} className="flex min-w-0 items-baseline gap-2 text-sm">
                <TaskRef id={t.task_id} title={t.title} to={taskUrl(pid, t.task_id)} />
                <span className="shrink-0 text-xs text-muted-foreground">
                  {STATUS_LABEL[t.status].toLowerCase()} · {ago(t.updated)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">Застрявших задач нет</p>
      )}
    </Answer>
  );
}

/** Куда движемся: активный план или цель проекта, прогресс X из Y. */
function Goal({ s, pid }: { s: ProjectSummary; pid: number }) {
  const p = s.plan;
  return (
    <Answer id="plan" title="Куда движемся" aside={<Link to={`/ideas?project=${pid}`}>Идеи</Link>}>
      {!p ? (
        <p className="m-0 text-sm text-muted-foreground">
          Цели нет. <Link to={`/projects/${pid}/edit`}>Поставить цель</Link>
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <p className="m-0 line-clamp-2 text-sm" title={p.title}>
            {p.title}
          </p>
          {p.total > 0 ? (
            <>
              <p data-slot="plan-progress" className="m-0 text-sm">
                готово <b className="tabular-nums">{p.done}</b> из <b className="tabular-nums">{p.total}</b>
              </p>
              <div
                role="progressbar"
                aria-label="Прогресс плана"
                aria-valuemin={0}
                aria-valuemax={p.total}
                aria-valuenow={p.done}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div className="h-full bg-primary" style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} />
              </div>
            </>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              Задач по цели пока нет. <Link to={`/ideas?project=${pid}`}>Обсудить план</Link>
            </p>
          )}
        </div>
      )}
    </Answer>
  );
}

/** Сколько стоит: расход сегодня и за 7 дней, влито за 7 дней. */
function Cost({ s }: { s: ProjectSummary }) {
  return (
    <Answer id="cost" title="Сколько стоит" aside={<Link to="/usage">Расход</Link>}>
      <dl className="m-0 grid grid-cols-3 gap-2 text-sm">
        {[
          ["cost-today", "сегодня", money(s.cost_today)],
          ["cost-7d", "за 7 дней", money(s.cost_7d)],
          ["merged-7d", "влито за 7 дней", String(s.merged_7d)],
        ].map(([slot, label, value]) => (
          <div key={slot} className="flex flex-col">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd data-slot={slot} className="m-0 font-semibold tabular-nums">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </Answer>
  );
}

/** Строка-предупреждение: оценки lead расходятся с фактом; таблица — на вкладке «Исполнители». */
function EstimatesAlert({ s, pid }: { s: ProjectSummary; pid: number }) {
  const a = s.estimates_alert;
  if (!a) return null;
  return (
    <p role="status" data-slot="estimates-alert" className="m-0 rounded-md border border-warning/60 bg-warning/10 px-3 py-1.5 text-sm text-warning">
      Оценки lead расходятся с фактом: в пределах ±30% только {percent(a.share_within_30)} задач (порог {percent(a.threshold)}).{" "}
      <Link to={`/p/${pid}/overview?tab=agents`}>Подробнее</Link>
    </p>
  );
}

/** Пустой проект: ни задач, ни цели, ни работы, ни расхода. */
function isEmpty(s: ProjectSummary, tasks: number | undefined): boolean {
  return (
    tasks === 0 &&
    s.plan === null &&
    s.waiting.count === 0 &&
    s.live.length === 0 &&
    s.stuck.count === 0 &&
    s.merged_7d === 0 &&
    s.cost_7d === 0
  );
}

/** Вкладка «Сводка»: четыре ответа — что ждёт меня, идёт ли работа, куда движемся, сколько стоит. */
export function Summary({ pid }: { pid: number }) {
  const q = useQuery({ queryKey: qk.projectSummary(pid), queryFn: () => getProjectSummary(pid) });
  // число задач — из панели; без панели (ошибка) проект пустым не считается
  const dash = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  const row = dash.data?.projects.find((p) => p.id === pid);
  const tasks = row ? Object.values(row.counts).reduce((a, b) => a + b, 0) : undefined;

  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (!q.data || dash.isPending) {
    return (
      <div aria-busy="true" className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <Loading key={i} />
        ))}
      </div>
    );
  }
  const s = q.data;
  if (isEmpty(s, tasks)) {
    return (
      <EmptyState
        className="rounded-md border border-dashed border-border"
        title="В проекте пока пусто"
        description="Поставьте цель — lead разложит её на задачи, или создайте первую задачу сами."
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button asChild>
              <Link to={`/projects/${pid}/edit`} className="text-primary-foreground! no-underline">
                Поставить цель
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link to={`/p/${pid}/tasks/new`} className="text-foreground! no-underline">
                Создать задачу
              </Link>
            </Button>
          </div>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <EstimatesAlert s={s} pid={pid} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Waiting s={s} pid={pid} />
        <Work s={s} pid={pid} />
        <Goal s={s} pid={pid} />
        <Cost s={s} />
      </div>
    </div>
  );
}
