import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { ROLE_RIGHTS, engineProvider } from "@sheberhana/shared";
import type { Model, ModelTier, Role } from "@sheberhana/shared";
import { createAgentsBatch, qk } from "../../api.ts";
import type { BatchAgentsResult } from "../../api.ts";
import { CheckboxField, InlineError, TextAreaField, TextField, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { plural, t } from "@/i18n";
import { RIGHTS_GROUP, RIGHTS_ORDER } from "../roles/RoleDialog.tsx";

const MAX_INSTRUCTION = 4000;

export const TIER_LABEL: Record<ModelTier, string> = { cheap: t("дешёвая"), mid: t("средняя"), strong: t("сильная") };

/** Имя агента по умолчанию — так же его строит сервис: `<ключ роли>-<имя модели>` в нижнем регистре. */
export function futureName(role: Role, model: Pick<Model, "name" | "model_id">): string {
  const short = (model.name || model.model_id).trim().toLowerCase().replace(/\s+/g, "-");
  return `${role.key}-${short}`;
}

/** Движок модели: явный, иначе по провайдеру. */
export function modelEngine(m: Model): string {
  return m.engine || engineProvider(m.provider);
}

export function createLabel(n: number): string {
  return n === 0 ? t("Создать агентов") : t("Создать {n} {agents}", { n, agents: plural(n, "агента", "агента", "агентов") });
}

/** Первая роль по порядку страницы «Роли»: группы по правам, внутри — по position. */
export function sortRoles(roles: Role[]): Role[] {
  return RIGHTS_ORDER.flatMap((r) => roles.filter((x) => x.rights === r).sort((a, b) => a.position - b.position));
}

function Result({ result }: { result: BatchAgentsResult }) {
  return (
    <section aria-label={t("Итог создания")} className="flex flex-col gap-3 rounded-lg border p-3" data-testid="batch-result">
      <h3 className="m-0 text-sm font-semibold">
        {result.created.length > 0 ? t("Создано: {n}", { n: result.created.length }) : t("Ничего не создано")}
        {result.skipped.length > 0 ? t(", пропущено: {n}", { n: result.skipped.length }) : ""}
      </h3>
      {result.created.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {result.created.map((a) => (
            <li key={a.id}>
              <Link to={`/agents/${a.id}`}>{a.name}</Link>
            </li>
          ))}
        </ul>
      ) : null}
      {result.skipped.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm text-muted-foreground" aria-label={t("Пропущены")}>
          {result.skipped.map((s) => (
            <li key={s.model}>
              <span className="font-mono text-xs text-foreground">{s.name}</span>
              {` — ${s.reason}`}
            </li>
          ))}
        </ul>
      ) : null}
      <div>
        <Button asChild size="sm" variant="outline">
          <Link to="/agents">{t("К списку агентов")}</Link>
        </Button>
      </div>
    </section>
  );
}

/** Форма «роль × модели»: одним нажатием по агенту на каждую выбранную модель. */
export function BatchForm({ roles, models, initialRole }: { roles: Role[]; models: Model[]; initialRole: number | null }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const sorted = sortRoles(roles);
  const [roleId, setRoleId] = useState<number | null>(initialRole !== null && roles.some((r) => r.id === initialRole) ? initialRole : null);
  const [picked, setPicked] = useState<number[]>([]);
  const [instruction, setInstruction] = useState("");
  const [usd, setUsd] = useState("");
  const [errors, setErrors] = useState<{ role?: string; models?: string; instruction?: string; usd?: string }>({});
  const sending = useRef(false);

  const role = sorted.find((r) => r.id === roleId) ?? null;
  const chosen = models.filter((m) => picked.includes(m.id));

  const save = useMutation({
    mutationFn: () => {
      const text = instruction.trim();
      return createAgentsBatch({
        role_id: role!.id,
        models: chosen.map((m) => m.id),
        ...(text ? { instruction } : {}),
        ...(usd.trim() ? { budget_usd: Number(usd.trim()) } : {}),
      });
    },
    onSuccess: async (r) => {
      await client.invalidateQueries({ queryKey: qk.agents() });
      notifyOk(r.created.length > 0 ? t("Создано агентов: {n}", { n: r.created.length }) : t("Новых агентов нет"));
      // всё создано — сразу к списку; иначе остаёмся и показываем, что пропущено
      if (r.skipped.length === 0 && r.created.length > 0) navigate("/agents");
    },
    onSettled: () => {
      sending.current = false;
    },
  });

  // по движкам: порядок движков — как встретились в каталоге
  const engines: string[] = [];
  for (const m of models) if (!engines.includes(modelEngine(m))) engines.push(modelEngine(m));

  function toggle(id: number, on: boolean) {
    setPicked((p) => (on ? [...p, id] : p.filter((x) => x !== id)));
  }

  function run() {
    if (sending.current || save.isPending) return;
    const e: typeof errors = {};
    if (!role) e.role = t("Выберите роль");
    if (picked.length === 0) e.models = t("Отметьте хотя бы одну модель");
    if (instruction.length > MAX_INSTRUCTION) e.instruction = t("Не больше {max} символов", { max: MAX_INSTRUCTION });
    const v = usd.trim();
    if (v && !(Number(v) > 0)) e.usd = t("Положительное число или пусто");
    setErrors(e);
    if (Object.keys(e).length > 0) return;
    sending.current = true;
    save.mutate();
  }

  function submit(ev: FormEvent) {
    ev.preventDefault();
    run();
  }

  const rights = role ? ROLE_RIGHTS[role.rights] : null;

  return (
    <form id="agent-batch-form" className="flex flex-col gap-4" onSubmit={submit} noValidate>
      <Card>
        <CardHeader>
          <CardTitle>{t("Роль")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="batch-role">
              {t("Роль команды")} <span aria-hidden="true">*</span>
            </Label>
            <Select
              id="batch-role"
              className="w-full"
              placeholder={t("выберите роль")}
              value={roleId === null ? "" : String(roleId)}
              aria-invalid={errors.role ? true : undefined}
              options={RIGHTS_ORDER.flatMap((g) =>
                sorted.filter((r) => r.rights === g).map((r) => ({ value: String(r.id), label: r.title, group: RIGHTS_GROUP[g] })),
              )}
              onValueChange={(v) => {
                setRoleId(v ? Number(v) : null);
                setErrors((x) => ({ ...x, role: undefined }));
              }}
            />
            {errors.role ? <p className="m-0 text-xs text-destructive">{errors.role}</p> : null}
          </div>
          {role && rights ? (
            <p className="m-0 rounded-md border border-border bg-muted/50 px-3 py-2 text-ui text-foreground" data-testid="role-line">
              <span className="font-medium">{t(rights.label)}</span>
              {`: ${role.summary || t(rights.text)}`}
              {rights.launch ? "" : t(" — пока не запускается из приложения")}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            {t("Модели")} <span aria-hidden="true">*</span>
            <span className="sr-only">{t("обязательно выбрать хотя бы одну")}</span>
          </CardTitle>
          <CardDescription>{t("На каждую отмеченную модель будет свой агент этой роли — их удобно сравнивать.")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {models.length === 0 ? <p className="m-0 text-ui text-muted-foreground">{t("В каталоге нет моделей.")}</p> : null}
          {engines.map((engine) => (
            <fieldset key={engine} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-xs font-semibold text-muted-foreground">{engine}</legend>
              {models
                .filter((m) => modelEngine(m) === engine)
                .map((m) => {
                  const label = m.name || m.model_id;
                  return (
                    <CheckboxField
                      key={m.id}
                      label={
                        <span className="flex flex-wrap items-center gap-2">
                          {label}
                          {m.tier ? <span className="text-xs font-normal text-muted-foreground">{TIER_LABEL[m.tier]}</span> : null}
                        </span>
                      }
                      hint={
                        role && picked.includes(m.id) ? (
                          <span className="font-mono">{futureName(role, m)}</span>
                        ) : m.connection === "api_key" ? (
                          t("запуск по ключу API пока не поддерживается")
                        ) : undefined
                      }
                      checked={picked.includes(m.id)}
                      onCheckedChange={(on) => {
                        toggle(m.id, on);
                        setErrors((x) => ({ ...x, models: undefined }));
                      }}
                    />
                  );
                })}
            </fieldset>
          ))}
          {errors.models ? <p className="m-0 text-xs text-destructive">{errors.models}</p> : null}
          {role && chosen.length > 0 ? (
            <div className="flex flex-col gap-1" data-testid="future-names">
              <span className="text-xs text-muted-foreground">{t("Будут созданы:")}</span>
              <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                {chosen.map((m) => (
                  <li key={m.id} className="rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-xs">
                    {futureName(role, m)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("Добавки")}</CardTitle>
          <CardDescription>{t("Необязательно. Инструкция роли подставляется сама.")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <TextAreaField
            label={t("Своя добавка к инструкции")}
            rows={4}
            value={instruction}
            error={errors.instruction}
            hint={`${instruction.length} / ${MAX_INSTRUCTION}`}
            onChange={(e) => setInstruction(e.target.value)}
          />
          <div className="sm:max-w-xs">
            <TextField
              label={t("Потолок на агента, $")}
              inputMode="decimal"
              value={usd}
              error={errors.usd}
              hint={t("Пусто — без потолка.")}
              onChange={(e) => setUsd(e.target.value)}
            />
          </div>
        </CardContent>
      </Card>

      <InlineError error={save.error} />
      {save.data ? <Result result={save.data} /> : null}
      <div className="flex items-center justify-end gap-2">
        <Button asChild variant="ghost">
          <Link to="/agents">{t("Отмена")}</Link>
        </Button>
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {createLabel(chosen.length)}
        </Button>
      </div>
    </form>
  );
}
