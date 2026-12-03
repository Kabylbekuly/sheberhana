import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Compare, PersonMetrics, RoomMetrics, RoomTopic, TopicStatus } from "@sheberhana/shared";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ShareBar, type ShareTone } from "@/components/charts";
import { cn } from "@/lib/utils";
import { money } from "../../../format.ts";
import { KIND_LABEL, ROLE_LABEL, STATUS_LABEL, roomTopicUrl } from "../labels.ts";
import { acceptedLinks } from "../discussion/labels.ts";
import { compare, numOfCode, share, span, type Better } from "./labels.ts";

/** Раздел отчёта: заголовок и содержимое в карточке. */
export function Section({ id, title, aside, children }: { id: string; title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <Card className="min-w-0 gap-0 py-3">
      <CardContent className="flex min-w-0 flex-col gap-3 px-4">
        <section aria-labelledby={`rr-${id}`} data-section={id} className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 id={`rr-${id}`} className="m-0 text-sm font-semibold">
              {title}
            </h2>
            {aside ? <div className="ml-auto text-xs text-muted-foreground">{aside}</div> : null}
          </div>
          {children}
        </section>
      </CardContent>
    </Card>
  );
}

const TONE_TEXT = { good: "text-success", bad: "text-destructive", flat: "text-muted-foreground" } as const;

/** Число сверху: подпись, значение и разница с прошлым периодом. */
function Stat({ slot, label, c, fmt, better, extra }: { slot: string; label: string; c: Compare; fmt: (n: number) => string; better: Better; extra?: string }) {
  const d = compare(c, fmt, better);
  return (
    <div data-stat={slot} className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border px-3 py-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <b data-slot="value" className="text-xl font-semibold tabular-nums">
        {c.now === null ? "—" : fmt(c.now)}
        {extra ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{extra}</span> : null}
      </b>
      <span data-slot="delta" className={cn("text-xs tabular-nums", d ? TONE_TEXT[d.tone] : "text-muted-foreground")}>
        {d ? (
          <>
            <span aria-hidden="true">{d.arrow}</span> {d.text}
            <span className="text-muted-foreground"> к прошлому</span>
          </>
        ) : (
          "не с чем сравнить"
        )}
      </span>
    </div>
  );
}

const count = (n: number) => String(Math.round(n));

/** Числа периода со сравнением с прошлым. Расход — только когда он есть в ответе (владельцу). */
export function Headline({ m }: { m: RoomMetrics }) {
  const h = m.headline;
  return (
    <div data-part="headline" className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
      <Stat slot="opened" label="Обращений открыто" c={h.cases_opened} fmt={count} better="none" />
      <Stat slot="closed" label="Закрыто" c={h.cases_closed} fmt={count} better="up" />
      <Stat slot="median" label="Медиана «сигнал → закрыто»" c={h.close_median_s} fmt={span} better="down" />
      <Stat slot="returns" label="Возвраты" c={h.returns} fmt={count} better="down" extra={m.cases.returns_share === null ? undefined : share(m.cases.returns_share)} />
      <Stat slot="escalations" label="Эскалации" c={h.escalations} fmt={count} better="down" />
      <Stat slot="accepted" label="Принятые выводы" c={h.discussions_accepted} fmt={count} better="up" />
      {h.cost ? <Stat slot="cost" label="Расход" c={h.cost} fmt={money} better="down" /> : null}
    </div>
  );
}

const CASE_STEPS: { status: TopicStatus; tone: ShareTone }[] = [
  { status: "signal", tone: "warning" },
  { status: "triage", tone: "info" },
  { status: "waiting", tone: "muted" },
  { status: "fixing", tone: "primary" },
  { status: "retest", tone: "review" },
  { status: "escalated", tone: "danger" },
];

/** Где застревает: среднее время обращения в статусе и темы, которые сейчас дольше всего ждут. */
export function Stuck({ m, pid }: { m: RoomMetrics; pid: number }) {
  const parts = CASE_STEPS.map(({ status, tone }) => {
    const row = m.stuck.by_status.find((s) => s.kind === "case" && s.status === status);
    return { key: status, label: STATUS_LABEL[status], tone, value: row && row.topics > 0 ? row.total_s / row.topics : 0 };
  }).filter((p) => p.value > 0);
  return (
    <Section id="stuck" title="Где застревает">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-muted-foreground">Обращение в среднем по статусам</span>
        {parts.length ? <ShareBar parts={parts} formatValue={span} /> : <p className="m-0 text-sm text-muted-foreground">За период обращения не двигались</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-muted-foreground">Дольше всего ждут</span>
        {m.stuck.waiting.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">Никто не ждёт</p>
        ) : (
          <ul data-part="waiting" className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
            {m.stuck.waiting.map((w) => (
              <li key={w.topic_id} className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-1.5 text-sm">
                <Link to={roomTopicUrl(pid, w.num)} className="min-w-0 max-w-full truncate underline-offset-4 hover:underline">
                  <span className="font-mono text-xs text-muted-foreground">{w.code}</span> {w.title}
                </Link>
                <span className="text-xs text-muted-foreground">{STATUS_LABEL[w.status]}</span>
                <span className="text-xs text-muted-foreground">ждут: {w.waiting_for.name}</span>
                <span className="ml-auto font-medium tabular-nums">{span(w.waiting_s)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

/** Цена тем (только владельцу): чат против задач и самые дорогие темы. */
export function Costs({ m, pid }: { m: RoomMetrics; pid: number }) {
  const c = m.cost;
  if (!c) return null;
  return (
    <Section id="cost" title="Цена тем" aside={`всего ${money(c.total)}`}>
      <ShareBar
        parts={[
          { key: "chat", label: "ходы агентов в чате", value: c.chat, tone: "primary" },
          { key: "tasks", label: "задачи тем", value: c.tasks, tone: "info" },
        ]}
        formatValue={money}
      />
      {c.top.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">Расхода по темам нет</p>
      ) : (
        <Table data-part="cost-top">
          <TableHeader>
            <TableRow>
              <TableHead>Тема</TableHead>
              <TableHead className="hidden sm:table-cell">Вид</TableHead>
              <TableHead className="text-right">Итог</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {c.top.map((t) => {
              const num = numOfCode(t.code);
              return (
                <TableRow key={t.topic_id}>
                  <TableCell className="max-w-0 truncate whitespace-nowrap">
                    <span className="font-mono text-xs text-muted-foreground">{t.code}</span>{" "}
                    {num !== null ? <Link to={roomTopicUrl(pid, num)}>{t.title}</Link> : t.title}
                  </TableCell>
                  <TableCell className="hidden text-muted-foreground sm:table-cell">{KIND_LABEL[t.kind]}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(t.cost)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </Section>
  );
}

/** Обсуждения: принято и отложено, время до вывода, последние выводы со ссылкой на решение. */
export function Discussions({ m, pid, topics }: { m: RoomMetrics; pid: number; topics: RoomTopic[] | undefined }) {
  const d = m.discussions;
  const recent = (topics ?? [])
    .filter((t) => (t.kind === "discussion" || t.kind === "decision") && t.status === "accepted")
    .sort((a, b) => (a.updated < b.updated ? 1 : -1))
    .slice(0, 5);
  return (
    <Section id="discussions" title="Обсуждения">
      <dl className="m-0 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        {[
          ["opened", "открыто", String(d.opened)],
          ["accepted", "принято", String(d.accepted)],
          ["dropped", "отложено", String(d.dropped)],
          ["to-conclusion", "время до вывода", span(d.to_conclusion.median_s)],
        ].map(([slot, label, value]) => (
          <div key={slot} className="flex flex-col">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd data-slot={`disc-${slot}`} className="m-0 font-semibold tabular-nums">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {recent.length ? (
        <ul data-part="conclusions" className="m-0 flex list-none flex-col gap-1.5 p-0">
          {recent.map((t) => (
            <li key={t.id} className="flex min-w-0 flex-col gap-0.5 text-sm">
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <Link to={roomTopicUrl(pid, t.num)} className="min-w-0 truncate">
                  {t.title}
                </Link>
                {acceptedLinks(pid, t).map((l) => (
                  <Link key={l.key} to={l.to} className="text-xs">
                    {l.label}
                  </Link>
                ))}
              </span>
              {t.conclusion ? <span className="line-clamp-2 text-xs text-muted-foreground">{t.conclusion}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-sm text-muted-foreground">Принятых выводов пока нет</p>
      )}
    </Section>
  );
}

function PeopleTable({ title, rows, withCost }: { title: string; rows: PersonMetrics[]; withCost: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{title}</span>
      <Table data-part={`people-${title === "Люди" ? "humans" : "agents"}`}>
        <TableHeader>
          <TableRow>
            <TableHead>Участник</TableHead>
            <TableHead className="text-right">Разборы</TableHead>
            <TableHead className="text-right">Перепроверки ✓/✗</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Реакция</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Задачи</TableHead>
            {withCost ? <TableHead className="text-right">Расход</TableHead> : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((p) => (
            <TableRow key={p.key}>
              <TableCell className="max-w-0 truncate whitespace-nowrap">
                {p.name}
                {p.roles.length ? <span className="ml-1.5 text-xs text-muted-foreground">{p.roles.map((r) => ROLE_LABEL[r]).join(", ")}</span> : null}
              </TableCell>
              <TableCell className="text-right tabular-nums">{p.triages}</TableCell>
              <TableCell className="text-right tabular-nums">
                {p.retests_ok}/{p.retests_fail}
              </TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">{span(p.reaction.median_s)}</TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">{p.human_tasks_closed}</TableCell>
              {withCost ? <TableCell className="text-right tabular-nums">{p.cost === null ? "—" : money(p.cost)}</TableCell> : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** Люди и агенты раздельно: разборы, перепроверки, реакция на зов, закрытые задачи. */
export function People({ m }: { m: RoomMetrics }) {
  const humans = m.people.filter((p) => p.kind === "human");
  const agents = m.people.filter((p) => p.kind === "agent");
  const withCost = m.cost !== null;
  return (
    <Section id="people" title="Люди и агенты">
      {m.people.length === 0 ? <p className="m-0 text-sm text-muted-foreground">За период никто не участвовал</p> : null}
      {humans.length ? <PeopleTable title="Люди" rows={humans} withCost={false} /> : null}
      {agents.length ? <PeopleTable title="Агенты" rows={agents} withCost={withCost} /> : null}
    </Section>
  );
}
