import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ArchiveIcon, CheckIcon, Loader2Icon, RotateCcwIcon, XIcon } from "lucide-react";
import { LEVEL_LABELS, ROLE_RIGHTS } from "@sheberhana/shared";
import type { Agent, EnginePingResult, Role, UsageSummary } from "@sheberhana/shared";
import { ApiError, archiveAgent, getAgent, getUsage, listModels, listRoles, pingEngine, qk, restoreAgent, updateAgent } from "../../api.ts";
import { Select } from "@/components/ui/select";
import { t } from "@/i18n";
import { sortRoles } from "../agent-builder/BatchForm.tsx";
import { duration, money, tokens } from "../../format.ts";
import { ConfirmDialog, EmptyState, ErrorState, InlineError, LoadingState, Page, PageHeader, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentRatingBlock } from "./AgentRatingBlock.tsx";
import { LevelBadge } from "../agent-builder/LevelBadge.tsx";

const yesNo = (v: boolean) => (v ? t("да", "yesno") : t("нет", "yesno"));
const INSTRUCTION_LINES = 6;

function archivedDate(at: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(at);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : at;
}

type Ping = UseMutationResult<EnginePingResult, Error, void>;

function UsageTable({ title, data }: { title: string; data: UsageSummary }) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="m-0 text-xs font-medium text-muted-foreground">{title}</h4>
      <div className="overflow-x-auto rounded-md border border-border">
        <Table aria-label={title}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Ключ")}</TableHead>
              <TableHead className="text-right">{t("Запусков")}</TableHead>
              <TableHead className="text-right">{t("Токены")}</TableHead>
              <TableHead className="text-right">{t("Цена")}</TableHead>
              <TableHead className="text-right">{t("Время")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.map((r) => (
              <TableRow key={r.key}>
                <TableCell>{r.key}</TableCell>
                <TableCell className="text-right tabular-nums">{r.runs}</TableCell>
                <TableCell className="text-right tabular-nums">{tokens(r.tokens)}</TableCell>
                <TableCell className="text-right tabular-nums">{money(r.cost_usd)}</TableCell>
                <TableCell className="text-right tabular-nums">{duration(r.seconds)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string | number }) {
  return (
    <Card className="gap-1 py-3">
      <CardContent className="flex flex-col gap-0.5 px-3">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-base font-semibold tabular-nums">{value}</span>
      </CardContent>
    </Card>
  );
}

function AgentUsage({ agent }: { agent: Agent }) {
  const byDay = useQuery({ queryKey: qk.usage("day", undefined, agent.id), queryFn: () => getUsage("day", undefined, agent.id) });
  const byModel = useQuery({
    queryKey: qk.usage("model", undefined, agent.id),
    queryFn: () => getUsage("model", undefined, agent.id),
  });
  const data = byDay.data;
  const empty = data !== undefined && data.total.runs === 0 && data.rows.length === 0;
  const failure = byDay.error ?? byModel.error;
  return (
    <section className="flex flex-col gap-3">
      <h3 className="m-0 text-sm font-semibold">{t("Расход")}</h3>
      {byDay.isPending ? <LoadingState rows={2} /> : null}
      {failure ? (
        <ErrorState
          error={failure}
          title={t("Не удалось загрузить расход")}
          onRetry={() => {
            void byDay.refetch();
            void byModel.refetch();
          }}
        />
      ) : null}
      {empty ? <EmptyState title={t("расхода пока нет")} description={t("агент ещё не запускался")} /> : null}
      {data && !empty ? (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <Tile label={t("Запусков")} value={data.total.runs} />
            <Tile label={t("Неудачных")} value={data.failed} />
            <Tile label={t("Токенов")} value={tokens(data.total.tokens)} />
            <Tile label={t("Цена")} value={money(data.total.cost_usd)} />
            <Tile label={t("Время")} value={duration(data.total.seconds)} />
          </div>
          {agent.budget_usd !== undefined ? (
            <p className="m-0 text-xs">
              {t("Потолок по цене: {pct}% ({spent} из {cap})", {
                pct: Math.round((data.total.cost_usd / agent.budget_usd) * 100),
                spent: money(data.total.cost_usd),
                cap: money(agent.budget_usd),
              })}
            </p>
          ) : null}
          {agent.budget_tokens !== undefined ? (
            <p className="m-0 text-xs">
              {t("Потолок по токенам: {pct}% ({spent} из {cap})", {
                pct: Math.round((data.total.tokens / agent.budget_tokens) * 100),
                spent: tokens(data.total.tokens),
                cap: tokens(agent.budget_tokens),
              })}
            </p>
          ) : null}
          <p className="m-0 text-xs text-muted-foreground">
            {t("Цена при входе по подписке расчётная — по тарифам API, а не реальный счёт.")}
          </p>
          <UsageTable title={t("По дням")} data={data} />
          {byModel.data ? <UsageTable title={t("По моделям")} data={byModel.data} /> : null}
        </>
      ) : null}
    </section>
  );
}

function PingResult({ ping }: { ping: Ping }) {
  const r = ping.data;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">{t("Подключение")}</h3>
      {ping.isPending ? <p className="m-0 text-xs text-muted-foreground">{t("проверка может идти до 2 минут")}</p> : null}
      <InlineError error={ping.error} title={t("Не удалось проверить")} />
      {r ? (
        <p role="status" className="m-0 flex flex-wrap items-center gap-2 text-xs">
          <Badge variant={r.ok ? "secondary" : "destructive"}>{r.ok ? t("ок") : t("ошибка")}</Badge>
          <span>
            {r.ok
              ? t("отвечает ({time}{cost})", {
                  time: duration(r.seconds),
                  cost: r.usage ? t(", расход {cost}", { cost: money(r.usage.cost_usd) }) : "",
                })
              : t("не отвечает: {message}", { message: r.message })}
          </span>
          {r.ok && r.usage ? (
            <span className="text-muted-foreground">
              {t("токены: {n}", { n: tokens(r.usage.input + r.usage.output + r.usage.cache_read + r.usage.cache_write) })}
            </span>
          ) : null}
        </p>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">{t("Проверка ещё не запускалась.")}</p>
      )}
    </section>
  );
}

function Instruction({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.split("\n").length > INSTRUCTION_LINES;
  return (
    <div className="flex flex-col items-start gap-1">
      <pre
        className="m-0 max-w-full whitespace-pre-wrap break-words font-mono text-xs"
        style={
          long && !open
            ? { display: "-webkit-box", WebkitLineClamp: INSTRUCTION_LINES, WebkitBoxOrient: "vertical", overflow: "hidden" }
            : undefined
        }
      >
        {text}
      </pre>
      {long ? (
        <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? t("Свернуть") : t("Показать полностью")}
        </Button>
      ) : null}
    </div>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_1fr] gap-2 py-1.5 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </div>
  );
}

/** Роль команды агента: показана и меняется тут же, без перехода в правку. */
function RoleSwitch({ agent, roles, disabled }: { agent: Agent; roles: Role[]; disabled?: boolean }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (value: string) => updateAgent(agent.id, { role_id: value ? Number(value) : null }),
    onSuccess: async (a) => {
      await Promise.all([client.invalidateQueries({ queryKey: qk.agents() }), client.invalidateQueries({ queryKey: qk.agent(a.id) })]);
      notifyOk(t("Роль изменена"));
    },
  });
  const sorted = sortRoles(roles);
  const current = agent.role_id === undefined ? "" : String(agent.role_id);
  return (
    <div className="flex flex-col gap-1">
      <Select
        aria-label={t("Роль команды")}
        value={current}
        disabled={disabled || change.isPending}
        onValueChange={(v) => change.mutate(v)}
        options={[{ value: "", label: t("без роли") }, ...sorted.map((r) => ({ value: String(r.id), label: r.title }))]}
      />
      {agent.role_id === undefined ? <span className="text-muted-foreground">{t("Назначьте роль, чтобы агент попал в команду.")}</span> : null}
      <InlineError error={change.error} title={t("Не удалось изменить роль")} />
    </div>
  );
}

function Right({ ok, children }: { ok: boolean; children: string }) {
  const Icon = ok ? CheckIcon : XIcon;
  return (
    <li className="flex items-center gap-2 text-xs">
      <Icon aria-hidden="true" className={ok ? "size-3.5 text-emerald-600" : "size-3.5 text-muted-foreground"} />
      <span>{children}</span>
    </li>
  );
}

function Shell({ name, children, actions, meta }: { name?: string; children: ReactNode; actions?: ReactNode; meta?: ReactNode }) {
  return (
    <Page header={<PageHeader object={name} actions={actions} meta={meta} />}>
      {children}
    </Page>
  );
}

const toAgents = (
  <Button asChild variant="outline" size="sm">
    <Link to="/agents">{t("К агентам")}</Link>
  </Button>
);

export function AgentPage() {
  const params = useParams();
  const id = Number(params.id);
  const valid = Number.isInteger(id) && id > 0;
  const client = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const agentQ = useQuery({ queryKey: qk.agent(id), queryFn: () => getAgent(id), enabled: valid });
  const modelsQ = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const rolesQ = useQuery({ queryKey: qk.roles(), queryFn: listRoles });
  const ping = useMutation({
    mutationFn: () => {
      const a = agentQ.data;
      if (!a) throw new Error(t("агент не загружен"));
      return pingEngine(a.engine, a.model === undefined ? {} : { model: a.model });
    },
    onSuccess: (r) => {
      if (r.ok) notifyOk(t("Агент отвечает"), duration(r.seconds));
      else notifyError(r.message, t("Не отвечает"));
    },
    onError: (e) => notifyError(e, t("Не удалось проверить")),
  });
  const archive = useMutation({
    mutationFn: () => archiveAgent(id),
    onSuccess: async (a) => {
      setConfirmDelete(false);
      client.setQueryData(qk.agent(a.id), a);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.agents() }),
        client.invalidateQueries({ queryKey: qk.agentPresets() }),
      ]);
      notifyOk(t("Агент убран в архив"), a.name);
    },
  });
  const restore = useMutation({
    mutationFn: () => restoreAgent(id),
    onSuccess: async (a) => {
      client.setQueryData(qk.agent(a.id), a);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.agents() }),
        client.invalidateQueries({ queryKey: qk.agentPresets() }),
      ]);
      notifyOk(t("Агент возвращён"), a.name);
    },
  });

  if (!valid) {
    return (
      <Shell>
        <EmptyState title={t("агент не найден")} action={toAgents} />
      </Shell>
    );
  }
  if (agentQ.isPending) {
    return (
      <Shell>
        <LoadingState />
      </Shell>
    );
  }
  if (agentQ.error) {
    const e = agentQ.error;
    return (
      <Shell>
        {e instanceof ApiError && e.status === 404 ? (
          <EmptyState title={t("агент не найден")} action={toAgents} />
        ) : (
          <ErrorState error={e} title={t("Не удалось загрузить агента")} onRetry={() => void agentQ.refetch()} />
        )}
      </Shell>
    );
  }

  const agent = agentQ.data;
  const isArchived = agent.archived_at !== undefined;
  const rights = ROLE_RIGHTS[agent.role];
  const catalog = agent.model === undefined ? undefined : modelsQ.data?.find((m) => m.model_id === agent.model);
  const unsupported = catalog?.connection === "api_key";

  return (
    <Shell
      name={agent.name}
      meta={
        <>
          {isArchived ? <Badge variant="secondary">{t("в архиве")}</Badge> : null}
          <Badge variant="secondary">{t(rights.label)}</Badge>
          <LevelBadge level={agent.level} />
          <Badge variant="outline">{agent.engine}</Badge>
          {agent.model ? <Badge variant="outline">{agent.model}</Badge> : null}
        </>
      }
      actions={
        isArchived ? (
          toAgents
        ) : (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={() => ping.mutate()}
              disabled={ping.isPending}
              aria-busy={ping.isPending || undefined}
            >
              {ping.isPending ? <Loader2Icon aria-hidden="true" className="animate-spin" /> : null}
              {t("Проверить подключение")}
            </Button>
            <Button asChild size="sm">
              <Link to={`/agents/${agent.id}/edit`}>{t("Изменить")}</Link>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              onClick={() => {
                archive.reset();
                setConfirmDelete(true);
              }}
            >
              {t("Удалить")}
            </Button>
          </>
        )
      }
    >
      {isArchived ? (
        <div
          role="status"
          data-slot="archive-banner"
          className="flex flex-col gap-2 rounded-md border border-border bg-muted/50 px-4 py-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <span className="flex items-center gap-2 text-sm font-medium">
                <ArchiveIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                <span>
                  {t("В архиве с")}{" "}
                  <time dateTime={agent.archived_at} title={agent.archived_at}>
                    {archivedDate(agent.archived_at!)}
                  </time>
                </span>
              </span>
              <span className="text-xs text-muted-foreground">
                {t("Агент не берёт новые задачи. Запуски, рейтинг и расход сохранены.")}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={restore.isPending}
              aria-busy={restore.isPending || undefined}
              onClick={() => {
                restore.reset();
                restore.mutate();
              }}
            >
              <RotateCcwIcon aria-hidden="true" />
              {t("Вернуть")}
            </Button>
          </div>
          <InlineError error={restore.error} title={t("Не удалось вернуть")} />
        </div>
      ) : null}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-6">
          <AgentRatingBlock id={agent.id} />
          <AgentUsage agent={agent} />
        </div>
        <aside className="flex flex-col gap-5 lg:sticky lg:top-0">
          <section className="flex flex-col gap-1">
            <h3 className="m-0 text-sm font-semibold">{t("Настройки")}</h3>
            <dl className="m-0 divide-y divide-border">
              <Prop label={t("Имя")}>{agent.name}</Prop>
              <Prop label={t("Роль команды")}>
                {rolesQ.data ? <RoleSwitch agent={agent} roles={rolesQ.data} disabled={isArchived} /> : "…"}
              </Prop>
              <Prop label={t("Права")}>{t(rights.label)}</Prop>
              <Prop label={t("Движок")}>{agent.engine}</Prop>
              <Prop label={t("Уровень")}>{agent.level ? t(LEVEL_LABELS[agent.level]) : t("не задан")}</Prop>
              <Prop label={t("Модель")}>
                {agent.model ?? t("по умолчанию движка")}
                {unsupported ? <span className="text-amber-600">{t(" — запуск по ключу API пока не поддерживается")}</span> : null}
              </Prop>
              <Prop label={t("Инструкция")}>{agent.instruction ? <Instruction text={agent.instruction} /> : t("нет")}</Prop>
              <Prop label={t("Разрешённые команды")}>
                {agent.allowed_commands.length > 0 ? (
                  <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                    {agent.allowed_commands.map((c) => (
                      <li key={c}>
                        <code className="font-mono">{c}</code>
                      </li>
                    ))}
                  </ul>
                ) : (
                  t("нет")
                )}
                {!rights.commands ? <span className="block text-muted-foreground">{t("не используются для этой роли")}</span> : null}
              </Prop>
              <Prop label={t("Потолок, $")}>{agent.budget_usd === undefined ? t("без потолка") : money(agent.budget_usd)}</Prop>
              <Prop label={t("Потолок, токены")}>{agent.budget_tokens === undefined ? t("без потолка") : tokens(agent.budget_tokens)}</Prop>
            </dl>
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="m-0 text-sm font-semibold">{t("Права роли")}</h3>
            <p className="m-0 text-xs">{t(rights.text)}</p>
            {!rights.launch ? <p className="m-0 text-xs text-amber-600">{t("пока не запускается из приложения")}</p> : null}
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              <Right ok={rights.edit}>{t("правит код: {v}", { v: yesNo(rights.edit) })}</Right>
              <Right ok={rights.commands}>{t("команды проекта и свои: {v}", { v: yesNo(rights.commands) })}</Right>
              <Right ok={rights.decide}>{t("решение проверки: {v}", { v: yesNo(rights.decide) })}</Right>
              <Right ok={rights.create_tasks}>{t("заводит задачи: {v}", { v: yesNo(rights.create_tasks) })}</Right>
            </ul>
          </section>

          <PingResult ping={ping} />
        </aside>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title={t("Удалить агента {name}?", { name: agent.name })}
        text={t("Агент больше не будет брать задачи. Запуски, рейтинг и расход сохранятся; вернуть можно из «Архива».")}
        confirmLabel={t("Удалить")}
        danger
        busy={archive.isPending}
        error={archive.error}
        onConfirm={() => archive.mutate()}
        onClose={() => {
          archive.reset();
          setConfirmDelete(false);
        }}
      />
    </Shell>
  );
}
