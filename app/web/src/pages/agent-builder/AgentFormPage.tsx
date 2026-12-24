import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  AgentCommandSchema,
  AgentLevelSchema,
  AgentNameSchema,
  LEVEL_DESCRIPTIONS,
  LEVEL_LABELS,
  MODEL_TIER_CANDIDATES,
  ROLE_RIGHTS,
  engineProvider,
} from "@sheberhana/shared";
import type { Agent, AgentLevel, AgentRole, ModelTier, UpdateAgent } from "@sheberhana/shared";
import { createAgent, getAgent, listAgentPresets, listEngines, listModels, listRoles, qk, updateAgent } from "../../api.ts";
import type { AgentPresetView } from "../../api.ts";
import {
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  TextAreaField,
  TextField,
  isMac,
  notifyOk,
  useHotkey,
} from "@/components/app";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Kbd } from "@/components/ui/kbd";
import { language, t } from "@/i18n";
import { LevelBadge } from "./LevelBadge.tsx";
import { BatchForm, sortRoles } from "./BatchForm.tsx";

const MAX_INSTRUCTION = 4000;
const MAX_NAME = 40;

const LEVEL_TIER: Record<AgentLevel, ModelTier> = { junior: "cheap", middle: "mid", senior: "strong" };
// «джун» → «джуна»: в вопросе «Подставить модель для сеньора?» уровень в родительном падеже
// по-английски падежа нет — берём обычное название уровня
const levelGenitive = (l: AgentLevel) => (language() === "ru" ? `${LEVEL_LABELS[l]}а` : t(LEVEL_LABELS[l]));

interface FormState {
  name: string;
  level: AgentLevel | "";
  role: AgentRole;
  /** роль команды: id или "" — без роли */
  role_id: string;
  engine: string;
  model: string;
  instruction: string;
  commands: string;
  budget_usd: string;
  budget_tokens: string;
}

const EMPTY: FormState = {
  name: "",
  level: "",
  role: "worker",
  role_id: "",
  engine: "",
  model: "",
  instruction: "",
  commands: "",
  budget_usd: "",
  budget_tokens: "",
};

function fromAgent(a: Agent): FormState {
  return {
    name: a.name,
    level: a.level ?? "",
    role: a.role,
    role_id: a.role_id === undefined ? "" : String(a.role_id),
    engine: a.engine,
    model: a.model ?? "",
    instruction: a.instruction ?? "",
    commands: a.allowed_commands.join("\n"),
    budget_usd: a.budget_usd === undefined ? "" : String(a.budget_usd),
    budget_tokens: a.budget_tokens === undefined ? "" : String(a.budget_tokens),
  };
}

type Errors = Partial<Record<"name" | "commands" | "budget_usd" | "budget_tokens" | "instruction" | "engine", string>>;

function validate(form: FormState, editing: boolean): Errors {
  const e: Errors = {};
  if (!editing && !AgentNameSchema.safeParse(form.name.trim()).success) {
    e.name = t("Имя: латиница, цифры, «_», «.», «-»; начинается с буквы или цифры; до 40 символов");
  }
  if (!form.engine) e.engine = t("Выберите движок");
  if (form.instruction.length > MAX_INSTRUCTION) e.instruction = t("Не больше {max} символов", { max: MAX_INSTRUCTION });
  if (ROLE_RIGHTS[form.role].commands) {
    const rows = form.commands.split("\n");
    for (let i = 0; i < rows.length; i++) {
      if (!rows[i]!.trim()) continue;
      if (!AgentCommandSchema.safeParse(rows[i]).success) {
        e.commands = t("Строка {n}: в команде нельзя символы оболочки ({chars})", { n: i + 1, chars: "; & | ` $ < > ( )" });
        break;
      }
    }
  }
  const usd = form.budget_usd.trim();
  if (usd && !(Number(usd) > 0)) e.budget_usd = t("Положительное число или пусто");
  const tok = form.budget_tokens.trim();
  if (tok && !(Number.isInteger(Number(tok)) && Number(tok) > 0)) e.budget_tokens = t("Целое положительное число или пусто");
  return e;
}

function commandList(text: string): string[] {
  return text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Имя копии: `<имя>-2`; если не влезает в 40 символов — имя обрезается. */
function copyName(name: string): string {
  return `${name.slice(0, MAX_NAME - 2)}-2`;
}

/** Окно «Взять инструкцию из готового»: готовые той же роли; если поле не пустое — сначала подтверждение. */
function PresetPicker({
  open,
  role,
  hasText,
  onClose,
  onPick,
}: {
  open: boolean;
  role: AgentRole;
  hasText: boolean;
  onClose: () => void;
  onPick: (p: AgentPresetView) => void;
}) {
  const q = useQuery({ queryKey: qk.agentPresets(), queryFn: listAgentPresets, enabled: open });
  const [chosen, setChosen] = useState<AgentPresetView | null>(null);
  useEffect(() => {
    if (!open) setChosen(null);
  }, [open]);
  const rows = (q.data ?? []).filter((p) => p.role === role);

  function pick(p: AgentPresetView) {
    if (hasText) setChosen(p);
    else onPick(p);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Взять инструкцию из готового")}</DialogTitle>
          <DialogDescription>
            {t("Готовые агенты роли «{role}». Инструкцию можно доработать после подстановки.", { role: t(ROLE_RIGHTS[role].label) })}
          </DialogDescription>
        </DialogHeader>
        {chosen ? (
          <>
            <p className="m-0 text-ui" role="alert">
              {t("Текущая инструкция будет заменена инструкцией «{title}». Заменить?", { title: chosen.title })}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setChosen(null)}>
                {t("Назад")}
              </Button>
              <Button type="button" onClick={() => onPick(chosen)}>
                {t("Заменить", "agent")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            {q.isPending ? <LoadingState rows={2} /> : null}
            {q.isError ? <ErrorState error={q.error} title={t("Не удалось загрузить готовых агентов")} onRetry={() => void q.refetch()} /> : null}
            {q.isSuccess && rows.length === 0 ? <p className="m-0 text-ui text-muted-foreground">{t("Для этой роли готовых агентов нет.")}</p> : null}
            <ul className="m-0 flex max-h-80 list-none flex-col gap-2 overflow-auto p-0">
              {rows.map((p) => (
                <li key={p.key}>
                  <Button type="button" variant="outline" className="h-auto w-full flex-col items-start gap-1 whitespace-normal py-2 text-left" onClick={() => pick(p)}>
                    <span className="flex items-center gap-2 font-medium">
                      {p.title} <LevelBadge level={p.level} />
                    </span>{" "}
                    <span className="text-xs font-normal text-muted-foreground">{p.summary}</span>
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function AgentFormPage() {
  const { id: idParam } = useParams();
  const editing = idParam !== undefined;
  const id = Number(idParam);
  const navigate = useNavigate();
  const client = useQueryClient();

  // «Создать копию» открывает /agents/new?copy=<id>: поля берутся у агента, имя — `<имя>-2`
  const [params] = useSearchParams();
  const copyRaw = editing ? null : params.get("copy");
  const copyId = copyRaw !== null && /^\d+$/.test(copyRaw) ? Number(copyRaw) : null;
  const source = editing ? id : (copyId ?? 0);

  const existing = useQuery({ queryKey: qk.agent(source), queryFn: () => getAgent(source), enabled: editing || copyId !== null });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const roles = useQuery({ queryKey: qk.roles(), queryFn: listRoles });
  const [manualOpen, setManualOpen] = useState(false);
  // пачка — основной способ создания; поштучная форма: правка, копия или «Больше настроек»
  const manual = editing || copyId !== null || manualOpen;
  const roleParam = params.get("role");
  const initialRole = roleParam !== null && /^\d+$/.test(roleParam) ? Number(roleParam) : null;
  const [form, setForm] = useState<FormState>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [askModelFor, setAskModelFor] = useState<AgentLevel | null>(null);
  const [picking, setPicking] = useState(false);
  const waiting = (editing || copyId !== null) && !loaded;

  useEffect(() => {
    if (existing.data && !loaded) {
      const f = fromAgent(existing.data);
      setForm(editing ? f : { ...f, name: copyName(f.name) });
      setLoaded(true);
    }
  }, [existing.data, loaded, editing]);

  // у нового агента движок по умолчанию — первый установленный (или первый в списке)
  useEffect(() => {
    if (!editing && engines.data && !form.engine && engines.data.length > 0) {
      const first = engines.data.find((x) => x.installed) ?? engines.data[0]!;
      setForm((f) => (f.engine ? f : { ...f, engine: first.name }));
    }
  }, [editing, engines.data, form.engine]);

  const sending = useRef(false);
  const save = useMutation({
    mutationFn: async () => {
      const commands = ROLE_RIGHTS[form.role].commands ? commandList(form.commands) : [];
      const usd = form.budget_usd.trim();
      const tok = form.budget_tokens.trim();
      const instruction = form.instruction.trim();
      if (!editing) {
        return createAgent({
          name: form.name.trim(),
          role: form.role,
          ...(form.role_id ? { role_id: Number(form.role_id) } : {}),
          engine: form.engine,
          ...(form.level ? { level: form.level } : {}),
          ...(form.model ? { model: form.model } : {}),
          ...(instruction ? { instruction: form.instruction } : {}),
          allowed_commands: commands,
          ...(usd ? { budget_usd: Number(usd) } : {}),
          ...(tok ? { budget_tokens: Number(tok) } : {}),
        });
      }
      const old = existing.data as Agent;
      const patch: UpdateAgent = {};
      if (form.role !== old.role) patch.role = form.role;
      if (form.role_id !== (old.role_id === undefined ? "" : String(old.role_id))) {
        patch.role_id = form.role_id ? Number(form.role_id) : null;
      }
      if (form.engine !== old.engine) patch.engine = form.engine;
      if (form.level !== (old.level ?? "")) patch.level = form.level || null;
      if (form.model !== (old.model ?? "")) patch.model = form.model || null;
      if (form.instruction !== (old.instruction ?? "")) patch.instruction = instruction ? form.instruction : null;
      if (!sameList(commands, old.allowed_commands)) patch.allowed_commands = commands;
      if (usd !== (old.budget_usd === undefined ? "" : String(old.budget_usd))) patch.budget_usd = usd ? Number(usd) : null;
      if (tok !== (old.budget_tokens === undefined ? "" : String(old.budget_tokens)))
        patch.budget_tokens = tok ? Number(tok) : null;
      return updateAgent(id, patch);
    },
    onSuccess: async (a) => {
      await client.invalidateQueries({ queryKey: qk.agents() });
      await client.invalidateQueries({ queryKey: qk.agent(a.id) });
      notifyOk(editing ? t("Сохранено") : t("Агент создан"));
      navigate(`/agents/${a.id}`);
    },
    // после успеха замок остаётся: страница уходит на карточку, повторная отправка не нужна
    onError: () => {
      sending.current = false;
    },
  });

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  // роль команды задаёт вид прав: выбрали роль — права встают по ней
  function changeTeamRole(raw: string) {
    const picked = roles.data?.find((r) => String(r.id) === raw);
    setForm((f) => ({ ...f, role_id: raw, role: picked ? picked.rights : f.role }));
  }

  function changeEngine(engine: string) {
    setForm((f) => {
      const m = models.data?.find((x) => x.model_id === f.model);
      const keep = !m || m.provider === engineProvider(engine);
      return { ...f, engine, model: keep ? f.model : "" };
    });
  }

  function changeLevel(raw: string) {
    const parsed = AgentLevelSchema.safeParse(raw);
    const level = parsed.success ? parsed.data : "";
    setForm((f) => ({ ...f, level }));
    setAskModelFor(level || null);
  }

  // флаг выставляется сразу, а не после перерисовки: второе нажатие не успеет проскочить
  function run() {
    if (!manual || sending.current || save.isPending) return;
    const next = validate(form, editing);
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    sending.current = true;
    save.mutate();
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    run();
  }

  useHotkey("mod+enter", run, { label: t("Отправить форму") });

  // шапка есть и при загрузке, и при ошибке; имя агента в пути — когда оно уже известно
  const header = <PageHeader object={editing ? existing.data?.name : undefined} />;
  if ((editing || copyId !== null) && existing.isError) {
    return (
      <Page header={header}>
        <ErrorState error={existing.error} />
      </Page>
    );
  }
  if (models.isError || engines.isError || roles.isError) {
    return (
      <Page header={header}>
        <ErrorState error={models.error ?? engines.error ?? roles.error} />
      </Page>
    );
  }
  if (waiting || !models.data || !engines.data || !roles.data) {
    return (
      <Page header={header}>
        <LoadingState />
      </Page>
    );
  }

  const rights = ROLE_RIGHTS[form.role];
  const provider = engineProvider(form.engine);
  const available = models.data.filter((m) => m.provider === provider);
  const current = models.data.find((m) => m.model_id === form.model);
  const engineOptions = engines.data.map((x) => ({ value: x.name, label: x.installed ? x.name : t("{name} (не установлен)", { name: x.name }) }));
  if (form.engine && !engines.data.some((x) => x.name === form.engine)) {
    engineOptions.push({ value: form.engine, label: t("{name} (неизвестный)", { name: form.engine }) });
  }

  // модель для выбранного уровня: первая из каталога для движка; уже выбранную сами не трогаем
  const suggested =
    askModelFor === null ? undefined : MODEL_TIER_CANDIDATES[LEVEL_TIER[askModelFor]].find((m) => available.some((x) => x.model_id === m));
  const askModel = askModelFor !== null && suggested !== undefined && suggested !== form.model;

  const submitLabel = editing ? t("Сохранить") : t("Создать");
  const tooLong = form.instruction.length > MAX_INSTRUCTION;
  const cancelTo = editing ? `/agents/${id}` : "/agents";
  const batchOnly = !editing && copyId === null;
  const actions = (
    <>
      <Button asChild variant="ghost" size="sm">
        <Link to={cancelTo}>{t("Отмена")}</Link>
      </Button>
      {!batchOnly ? (
        <Button type="submit" form="agent-form" size="sm" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {submitLabel}
        </Button>
      ) : null}
    </>
  );

  const teamRoles = sortRoles(roles.data);
  const teamRole = teamRoles.find((r) => String(r.id) === form.role_id);

  return (
    <Page header={<PageHeader object={editing ? form.name || undefined : undefined} actions={actions} />}>
      {batchOnly ? (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          <BatchForm roles={roles.data} models={models.data} initialRole={initialRole} />
          <div className="flex flex-col items-start gap-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0"
              aria-expanded={manualOpen}
              aria-controls="agent-form"
              onClick={() => setManualOpen(!manualOpen)}
            >
              {t("Больше настроек")}
            </Button>
            {manualOpen ? <p className="m-0 text-xs text-muted-foreground">{t("Один агент: своё имя, свой движок и модель.")}</p> : null}
          </div>
        </div>
      ) : null}
      {manual ? (
      <form id="agent-form" className="mx-auto flex w-full max-w-3xl flex-col gap-4" onSubmit={submit} noValidate>
        <Card>
          <CardHeader>
            <CardTitle>{t("Кто")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {!editing ? (
              <TextField
                label={t("Имя")}
                required
                value={form.name}
                error={errors.name}
                hint={t("После создания имя не меняется.")}
                onChange={(e) => set("name", e.target.value)}
              />
            ) : null}
            <SelectField
              label={t("Роль команды")}
              value={form.role_id}
              hint={
                teamRole
                  ? t("Права берутся из роли: {role}.", { role: t(ROLE_RIGHTS[teamRole.rights].label) })
                  : t("Без роли агент остаётся в группе «Без роли».")
              }
              options={[
                { value: "", label: t("без роли") },
                ...teamRoles.map((r) => ({ value: String(r.id), label: r.title })),
              ]}
              onValueChange={(v) => changeTeamRole(v)}
            />
            <SelectField
              label={t("Вид прав")}
              value={form.role}
              disabled={teamRole !== undefined}
              options={(Object.keys(ROLE_RIGHTS) as AgentRole[]).map((r) => ({ value: r, label: t(ROLE_RIGHTS[r].label) }))}
              onValueChange={(v) => set("role", v as AgentRole)}
            />
            <p className="m-0 rounded-md border border-border bg-muted/50 px-3 py-2 text-ui text-foreground" data-testid="role-text">
              {t(rights.text)}
              {rights.launch ? "" : t(" — пока не запускается из приложения")}
            </p>
            <SelectField
              label={t("Уровень")}
              value={form.level}
              hint={
                form.level
                  ? t(LEVEL_DESCRIPTIONS[form.level])
                  : t("Пометка и подсказка для выбора; на права и выбор модели по сложности не влияет.")
              }
              options={[
                { value: "", label: t("не задан") },
                ...AgentLevelSchema.options.map((l) => ({ value: l, label: `${t(LEVEL_LABELS[l])} — ${t(LEVEL_DESCRIPTIONS[l])}` })),
              ]}
              onValueChange={(v) => changeLevel(v)}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("Чем работает")}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label={t("Движок")}
              required
              value={form.engine}
              error={errors.engine}
              options={engineOptions}
              onValueChange={(v) => changeEngine(v)}
            />
            <SelectField
              label={t("Модель")}
              value={form.model}
              hint={
                current?.connection === "api_key"
                  ? t("Запуск по ключу API пока не поддерживается.")
                  : t("Только модели провайдера движка.")
              }
              options={[
                { value: "", label: t("по умолчанию движка") },
                ...available.map((m) => ({
                  value: m.model_id,
                  label: m.connection === "api_key" ? t("{id} (запуск по ключу API пока не поддерживается)", { id: m.model_id }) : m.model_id,
                })),
              ]}
              onValueChange={(v) => {
                set("model", v);
                setAskModelFor(null);
              }}
            />
            {askModel && askModelFor !== null ? (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-ui sm:col-span-2">
                <span className="flex-1">
                  {t("Подставить модель для {level}?", { level: levelGenitive(askModelFor) })} <span className="font-mono text-xs">{suggested}</span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    set("model", suggested!);
                    setAskModelFor(null);
                  }}
                >
                  {t("Подставить")}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setAskModelFor(null)}>
                  {t("Оставить как есть")}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("Инструкция")}</CardTitle>
            <CardDescription>{t("Что агент должен знать о своей работе. Необязательно.")}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div>
              <Button type="button" size="sm" variant="outline" onClick={() => setPicking(true)}>
                {t("Взять инструкцию из готового")}
              </Button>
            </div>
            <TextAreaField
              label={t("Инструкция")}
              rows={6}
              value={form.instruction}
              error={errors.instruction}
              hint={
                <span className={tooLong ? "font-medium text-destructive" : undefined}>
                  {`${form.instruction.length} / ${MAX_INSTRUCTION}`}
                </span>
              }
              onChange={(e) => set("instruction", e.target.value)}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("Права и потолки")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <TextAreaField
              label={t("Разрешённые команды")}
              mono
              value={form.commands}
              disabled={!rights.commands}
              error={errors.commands}
              hint={
                rights.commands
                  ? t("По одной в строке; добавляются к командам проекта. Без символов оболочки.")
                  : t("У этой роли команд нет: команды агента добавляются к командам проекта только исполнителю.")
              }
              onChange={(e) => set("commands", e.target.value)}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label={t("Потолок, $")}
                inputMode="decimal"
                value={form.budget_usd}
                error={errors.budget_usd}
                hint={t("Пусто — без потолка.")}
                onChange={(e) => set("budget_usd", e.target.value)}
              />
              <TextField
                label={t("Потолок, токены")}
                inputMode="numeric"
                value={form.budget_tokens}
                error={errors.budget_tokens}
                hint={t("Пусто — без потолка.")}
                onChange={(e) => set("budget_tokens", e.target.value)}
              />
            </div>
          </CardContent>
        </Card>

        <InlineError error={save.error} />
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted-foreground">
            <Kbd>{isMac() ? "⌘↵" : "Ctrl+↵"}</Kbd> — {editing ? t("сохранить") : t("создать")}
          </span>
          <Button asChild variant="ghost">
            <Link to={cancelTo}>{t("Отмена")}</Link>
          </Button>
          <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
            {submitLabel}
          </Button>
        </div>
      </form>
      ) : null}
      <PresetPicker
        open={picking}
        role={form.role}
        hasText={form.instruction.trim() !== ""}
        onClose={() => setPicking(false)}
        onPick={(p) => {
          set("instruction", p.instruction);
          setPicking(false);
        }}
      />
    </Page>
  );
}
