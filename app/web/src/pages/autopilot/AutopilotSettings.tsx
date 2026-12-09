import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TriangleAlertIcon } from "lucide-react";
import {
  AUTOPILOT_HOURLY_MAX_MAX,
  AUTOPILOT_HOURLY_MAX_MIN,
  AUTOPILOT_PLAN_MAX_MAX,
  AUTOPILOT_PLAN_MAX_MIN,
  UpdateAutopilotSettingsSchema,
  type AutopilotSettings as AutopilotSettingsData,
} from "@sheberhana/shared";
import { ErrorState, InlineError, LoadingState, TextField, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { t } from "@/i18n";
import { getAutopilot, qk, updateAutopilot } from "../../api.ts";

// Блок «Автопилот» во вкладке «Автоматизации» страницы проекта (SPR-57-WEB-AUTOPILOT_SETTINGS).

function parseIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function LimitsForm({
  pid,
  settings,
  disabled,
  onSaved,
}: {
  pid: number;
  settings: AutopilotSettingsData;
  disabled: boolean;
  onSaved: (saved: AutopilotSettingsData) => Promise<void>;
}) {
  const [planMax, setPlanMax] = useState(String(settings.plan_max));
  const [hourlyMax, setHourlyMax] = useState(String(settings.hourly_max));
  const [planError, setPlanError] = useState<string | null>(null);
  const [hourlyError, setHourlyError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async (body: { plan_max: number; hourly_max: number }) => updateAutopilot(pid, body),
    onSuccess: async (saved) => {
      await onSaved(saved);
      notifyOk("Настройки автопилота сохранены");
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const n = parseIntInRange(planMax, AUTOPILOT_PLAN_MAX_MIN, AUTOPILOT_PLAN_MAX_MAX);
    const k = parseIntInRange(hourlyMax, AUTOPILOT_HOURLY_MAX_MIN, AUTOPILOT_HOURLY_MAX_MAX);
    const nErr =
      n === null ? `Введите целое число от ${AUTOPILOT_PLAN_MAX_MIN} до ${AUTOPILOT_PLAN_MAX_MAX}` : null;
    const kErr =
      k === null ? `Введите целое число от ${AUTOPILOT_HOURLY_MAX_MIN} до ${AUTOPILOT_HOURLY_MAX_MAX}` : null;
    setPlanError(nErr);
    setHourlyError(kErr);
    if (n === null || k === null) return;
    const parsed = UpdateAutopilotSettingsSchema.safeParse({ plan_max: n, hourly_max: k });
    if (!parsed.success) return;
    save.mutate({ plan_max: n, hourly_max: k });
  }

  const busy = disabled || save.isPending;

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          label="Утверждать планы до N задач"
          hint={`От ${AUTOPILOT_PLAN_MAX_MIN} до ${AUTOPILOT_PLAN_MAX_MAX}; планы больше остаются владельцу`}
          inputMode="numeric"
          value={planMax}
          error={planError}
          disabled={busy}
          onChange={(e) => {
            setPlanMax(e.target.value);
            if (planError) setPlanError(null);
          }}
        />
        <TextField
          label="Не больше K действий в час"
          hint={`От ${AUTOPILOT_HOURLY_MAX_MIN} до ${AUTOPILOT_HOURLY_MAX_MAX}; на пределе предохранитель выключит автопилот`}
          inputMode="numeric"
          value={hourlyMax}
          error={hourlyError}
          disabled={busy}
          onChange={(e) => {
            setHourlyMax(e.target.value);
            if (hourlyError) setHourlyError(null);
          }}
        />
      </div>
      <InlineError error={save.error} title="Настройки автопилота не сохранены" />
      <div>
        <Button type="submit" disabled={busy} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          Сохранить
        </Button>
      </div>
    </form>
  );
}

/** Настройка автопилота проекта: включение, пределы N и K, причина предохранителя и границы полномочий. */
export function AutopilotSettings({ pid }: { pid: number }) {
  const headingId = useId();
  const judgeId = useId();
  const judgeHintId = useId();
  const client = useQueryClient();

  const settings = useQuery({
    queryKey: qk.autopilot(pid),
    queryFn: async () => getAutopilot(pid),
  });

  const applySaved = async (saved: AutopilotSettingsData) => {
    client.setQueryData(qk.autopilot(pid), saved);
    await Promise.all([
      client.invalidateQueries({ queryKey: qk.autopilot(pid) }),
      client.invalidateQueries({ queryKey: qk.dashboard() }),
    ]);
  };

  const toggle = useMutation({
    mutationFn: async (enabled: boolean) => updateAutopilot(pid, { enabled }),
    onSuccess: async (saved) => {
      await applySaved(saved);
      notifyOk(saved.enabled ? "Автопилот включён" : "Автопилот выключен");
    },
  });

  const judge = useMutation({
    mutationFn: async (judge_questions: boolean) => updateAutopilot(pid, { judge_questions }),
    onSuccess: async (saved) => {
      await applySaved(saved);
      notifyOk(t(saved.judge_questions !== false ? "Решение вопросов включено" : "Решение вопросов выключено"));
    },
  });

  return (
    <section className="flex flex-col gap-3" aria-labelledby={headingId}>
      <h2 id={headingId} className="m-0 text-lg font-medium">
        Автопилот
      </h2>
      {settings.isPending ? (
        <LoadingState text="Загрузка настроек автопилота…" />
      ) : settings.isError ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <div className="flex flex-col gap-4 rounded-lg border border-border p-4">
          <div className="flex flex-wrap items-center gap-3">
            <Switch
              aria-label="Автопилот"
              checked={settings.data.enabled}
              disabled={toggle.isPending}
              onCheckedChange={(checked) => toggle.mutate(checked)}
            />
            <span className="min-w-0 flex-1 text-sm text-muted-foreground">
              Разбирает рутинные пункты «Ждёт меня» в этом проекте и записывает каждое решение в журнал.
            </span>
            <Badge
              variant={settings.data.enabled ? "secondary" : "outline"}
              className={settings.data.disabled_reason ? "border-warning/60 text-warning" : undefined}
            >
              {settings.data.enabled ? "Включён" : "Выключен"}
            </Badge>
          </div>

          {settings.data.disabled_reason && (
            <p
              role="alert"
              className="m-0 flex items-start gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-sm text-warning"
            >
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>Выключен предохранителем: {settings.data.disabled_reason}</span>
            </p>
          )}

          <InlineError error={toggle.error} title="Не удалось переключить автопилот" />

          <div className="flex items-start gap-3">
            <Switch
              id={judgeId}
              aria-describedby={judgeHintId}
              checked={judge.isPending ? judge.variables : settings.data.judge_questions !== false}
              disabled={judge.isPending}
              aria-busy={judge.isPending || undefined}
              onCheckedChange={(checked) => judge.mutate(checked)}
            />
            <div className="min-w-0 flex-1 text-sm">
              <label htmlFor={judgeId} className="font-medium">{t("Решать вопросы")}</label>
              <p id={judgeHintId} className="m-0 text-muted-foreground">
                {t("Вопросы исполнителей и сервиса решает модель другого движка; деньги, доступы, ключи, удаление данных, публикация и неуверенные ответы — по-прежнему вам")}
              </p>
            </div>
          </div>
          <InlineError error={judge.error} title={t("Не удалось переключить решение вопросов")} />

          <LimitsForm
            key={`${settings.data.plan_max}/${settings.data.hourly_max}`}
            pid={pid}
            settings={settings.data}
            disabled={toggle.isPending}
            onSaved={applySaved}
          />

          <div className="grid gap-4 border-t border-border pt-3 text-sm sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <h3 className="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Решает сам</h3>
              <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-muted-foreground">
                <li>Вопросы базы знаний, где техлид уже указал свой выбор (задача не ждёт).</li>
                <li>Утверждение быстрых задач и планов до {settings.data.plan_max} задач без открытых вопросов и ошибок проверки.</li>
                <li>Приёмка и влитие задач после успешной проверки и линз без блокирующих находок.</li>
                <li>Повтор на сильной модели или возврат задачи-источника после сбоя слияния или предела возвратов проверки.</li>
                <li>Передача застрявшей задачи следующему звену цепочки (если работа сделана) или переход на claude при невозможном повторе.</li>
              </ul>
            </div>
            <div className="flex flex-col gap-1.5">
              <h3 className="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Всегда остаётся владельцу</h3>
              <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-muted-foreground">
                <li>{t("Деньги, доступы, ключи, удаление данных, публикация и вопросы без уверенного ответа модели.")}</li>
                <li>Планы больше {settings.data.plan_max} задач, с открытыми вопросами или ошибками проверки.</li>
                <li>Запросы доступа внешних ИИ (MCP), остановки по бюджету и обычные паузы задач.</li>
                <li>Молчащие запуски, лимиты движков и расхождение расхода — о них только сообщает.</li>
              </ul>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
