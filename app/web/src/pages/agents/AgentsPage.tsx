import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LEVEL_LABELS, ROLE_RIGHTS, type Agent, type AgentLevel, type AgentRole, type MergeResult, type Runner } from "@sheberhana/shared";
import {
  getProject,
  getRunnerLog,
  listAgents,
  listEngines,
  listRunners,
  listRuns,
  listTasks,
  merge,
  qk,
  reap,
  startAgent,
  startRunners,
  stopRunners,
  type StartAgentInput,
  type StartRunnersInput,
} from "../../api.ts";
import {
  CheckboxField,
  ConfirmDialog,
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  PersonBadge,
  TaskId,
  TextField,
  notifyError,
  notifyInfo,
  notifyOk,
} from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const taskHref = (pid: number, id: string) => `/p/${pid}/tasks/${encodeURIComponent(id)}`;

const HEAVY_WARNING = "Полный прогон тестов тяжёлый — больше двух исполнителей могут перегрузить компьютер";
const MAX_COUNT = 4;
const FILTER_FROM = 6; // фильтр по роли и уровню — когда агентов больше шести

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

const engineLabel = (name: string) => (name ? name[0]!.toUpperCase() + name.slice(1) : name);

/** «2026-11-26 04:06:00» (локальное время сервиса) → «12 мин» / «1 ч 5 мин». */
function elapsed(since: string | undefined, now: number): string {
  if (!since) return "";
  const t = new Date(since.replace(" ", "T")).getTime();
  if (Number.isNaN(t)) return "";
  const min = Math.max(0, Math.floor((now - t) / 60000));
  if (min < 1) return "меньше минуты";
  if (min < 60) return `${min} мин`;
  return `${Math.floor(min / 60)} ч ${min % 60} мин`;
}

function useNow(everyMs = 30000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

const usd = (v: number) => `$${v < 10 ? v.toFixed(2) : v.toFixed(1)}`;

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="gap-1 px-4">
        <h3 className="m-0 text-sm font-semibold">{title}</h3>
        {hint ? <CardDescription>{hint}</CardDescription> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-4">{children}</CardContent>
    </Card>
  );
}

// --- «Сейчас работают»

function RunnerCard({
  pid,
  runner,
  now,
  onStop,
  onLog,
}: {
  pid: number;
  runner: Runner;
  now: number;
  onStop: (name: string) => void;
  onLog: (name: string) => void;
}) {
  // модель и расход берём из запуска, который идёт у этого исполнителя
  const runs = useQuery({ queryKey: qk.runs(pid), queryFn: () => listRuns(pid), enabled: runner.alive });
  const current = (runs.data ?? [])
    .filter((x) => x.run.agent === runner.name && !x.run.finished && (runner.task_id === null || x.run.task_id === runner.task_id))
    .sort((a, b) => b.run.id - a.run.id)[0];
  const model = current?.run.model;
  const cost = current?.usage?.cost_usd;
  const time = runner.alive ? elapsed(runner.since, now) : "";

  return (
    <li>
      <Card className="gap-2 py-3" data-slot="runner-card">
        <CardContent className="flex flex-col gap-2 px-3">
          <div className="flex flex-wrap items-center gap-2">
            <PersonBadge name={runner.name} live={runner.alive} />
            {runner.role ? <span className="text-xs text-muted-foreground">{ROLE_RIGHTS[runner.role].label}</span> : null}
            {runner.agent_id !== undefined ? (
              <Link to={`/agents/${runner.agent_id}`} className="text-xs underline-offset-4 hover:underline">
                агент
              </Link>
            ) : null}
            {!runner.alive ? <Badge variant="secondary">остановлен</Badge> : null}
          </div>
          <div className="min-w-0">
            {runner.task_id ? (
              <Link to={taskHref(pid, runner.task_id)} className="underline-offset-4 hover:underline">
                <TaskId id={runner.task_id} />
              </Link>
            ) : (
              <span className="text-muted-foreground">{runner.alive ? "ждёт задачу" : "без задачи"}</span>
            )}
          </div>
          <dl className="m-0 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted-foreground">
            {model ? (
              <div className="flex gap-1">
                <dt>Модель:</dt>
                <dd className="m-0">{model}</dd>
              </div>
            ) : null}
            {time ? (
              <div className="flex gap-1">
                <dt>Работает:</dt>
                <dd className="m-0">{time}</dd>
              </div>
            ) : null}
            {cost !== undefined ? (
              <div className="flex gap-1">
                <dt>Расход запуска:</dt>
                <dd className="m-0">{usd(cost)}</dd>
              </div>
            ) : null}
            {runner.reason ? (
              <div className="flex gap-1">
                <dt>Причина:</dt>
                <dd className="m-0">{runner.reason}</dd>
              </div>
            ) : null}
          </dl>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => onLog(runner.name)} aria-label={`Лог ${runner.name}`}>
              Лог
            </Button>
            {runner.alive ? (
              <Button size="sm" variant="destructive" onClick={() => onStop(runner.name)} aria-label={`Остановить ${runner.name}`}>
                Остановить
              </Button>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </li>
  );
}

function NowWorking({
  pid,
  runners,
  newCount,
  onStop,
  onLog,
}: {
  pid: number;
  runners: Runner[];
  newCount: number | null;
  onStop: (name: string) => void;
  onLog: (name: string) => void;
}) {
  const now = useNow();
  const alive = runners.filter((r) => r.alive);
  const stopped = runners.filter((r) => !r.alive);
  return (
    <section className="flex flex-col gap-2" aria-labelledby="agents-now">
      <h3 id="agents-now" className="m-0 text-sm font-semibold">
        Сейчас работают
      </h3>
      {alive.length === 0 ? (
        <p className="m-0 text-muted-foreground">
          Никто не работает
          {newCount !== null ? ` — на доске ${newCount} ${plural(newCount, "новая задача", "новые задачи", "новых задач")}` : ""}
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0 md:grid-cols-2 xl:grid-cols-3">
          {alive.map((r) => (
            <RunnerCard key={r.name} pid={pid} runner={r} now={now} onStop={onStop} onLog={onLog} />
          ))}
        </ul>
      )}
      {stopped.length > 0 ? (
        <>
          <h4 className="m-0 mt-1 text-xs font-medium text-muted-foreground">Остановлены</h4>
          <ul className="m-0 grid list-none gap-2 p-0 md:grid-cols-2 xl:grid-cols-3">
            {stopped.map((r) => (
              <RunnerCard key={r.name} pid={pid} runner={r} now={now} onStop={onStop} onLog={onLog} />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

// --- Лог в боковой панели

function RunnerLog({ pid, runner }: { pid: number; runner: Runner }) {
  const log = useQuery({
    queryKey: ["runner-log", pid, runner.name],
    queryFn: () => getRunnerLog(pid, runner.name),
    refetchInterval: runner.alive ? 3000 : false,
  });
  const box = useRef<HTMLPreElement>(null);
  const text = log.data?.lines.join("\n") ?? "";
  useEffect(() => {
    // к последней строке
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  if (log.isPending) return <LoadingState rows={1} />;
  if (log.error) return <InlineError error={log.error} />;
  return (
    <pre
      ref={box}
      tabIndex={0}
      aria-label="Лог исполнителя"
      className="m-0 min-h-0 flex-1 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap"
    >
      {text || "лог пуст"}
    </pre>
  );
}

function LogSheet({ pid, runner, onClose }: { pid: number; runner: Runner | null; onClose: () => void }) {
  return (
    <Sheet open={runner !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-3 sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>Лог {runner?.name}</SheetTitle>
          <SheetDescription>Последние строки вывода исполнителя{runner?.alive ? "; обновляется само" : ""}.</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">{runner ? <RunnerLog pid={pid} runner={runner} /> : null}</div>
      </SheetContent>
    </Sheet>
  );
}

// --- Запуск в три шага

type Pick = { kind: "default" } | { kind: "agent"; id: number };

function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2" aria-label={`Шаг ${n}: ${title}`}>
      <h4 className="m-0 flex items-baseline gap-2 text-sm font-semibold">
        <span className="text-muted-foreground">{n}.</span>
        {title}
      </h4>
      {hint ? <p className="m-0 text-xs text-muted-foreground">{hint}</p> : null}
      {children}
    </section>
  );
}

function LaunchBlock({ pid, newTasks }: { pid: number; newTasks: { area: string }[] | null }) {
  const client = useQueryClient();
  const project = useQuery({ queryKey: qk.project(pid), queryFn: () => getProject(pid) });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });

  const [pick, setPick] = useState<Pick>({ kind: "default" });
  const [count, setCount] = useState("1");
  const [engine, setEngine] = useState("claude");
  const [area, setArea] = useState("");
  const [maxUsd, setMaxUsd] = useState("");
  const [maxTok, setMaxTok] = useState("");
  const [autoMerge, setAutoMerge] = useState<boolean | null>(null); // null — как в проекте
  const [more, setMore] = useState(false);
  const [roleFilter, setRoleFilter] = useState<AgentRole | "">("");
  const [levelFilter, setLevelFilter] = useState<AgentLevel | "">("");
  const [localError, setLocalError] = useState<string | null>(null);

  const afterStart = () => {
    void client.invalidateQueries({ queryKey: qk.runners(pid) });
    void client.invalidateQueries({ queryKey: qk.tasks(pid) });
    void client.invalidateQueries({ queryKey: qk.runs(pid) });
  };

  const startDefault = useMutation({
    mutationFn: (body: StartRunnersInput) => startRunners(pid, body),
    onSuccess: (r) => {
      afterStart();
      if (r.started.length) notifyOk(`Запущены: ${r.started.join(", ")}`);
      else notifyInfo("Никто не запущен");
      if (r.warning) notifyInfo(r.warning);
    },
  });
  const startOne = useMutation({
    mutationFn: (body: StartAgentInput) => startAgent(pid, body),
    onSuccess: (r, body) => {
      afterStart();
      const name = agents.data?.find((a) => a.id === body.agent_id)?.name ?? r.started.join(", ");
      notifyOk(`Запущен: ${name}`);
      if (r.warning) notifyInfo(r.warning);
    },
  });
  const pending = startDefault.isPending || startOne.isPending;

  const projectAuto = project.data?.auto_merge ?? false;
  const autoValue = autoMerge ?? projectAuto;
  const reviewOn = project.data?.review ?? false;

  const areas = [...new Set((newTasks ?? []).map((t) => t.area))].sort();
  const total = newTasks?.length ?? null;
  const fit = newTasks === null ? null : area ? newTasks.filter((t) => t.area === area).length : newTasks.length;

  const countNum = Number(count);
  const countOk = Number.isInteger(countNum) && countNum >= 1 && countNum <= MAX_COUNT;
  const heavy = pick.kind === "default" && Number.isInteger(countNum) && countNum > 2;

  function blocked(role: AgentRole): string | null {
    if (!ROLE_RIGHTS[role].launch) return `${ROLE_RIGHTS[role].label} не запускается`;
    if (role === "reviewer" && !reviewOn) return "проверка в проекте выключена";
    return null;
  }

  const allAgents = agents.data ?? [];
  const launchable = allAgents.filter((a) => blocked(a.role) === null);
  const unavailable = allAgents.filter((a) => blocked(a.role) !== null);
  const filterOn = launchable.length > FILTER_FROM;
  const filtering = filterOn && (roleFilter !== "" || levelFilter !== "");
  const shown = launchable.filter(
    (a) => (!filterOn || roleFilter === "" || a.role === roleFilter) && (!filterOn || levelFilter === "" || a.level === levelFilter),
  );

  const pickedAgent: Agent | undefined = pick.kind === "agent" ? agents.data?.find((a) => a.id === pick.id) : undefined;

  // почему кнопка неактивна
  let disabledWhy: string | null = null;
  if (fit === 0) disabledWhy = "нет подходящих задач";
  else if (pick.kind === "agent" && !pickedAgent) disabledWhy = "выберите, кто работает";

  const tail: string[] = [];
  if (pick.kind === "default" && maxUsd.trim()) tail.push(`потолок $${maxUsd.trim().replace(",", ".")}`);
  if (pick.kind === "default" && maxTok.trim()) tail.push(`потолок ${maxTok.trim()} токенов`);
  if (autoValue) tail.push("вливать сразу");
  const whoText =
    pick.kind === "default"
      ? `${countOk ? `${countNum} ${plural(countNum, "исполнителя", "исполнителей", "исполнителей")}` : "исполнителей"} ${engineLabel(engine)}`
      : pickedAgent
        ? `агента ${pickedAgent.name}`
        : "агента";
  const what = fit === null ? "новые задачи" : `${fit} ${plural(fit, "новую задачу", "новые задачи", "новых задач")}`;
  const summary =
    fit === 0
      ? "Запускать нечего — новых задач нет"
      : `Запустить ${whoText} на ${what}${area ? ` области ${area}` : ""}${tail.length ? `, ${tail.join(", ")}` : ""}`;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (disabledWhy) return;
    startDefault.reset();
    startOne.reset();
    if (pick.kind === "agent") {
      const body: StartAgentInput = { agent_id: pick.id };
      if (area.trim()) body.area = area.trim();
      if (autoMerge !== null && autoMerge !== projectAuto) body.auto_merge = autoMerge;
      setLocalError(null);
      startOne.mutate(body);
      return;
    }
    const body: StartRunnersInput = { count: countNum };
    if (!countOk) {
      setLocalError(`Сколько исполнителей: целое число от 1 до ${MAX_COUNT}`);
      return;
    }
    if (area.trim()) body.area = area.trim();
    if (engine !== "claude") body.engine = engine;
    if (maxUsd.trim()) {
      const v = Number(maxUsd.replace(",", "."));
      if (!(v > 0)) {
        setMore(true);
        setLocalError("Потолок в долларах должен быть больше нуля");
        return;
      }
      body.budget_usd = v;
    }
    if (maxTok.trim()) {
      const v = Number(maxTok);
      if (!Number.isInteger(v) || v <= 0) {
        setMore(true);
        setLocalError("Потолок в токенах — целое число больше нуля");
        return;
      }
      body.budget_tokens = v;
    }
    if (autoMerge !== null && autoMerge !== projectAuto) body.auto_merge = autoMerge;
    setLocalError(null);
    startDefault.mutate(body);
  }

  const pickValue = pick.kind === "default" ? "default" : String(pick.id);

  return (
    <form className="m-0" onSubmit={submit} noValidate>
      <Section title="Запустить" hint="Выберите, кто работает и на каких задачах, — остальное по умолчанию.">
        <Step n={1} title="Кто работает">
          {agents.isPending ? <LoadingState rows={2} /> : null}
          {agents.error ? <InlineError error={agents.error} /> : null}
          {filterOn ? (
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Фильтр исполнителей">
              <NativeSelect aria-label="Роль" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value as AgentRole | "")}>
                <NativeSelectOption value="">Любая роль</NativeSelectOption>
                {[...new Set(launchable.map((a) => a.role))].map((r) => (
                  <NativeSelectOption key={r} value={r}>
                    {ROLE_RIGHTS[r].label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <NativeSelect aria-label="Уровень" value={levelFilter} onChange={(e) => setLevelFilter(e.target.value as AgentLevel | "")}>
                <NativeSelectOption value="">Любой уровень</NativeSelectOption>
                {(Object.keys(LEVEL_LABELS) as AgentLevel[]).map((l) => (
                  <NativeSelectOption key={l} value={l}>
                    {LEVEL_LABELS[l]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          <RadioGroup
            aria-label="Кто работает"
            className="flex flex-col gap-1"
            value={pickValue}
            onValueChange={(v) => setPick(v === "default" ? { kind: "default" } : { kind: "agent", id: Number(v) })}
          >
            <div className={`flex flex-col gap-2 rounded-md border px-3 py-1.5 ${pick.kind === "default" ? "border-primary" : "border-border"}`}>
              <div className="flex items-center gap-2">
                <RadioGroupItem id="agents-pick-default" value="default" aria-label="Исполнители по умолчанию" />
                <label htmlFor="agents-pick-default" className="flex min-w-0 cursor-pointer flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">Исполнители по умолчанию</span>
                  <span className="text-xs text-muted-foreground">безымянные dev-N с обычными настройками</span>
                </label>
              </div>
              {pick.kind === "default" ? (
              <div className="grid grid-cols-2 gap-2 pb-1">
                <TextField
                  label="Сколько"
                  type="number"
                  min={1}
                  max={MAX_COUNT}
                  value={count}
                  onChange={(e) => {
                    setCount(e.target.value);
                    setPick({ kind: "default" });
                  }}
                  hint={`от 1 до ${MAX_COUNT}`}
                />
                {/* SelectField не умеет отключать пункты, поэтому нативный select собран из частей */}
                <Field className="gap-1.5">
                  <FieldLabel htmlFor="agents-engine">Движок</FieldLabel>
                  <NativeSelect
                    id="agents-engine"
                    className="w-full"
                    value={engine}
                    onChange={(e) => {
                      setEngine(e.target.value);
                      setPick({ kind: "default" });
                    }}
                  >
                    {(engines.data ?? [{ name: "claude", installed: true, message: undefined }]).map((en) => (
                      <NativeSelectOption key={en.name} value={en.name} disabled={!en.installed}>
                        {en.installed ? en.name : `${en.name} — ${en.message ?? "не установлен"}`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {engines.error ? <InlineError error={engines.error} /> : null}
                </Field>
              </div>
              ) : null}
              {heavy ? (
                <p role="status" className="m-0 text-xs text-warning">
                  {HEAVY_WARNING}
                </p>
              ) : null}
            </div>
            {shown.map((a) => {
              const id = `agents-pick-${a.id}`;
              const ceiling = [a.budget_usd ? `$${a.budget_usd}` : null, a.budget_tokens ? `${a.budget_tokens} ток.` : null].filter(Boolean).join(" · ");
              return (
                <div
                  key={a.id}
                  className={`flex items-center gap-2 rounded-md border px-3 py-1.5 ${pick.kind === "agent" && pick.id === a.id ? "border-primary" : "border-border"}`}
                >
                  <RadioGroupItem id={id} value={String(a.id)} aria-label={a.name} />
                  <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-medium">{a.name}</span>
                    {a.level ? (
                      <Badge variant="secondary" data-slot="agent-level">
                        {LEVEL_LABELS[a.level]}
                      </Badge>
                    ) : null}
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {a.engine}
                      {a.model ? ` · ${a.model}` : ""}
                    </span>
                    <span className="ml-auto text-xs text-muted-foreground">{ceiling ? `потолок ${ceiling}` : "без потолка"}</span>
                  </label>
                </div>
              );
            })}
          </RadioGroup>
          {filtering && shown.length === 0 ? <p className="m-0 text-xs text-muted-foreground">Под фильтр никто не подходит</p> : null}
          {unavailable.length > 0 ? (
            <details className="text-xs" data-slot="unavailable">
              <summary className="cursor-pointer">
                Недоступны: {unavailable.length} — {[...new Set(unavailable.map((a) => blocked(a.role)))].join("; ")}
              </summary>
              <ul className="m-0 mt-1 list-none p-0">
                {unavailable.map((a) => (
                  <li key={a.id}>
                    {a.name} — {blocked(a.role)}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {agents.data && agents.data.length === 0 ? (
            <p className="m-0 text-xs text-muted-foreground">
              Своих агентов нет.{" "}
              <Link to="/agents" className="underline underline-offset-4">
                Добавить агентов
              </Link>
            </p>
          ) : (
            <p className="m-0 text-xs">
              <Link to="/agents/new" className="underline-offset-4 hover:underline">
                Создать агента
              </Link>
            </p>
          )}
        </Step>

        <Step n={2} title="Какие задачи" hint="Берутся задачи в статусе «Новые».">
          <div className="flex flex-wrap items-end gap-3">
            <Field className="w-56 gap-1.5">
              <FieldLabel htmlFor="agents-area">Область</FieldLabel>
              <NativeSelect id="agents-area" className="w-full" value={area} onChange={(e) => setArea(e.target.value)}>
                <NativeSelectOption value="">Все новые</NativeSelectOption>
                {areas.map((a) => (
                  <NativeSelectOption key={a} value={a}>
                    {a}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            {fit !== null ? <span className="pb-2 text-sm">подходит задач: {fit}</span> : null}
          </div>
          {fit === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">
              {total === 0 ? "Новых задач нет — переведите черновики в «Новые». " : `В области ${area} новых задач нет. `}
              <Link to={`/p/${pid}`} className="underline underline-offset-4">
                Открыть доску
              </Link>
            </p>
          ) : null}
        </Step>

        <Step n={3} title="Ограничения">
          <div>
            <Button type="button" variant="ghost" size="sm" aria-expanded={more} onClick={() => setMore(!more)}>
              Дополнительно
            </Button>
          </div>
          {more ? (
            <div className="flex flex-col gap-3">
              {pick.kind === "default" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <TextField
                    label="Потолок, $"
                    inputMode="decimal"
                    value={maxUsd}
                    onChange={(e) => setMaxUsd(e.target.value)}
                    hint="Пусто — без потолка: исполнитель работает, пока есть задачи."
                  />
                  <TextField
                    label="Потолок, токены"
                    inputMode="numeric"
                    value={maxTok}
                    onChange={(e) => setMaxTok(e.target.value)}
                    hint="Пусто — без потолка по токенам."
                  />
                </div>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">Потолок агента задан в его настройках.</p>
              )}
              <CheckboxField
                label="Вливать сразу после закрытия"
                checked={autoValue}
                onCheckedChange={setAutoMerge}
                hint={`Не отмечено — готовые задачи ждут слияния вручную. Сейчас в проекте: ${projectAuto ? "вливать сразу" : "вручную"}.`}
              />
            </div>
          ) : null}
        </Step>

        <p className="m-0 rounded-md bg-muted/50 p-2 text-sm" data-slot="launch-summary">
          {summary}
        </p>
        <InlineError error={localError ?? startDefault.error ?? startOne.error} />
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={disabledWhy !== null || pending} aria-busy={pending || undefined}>
            Запустить
          </Button>
          {disabledWhy ? <span className="text-sm text-muted-foreground">{disabledWhy}</span> : null}
        </div>
      </Section>
    </form>
  );
}

// --- Обслуживание

function ReapForm({ pid }: { pid: number }) {
  const client = useQueryClient();
  const [minutes, setMinutes] = useState("60");
  const [localError, setLocalError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<number | null>(null);
  const run = useMutation({
    mutationFn: (m: number) => reap(pid, m),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: qk.tasks(pid) });
      void client.invalidateQueries({ queryKey: qk.runners(pid) });
      if (r.returned.length) notifyOk(`Вернулись: ${r.returned.join(", ")}`);
      else notifyInfo("Вернуть нечего");
    },
    onError: (e) => notifyError(e),
    onSettled: () => setConfirm(null),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 0) {
      setLocalError("Минуты — целое число, не меньше нуля");
      return;
    }
    setLocalError(null);
    setConfirm(m);
  }

  return (
    <form className="m-0" onSubmit={submit} noValidate>
      <Section title="Вернуть зависшие задачи" hint="Задачи «В работе» без активности возвращаются в «Новые».">
        <TextField label="нет активности дольше, мин" type="number" min={0} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        <InlineError error={localError} />
        <div>
          <Button type="submit" variant="outline">
            Вернуть
          </Button>
        </div>
      </Section>
      <ConfirmDialog
        open={confirm !== null}
        title="Вернуть зависшие задачи?"
        text={`Задачи «В работе» без активности дольше ${confirm ?? 0} мин вернутся в «Новые».`}
        confirmLabel="Вернуть"
        busy={run.isPending}
        onConfirm={() => confirm !== null && run.mutate(confirm)}
        onClose={() => setConfirm(null)}
      />
    </form>
  );
}

const RESULT_LABEL = { merged: "влита", bounced: "вернулась", skipped: "пропущена" } as const;

function MergeSection({ pid }: { pid: number }) {
  const client = useQueryClient();
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid) });
  const [results, setResults] = useState<MergeResult[] | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const run = useMutation({
    mutationFn: (id?: string) => merge(pid, id),
    onSuccess: (r) => {
      setResults(r);
      void client.invalidateQueries({ queryKey: qk.tasks(pid) });
      notifyOk(`Влито: ${r.filter((x) => x.result === "merged").length}, вернулось: ${r.filter((x) => x.result === "bounced").length}`);
    },
    onError: (e) => notifyError(e),
    onSettled: () => setConfirmAll(false),
  });
  const pending = (tasks.data ?? []).filter((t) => t.status === "done" && !t.merged);
  const mergingId = run.isPending ? run.variables : undefined;

  return (
    <Section title="Слияние" hint="Готовые задачи вливаются в основную ветку по одной; при конфликте задача вернётся в «Новые».">
      {tasks.isPending ? <LoadingState rows={2} /> : null}
      {tasks.error ? <InlineError error={tasks.error} /> : null}
      {tasks.data && pending.length === 0 ? <p className="m-0 text-muted-foreground">вливать нечего</p> : null}
      {pending.length > 0 ? (
        <>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {pending.map((t) => (
              <li key={t.id} className="flex items-center gap-2">
                <Link to={taskHref(pid, t.id)} className="underline-offset-4 hover:underline">
                  <TaskId id={t.id} />
                </Link>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <Button size="sm" variant="outline" disabled={run.isPending} aria-busy={mergingId === t.id || undefined} onClick={() => run.mutate(t.id)}>
                  Влить
                </Button>
              </li>
            ))}
          </ul>
          <div>
            <Button size="sm" disabled={run.isPending} onClick={() => setConfirmAll(true)}>
              Влить все
            </Button>
          </div>
        </>
      ) : null}
      {results ? (
        results.length === 0 ? (
          <p className="m-0 text-muted-foreground">слияние ничего не вернуло</p>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border">
            <Table aria-label="Результаты слияния">
              <TableHeader>
                <TableRow>
                  <TableHead>Задача</TableHead>
                  <TableHead>Результат</TableHead>
                  <TableHead>Подробности</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {results.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>
                      <TaskId id={r.id} />
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={r.result === "bounced" ? "destructive" : r.result === "skipped" ? "secondary" : "outline"}
                        className={r.result === "merged" ? "border-success/60 text-success" : ""}
                      >
                        {RESULT_LABEL[r.result]}
                      </Badge>
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {r.result === "merged" && r.sha ? <code className="font-mono text-xs">{r.sha}</code> : null}
                      {r.result === "bounced" ? <span className="text-destructive">Задача вернулась в «Новые»: {r.message}</span> : r.message}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )
      ) : null}
      <ConfirmDialog
        open={confirmAll}
        title="Влить все?"
        text={`Готовые задачи (${pending.length}) будут влиты в основную ветку по одной; при конфликте задача вернётся в «Новые».`}
        confirmLabel="Влить все"
        busy={run.isPending}
        onConfirm={() => run.mutate(undefined)}
        onClose={() => setConfirmAll(false)}
      />
    </Section>
  );
}

function Maintenance({ pid }: { pid: number }) {
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid) });
  const unmerged = (tasks.data ?? []).filter((t) => t.status === "done" && !t.merged).length;
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? unmerged > 0;
  useEffect(() => {
    // раскрылся из-за невлитых — не схлопывать под руками, когда их станет ноль (результаты слияния ещё на экране)
    if (userOpen === null && unmerged > 0) setUserOpen(true);
  }, [userOpen, unmerged]);
  return (
    <section className="flex flex-col gap-3" aria-label="Обслуживание">
      <h3 className="m-0 text-sm font-semibold">
        <Button type="button" variant="ghost" size="sm" aria-expanded={open} aria-controls="agents-maintenance" onClick={() => setUserOpen(!open)}>
          Обслуживание
          {unmerged > 0 ? <Badge variant="secondary">{unmerged}</Badge> : null}
        </Button>
      </h3>
      {open ? (
        <div id="agents-maintenance" className="grid items-start gap-4 lg:grid-cols-2">
          <ReapForm pid={pid} />
          <MergeSection pid={pid} />
        </div>
      ) : null}
    </section>
  );
}

// --- страница

import { Checks } from "./Checks.tsx";

export function AgentsPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const valid = Number.isInteger(pid);
  const client = useQueryClient();
  const runners = useQuery({ queryKey: qk.runners(pid), queryFn: () => listRunners(pid), enabled: valid });
  const newTasks = useQuery({ queryKey: [...qk.tasks(pid), "new"], queryFn: () => listTasks(pid, ["new"]), enabled: valid });
  // null — окно закрыто; без name — остановить всех
  const [stopping, setStopping] = useState<{ name?: string } | null>(null);
  const [logName, setLogName] = useState<string | null>(null);
  const stop = useMutation({
    mutationFn: (name?: string) => stopRunners(pid, name),
    onSuccess: (_r, name) => {
      void client.invalidateQueries({ queryKey: qk.runners(pid) });
      notifyOk(name ? `Остановлен: ${name}` : "Все исполнители остановлены");
    },
    onError: (e) => notifyError(e),
    onSettled: () => setStopping(null),
  });

  if (!valid) return <Page header={<PageHeader />}>проект не найден</Page>;

  const anyAlive = runners.data?.some((r) => r.alive) ?? false;
  const header = (
    <PageHeader
      actions={
        anyAlive ? (
          <Button size="sm" variant="destructive" onClick={() => setStopping({})}>
            Остановить всех
          </Button>
        ) : null
      }
    />
  );

  return (
    <Page header={header}>
      <Checks />
      {runners.isPending ? <LoadingState rows={2} /> : null}
      {runners.error ? <ErrorState error={runners.error} title="Не удалось загрузить исполнителей" onRetry={() => void runners.refetch()} /> : null}
      {runners.data ? (
        <NowWorking
          pid={pid}
          runners={runners.data}
          newCount={newTasks.data ? newTasks.data.length : null}
          onStop={(name) => setStopping({ name })}
          onLog={setLogName}
        />
      ) : null}
      <LaunchBlock pid={pid} newTasks={newTasks.data ?? null} />
      <Maintenance pid={pid} />
      <LogSheet pid={pid} runner={runners.data?.find((r) => r.name === logName) ?? null} onClose={() => setLogName(null)} />
      <ConfirmDialog
        open={stopping !== null}
        title={stopping?.name ? `Остановить ${stopping.name}?` : "Остановить всех?"}
        text={stopping?.name ? "Исполнитель остановится, его задача вернётся в «Новые»." : "Все исполнители остановятся, их задачи вернутся в «Новые»."}
        confirmLabel={stopping?.name ? "Остановить" : "Остановить всех"}
        danger
        busy={stop.isPending}
        onConfirm={() => stop.mutate(stopping?.name)}
        onClose={() => setStopping(null)}
      />
    </Page>
  );
}
