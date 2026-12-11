import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { engineProvider, type EngineInfo, type Model, type ModelTier } from "@sheberhana/shared";
import { t } from "@/i18n";
import { createModel, listEngines, listModels, qk, updateModel } from "../../api.ts";
import { money } from "../../format.ts";
import { PencilIcon } from "lucide-react";
import {
  Disclosure,
  EmptyState,
  ErrorState,
  IconButton,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  TextField,
  notifyOk,
} from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DiscoverModelsDialog } from "./DiscoverModelsDialog.tsx";
import { EnginePing } from "./EnginePing.tsx";
import { MemoryReserve } from "../engines/MemoryReserve.tsx";
import { RunLimits } from "../engines/RunLimits.tsx";
import { Reliability } from "../engines/Reliability.tsx";

type Connection = Model["connection"];
type PriceKey = "price_input" | "price_output" | "price_cache_read" | "price_cache_write";

/** Движки, которые есть всегда: у каждого раздел, даже пустой. */
const KNOWN_ENGINES: readonly string[] = ["claude", "codex", "antigravity"];
const DEFAULT_ENGINE = "claude";
const ENGINE_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", qwen: "Qwen" };
const engineLabel = (engine: string) => (Object.hasOwn(ENGINE_LABEL, engine) ? ENGINE_LABEL[engine]! : engine);

const TIERS: ModelTier[] = ["strong", "mid", "cheap"];
const TIER_TEXT: Record<ModelTier, string> = { cheap: "дешёвая", mid: "средняя", strong: "сильная" };
const tierLabel = (tier: ModelTier) => (Object.hasOwn(TIER_TEXT, tier) ? t(TIER_TEXT[tier]) : tier);
const TIER_RANK: Record<ModelTier, number> = { strong: 0, mid: 1, cheap: 2 };
const NO_TIER_RANK = 3;
const tierOptions = () => [{ value: "", label: t("без уровня") }, ...TIERS.map((value) => ({ value, label: tierLabel(value) }))];

const PRICES: { key: PriceKey; label: string }[] = [
  { key: "price_input", label: "Цена входа, $ за 1 млн" },
  { key: "price_output", label: "Цена выхода, $ за 1 млн" },
  { key: "price_cache_read", label: "Цена чтения кэша, $ за 1 млн" },
  { key: "price_cache_write", label: "Цена записи кэша, $ за 1 млн" },
];

const CONNECTION_TEXT: Record<Connection, string> = {
  cli: "подписка через CLI",
  api_key: "ключ API (запуск пока не поддерживается)",
};

const connectionOptions = () =>
  (Object.keys(CONNECTION_TEXT) as Connection[]).map((value) => ({
    value,
    label: t(CONNECTION_TEXT[value]),
  }));

interface FormState {
  engine: string;
  provider: string;
  model_id: string;
  name: string;
  tier: "" | ModelTier;
  connection: Connection;
  prices: Record<PriceKey, string>;
}

type FormErrors = Partial<Record<"engine" | "provider" | "model_id" | "name" | PriceKey, string>>;

function emptyForm(engine: string): FormState {
  return {
    engine,
    provider: engineProvider(engine),
    model_id: "",
    name: "",
    tier: "",
    connection: "cli",
    prices: { price_input: "", price_output: "", price_cache_read: "", price_cache_write: "" },
  };
}

function fromModel(m: Model): FormState {
  return {
    engine: m.engine ?? "",
    provider: m.provider,
    model_id: m.model_id,
    name: m.name ?? m.model_id,
    tier: m.tier ?? "",
    connection: m.connection,
    prices: {
      price_input: String(m.price_input),
      price_output: String(m.price_output),
      price_cache_read: String(m.price_cache_read),
      price_cache_write: String(m.price_cache_write),
    },
  };
}

/** Цена: пусто = 0, запятая как точка; не число или меньше нуля — `null`. */
function parsePrice(text: string): number | null {
  const s = text.trim().replace(",", ".");
  if (s === "") return 0;
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function price(usd: number) {
  return usd === 0 ? (
    <span className="text-muted-foreground">
      <span aria-hidden="true">—</span>
      <span className="sr-only">{t("не задана")}</span>
    </span>
  ) : (
    money(usd)
  );
}

interface Saved {
  engine: string;
  provider: string;
  model_id: string;
  name: string;
  tier: ModelTier | null;
  connection: Connection;
  prices: Record<PriceKey, number>;
}

function ModelDialog({
  editing,
  engine,
  engines,
  onClose,
}: {
  editing: Model | null;
  engine: string;
  engines: string[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [form, setForm] = useState<FormState>(editing ? fromModel(editing) : emptyForm(engine));
  const [errors, setErrors] = useState<FormErrors>({});
  const engineOptions = engines.map((value) => ({ value, label: engineLabel(value) }));

  const save = useMutation({
    mutationFn: (v: Saved) =>
      editing
        ? updateModel(editing.id, { name: v.name, tier: v.tier, connection: v.connection, ...v.prices })
        : createModel({
            ...v.prices,
            engine: v.engine,
            provider: v.provider,
            model_id: v.model_id,
            name: v.name,
            tier: v.tier,
            connection: v.connection,
          }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: qk.models() });
      notifyOk(editing ? t("Сохранено") : t("Модель добавлена"));
      onClose();
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const next: FormErrors = {};
    const provider = form.provider.trim();
    const model_id = form.model_id.trim();
    const name = form.name.trim();
    if (!name) next.name = t("Укажите имя");
    if (!editing) {
      if (!form.engine) next.engine = t("Выберите движок");
      if (!provider) next.provider = t("Укажите провайдера");
      if (!model_id) next.model_id = t("Укажите идентификатор модели");
    }
    const prices = {} as Record<PriceKey, number>;
    for (const { key } of PRICES) {
      const n = parsePrice(form.prices[key]);
      if (n === null) next[key] = t("Цена — число не меньше 0");
      else prices[key] = n;
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    save.mutate({
      engine: form.engine,
      provider,
      model_id,
      name,
      tier: form.tier || null,
      connection: form.connection,
      prices,
    });
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {editing
              ? t("Изменить модель {provider} / {id}", { provider: editing.provider, id: editing.model_id })
              : t("Добавить модель")}
          </DialogTitle>
          <DialogDescription className="sr-only">{t("Параметры модели и цены за 1 млн токенов.")}</DialogDescription>
        </DialogHeader>
        <form id="model-form" className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          {editing ? null : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <SelectField
                  label={t("Движок")}
                  required
                  options={engineOptions}
                  value={form.engine}
                  error={errors.engine}
                  onValueChange={(v) => {
                    const next = v;
                    setForm((f) => ({
                      ...f,
                      engine: next,
                      provider: f.provider === "" || f.provider === engineProvider(f.engine) ? engineProvider(next) : f.provider,
                    }));
                  }}
                />
                <TextField
                  label={t("Провайдер")}
                  required
                  list="models-providers"
                  value={form.provider}
                  error={errors.provider}
                  onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value }))}
                />
                <datalist id="models-providers">
                  <option value="anthropic" />
                  <option value="google" />
                  <option value="openai" />
                </datalist>
                <TextField
                  label={t("Идентификатор")}
                  required
                  value={form.model_id}
                  error={errors.model_id}
                  onChange={(e) => setForm((f) => ({ ...f, model_id: e.target.value }))}
                />
                <TextField
                  label={t("Имя")}
                  required
                  value={form.name}
                  error={errors.name}
                  hint={t("Короткое имя в списке, например Opus.")}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <SelectField
                  label={t("Уровень")}
                  options={tierOptions()}
                  value={form.tier}
                  onValueChange={(v) => setForm((f) => ({ ...f, tier: v as "" | ModelTier }))}
                />
                <SelectField
                  label={t("Подключение")}
                  value={form.connection}
                  options={connectionOptions()}
                  hint={t("Сам ключ API на сайте не вводится.")}
                  onValueChange={(v) => setForm((f) => ({ ...f, connection: v as Connection }))}
                />
              </div>
            </>
          )}
          {editing ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <TextField
                  label={t("Имя")}
                  required
                  value={form.name}
                  error={errors.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                />
                <SelectField
                  label={t("Уровень")}
                  options={tierOptions()}
                  value={form.tier}
                  onValueChange={(v) => setForm((f) => ({ ...f, tier: v as "" | ModelTier }))}
                />
              </div>
              <SelectField
                label={t("Подключение")}
                value={form.connection}
                options={connectionOptions()}
                hint={t("Сам ключ API на сайте не вводится.")}
                onValueChange={(v) => setForm((f) => ({ ...f, connection: v as Connection }))}
              />
            </>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            {PRICES.map(({ key, label }) => (
              <TextField
                key={key}
                label={t(label)}
                inputMode="decimal"
                value={form.prices[key]}
                error={errors[key]}
                hint={editing ? undefined : t("Пусто — 0 (не задана).")}
                onChange={(e) => setForm((f) => ({ ...f, prices: { ...f.prices, [key]: e.target.value } }))}
              />
            ))}
          </div>
          <InlineError error={save.error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
              {save.isPending ? <Spinner aria-hidden="true" /> : null}
              {editing ? t("Сохранить") : t("Добавить")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PriceCell({ usd }: { usd: number }) {
  return <TableCell className="text-right tabular-nums">{price(usd)}</TableCell>;
}

function ConnectionBadge({ connection }: { connection: Connection }) {
  if (connection === "cli") return <Badge variant="secondary">{t(CONNECTION_TEXT.cli)}</Badge>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className="border-warning text-warning">
          {t(CONNECTION_TEXT.api_key)}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{t("запуск пока не поддерживается")}</TooltipContent>
    </Tooltip>
  );
}

function TierBadge({ tier }: { tier: ModelTier | null | undefined }) {
  if (!tier) return <span className="text-xs text-muted-foreground">{t("без уровня")}</span>;
  return (
    <Badge variant={tier === "strong" ? "default" : tier === "mid" ? "secondary" : "outline"}>{tierLabel(tier)}</Badge>
  );
}

function EngineStatus({ info }: { info: EngineInfo }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-sm">
      <span
        aria-hidden="true"
        className={info.installed ? "size-2 rounded-full bg-success" : "size-2 rounded-full bg-warning"}
      />
      <span>{info.installed ? t("установлен") : t("не установлен")}</span>
      {info.version ? <span className="font-mono text-xs text-muted-foreground">{info.version}</span> : null}
      {info.outdated && info.required_version ? (
        <span className="text-xs text-warning">{t("нужна ≥")} {info.required_version}</span>
      ) : null}
    </span>
  );
}

function tierRank(tier: Model["tier"]): number {
  return tier && Object.hasOwn(TIER_RANK, tier) ? TIER_RANK[tier] : NO_TIER_RANK;
}

interface EngineGroup {
  key: string;
  /** Раздел показывается и без моделей: движок известный или есть в сервисе. */
  always: boolean;
  models: Model[];
}

/**
 * Разделы по движку: известные и движки сервиса — всегда (известные по порядку, остальные по имени),
 * прочие — если есть модели, потом «Без движка».
 */
function engineGroups(models: Model[], always: readonly string[]): EngineGroup[] {
  const byEngine = new Map<string, Model[]>();
  for (const m of models) {
    const key = m.engine ?? "";
    byEngine.set(key, [...(byEngine.get(key) ?? []), m]);
  }
  const others = [...new Set([...always, ...byEngine.keys()])]
    .filter((key) => key !== "" && !KNOWN_ENGINES.includes(key))
    .sort((a, b) => a.localeCompare(b));
  const keys = [...KNOWN_ENGINES, ...others, ...(byEngine.has("") ? [""] : [])];
  return keys.map((key) => ({
    key,
    always: always.includes(key),
    models: [...(byEngine.get(key) ?? [])].sort((a, b) => tierRank(a.tier) - tierRank(b.tier) || a.id - b.id),
  }));
}

function EngineSection({
  group,
  info,
  onAdd,
  onEdit,
}: {
  group: EngineGroup;
  info: EngineInfo | undefined;
  onAdd: (engine: string) => void;
  onEdit: (m: Model) => void;
}) {
  const headingId = useId();
  const { key, models, always: known } = group;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id={headingId} className="m-0 text-base font-semibold">
          {key ? engineLabel(key) : t("Без движка")}
        </h2>
        {info ? <EngineStatus info={info} /> : null}
      </div>
      {models.length === 0 ? (
        known ? (
          <EmptyState
            title={t("Моделей нет")}
            action={
              <Button size="sm" onClick={() => onAdd(key)}>
                {t("Добавить модель")}
              </Button>
            }
          />
        ) : null
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Модель")}</TableHead>
              <TableHead>{t("Уровень")}</TableHead>
              <TableHead>{t("Подключение")}</TableHead>
              <TableHead className="text-right">{t("Вход", "tokens")}</TableHead>
              <TableHead className="text-right">{t("Выход")}</TableHead>
              <TableHead className="text-right">{t("Кэш чтение")}</TableHead>
              <TableHead className="text-right">{t("Кэш запись")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {models.map((m) => (
              <TableRow key={m.id}>
                <TableCell className="whitespace-normal">
                  <div className="text-base font-medium">{m.name ?? m.model_id}</div>
                  {m.name && m.name !== m.model_id ? (
                    <div className="font-mono text-xs text-muted-foreground">{m.model_id}</div>
                  ) : null}
                </TableCell>
                <TableCell>
                  <TierBadge tier={m.tier} />
                </TableCell>
                <TableCell>
                  <ConnectionBadge connection={m.connection} />
                </TableCell>
                <PriceCell usd={m.price_input} />
                <PriceCell usd={m.price_output} />
                <PriceCell usd={m.price_cache_read} />
                <PriceCell usd={m.price_cache_write} />
                <TableCell className="whitespace-nowrap">
                  {[m.price_input, m.price_output, m.price_cache_read, m.price_cache_write].includes(0) ? (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={t("Задать цены {id}", { id: m.model_id })}
                      onClick={() => onEdit(m)}
                    >
                      {t("Задать цены")}
                    </Button>
                  ) : null}
                  <IconButton label={t("Изменить {id}", { id: m.model_id })} icon={<PencilIcon />} onClick={() => onEdit(m)} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

function EnginesSummary({
  pending,
  isError,
  error,
  engines,
  models,
  onRetry,
}: {
  pending: boolean;
  isError: boolean;
  error: Error | null;
  engines: EngineInfo[];
  models: Model[] | undefined;
  onRetry: () => void;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h2 id={headingId} className="m-0 text-base font-semibold">
        {t("Движки")}
      </h2>
      <p className="m-0 text-muted-foreground">{t("Проверка идёт до 2 минут и тратит немного токенов.")}</p>
      {pending ? (
        <LoadingState />
      ) : isError ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : engines.length === 0 ? (
        <EmptyState title={t("у сервиса нет движков")} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Движок")}</TableHead>
              <TableHead>{t("Состояние")}</TableHead>
              <TableHead className="text-right">{t("Моделей")}</TableHead>
              <TableHead>{t("Проверка")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {engines.map((e) => (
              <TableRow key={e.name}>
                <TableCell className="align-top font-mono font-medium">{e.name}</TableCell>
                <TableCell className="whitespace-normal align-top">
                  <div className="flex flex-wrap items-center gap-2">
                    {e.installed ? (
                      <>
                        <Badge className="bg-success text-success-foreground">{t("установлен")}</Badge>
                        {e.version ? <span className="font-mono text-xs text-muted-foreground">{e.version}</span> : null}
                        {e.outdated && e.required_version ? (
                          <Badge variant="outline" className="border-warning text-warning">
                            {t("нужна ≥")} {e.required_version}
                          </Badge>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <Badge variant="outline" className="border-warning text-warning">
                          {t("не установлен")}
                        </Badge>
                        {e.message ? <span className="break-words text-muted-foreground">{e.message}</span> : null}
                      </>
                    )}
                  </div>
                </TableCell>
                <TableCell className="align-top text-right tabular-nums">
                  {models ? models.filter((m) => m.engine === e.name).length : "—"}
                </TableCell>
                <TableCell className="whitespace-normal align-top">
                  <EnginePing engine={e} models={models ?? []} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

export function ModelsPage() {
  const q = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const [dialog, setDialog] = useState<{ editing: Model | null; engine: string } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const add = (engine: string = DEFAULT_ENGINE) => setDialog({ editing: null, engine });
  const edit = (m: Model) => setDialog({ editing: m, engine: m.engine ?? DEFAULT_ENGINE });

  const engineInfo = new Map<string, EngineInfo>((engines.data ?? []).map((e) => [e.name, e] as const));
  const engineNames = [...new Set([...KNOWN_ENGINES, ...engineInfo.keys()])];

  return (
    <Page
      header={
        <PageHeader
          actions={
            <>
              <Link to="/ratings" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
                {t("Рейтинг моделей")}
              </Link>
              <Button size="sm" variant="outline" onClick={() => setDiscovering(true)}>
                {t("Найти новые модели")}
              </Button>
              <Button size="sm" onClick={() => add()}>
                {t("Добавить модель")}
              </Button>
            </>
          }
        />
      }
    >
      <EnginesSummary
        pending={engines.isPending}
        isError={engines.isError}
        error={engines.error}
        engines={engines.data ?? []}
        models={q.data}
        onRetry={() => void engines.refetch()}
      />
      <p className="m-0 text-muted-foreground">{t("Цены — $ за 1 млн токенов; по подписке расход расчётный.")}</p>
      <p className="m-0 max-w-3xl text-muted-foreground">
        {t(
          "Пока цена не задана (прочерк), расход этой модели считается по цене, которую сообщает движок, а сравнение «всё на сильной модели» не считается.",
        )}
      </p>
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        engineGroups(q.data ?? [], engineNames).map((group) => (
          <EngineSection
            key={group.key || "none"}
            group={group}
            info={engineInfo.get(group.key)}
            onAdd={add}
            onEdit={edit}
          />
        ))
      )}
      <Disclosure title={t("Дополнительно")} contentClassName="flex flex-col gap-6">
        <RunLimits />
        <MemoryReserve />
        <Reliability />
      </Disclosure>
      {dialog ? (
        <ModelDialog
          key={dialog.editing?.id ?? `new-${dialog.engine}`}
          editing={dialog.editing}
          engine={dialog.engine}
          engines={engineNames}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {discovering ? <DiscoverModelsDialog labelFor={engineLabel} onClose={() => setDiscovering(false)} /> : null}
    </Page>
  );
}
