import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TriangleAlertIcon } from "lucide-react";
import type { Automation } from "@sheberhana/shared";
import { ConfirmDialog, EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { deleteAutomation, listAutomations, qk, updateAutomation } from "../../api.ts";
import { describeRule } from "./describe.ts";
import { RuleForm } from "./RuleForm.tsx";

function Rule({ pid, rule }: { pid: number; rule: Automation }) {
  const client = useQueryClient();
  const [deleting, setDeleting] = useState(false);
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: qk.automations(pid) }),
      client.invalidateQueries({ queryKey: qk.dashboard() }),
    ]);
  const toggle = useMutation({
    mutationFn: () => updateAutomation(pid, rule.id, { enabled: !rule.enabled }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => deleteAutomation(pid, rule.id),
    onSuccess: async () => {
      setDeleting(false);
      await refresh();
    },
  });
  const text = describeRule(rule);
  const busy = toggle.isPending || remove.isPending;

  return (
    <li className="flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <Switch
          aria-label={t("Правило {id}: {text}", { id: rule.id, text })}
          checked={rule.enabled}
          disabled={busy}
          onCheckedChange={() => toggle.mutate()}
        />
        <span className={cn("min-w-0 flex-1 break-words text-sm", !rule.enabled && "text-muted-foreground")}>
          {text}
        </span>
        <Badge
          variant={rule.enabled ? "secondary" : "outline"}
          className={rule.disabled_reason ? "border-warning/60 text-warning" : undefined}
        >
          {rule.enabled ? t("Включено") : t("Выключено")}
        </Badge>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            remove.reset();
            setDeleting(true);
          }}
        >
          {t("Удалить")}
        </Button>
      </div>
      <p className="m-0 text-xs text-muted-foreground tabular-nums">
        {t("Последний запуск: {when} · Срабатываний: {n}", { when: rule.last_run ?? t("ещё не запускалось"), n: rule.runs })}
        {rule.last_result ? ` · ${rule.last_result}` : ""}
      </p>
      {rule.disabled_reason && (
        <p
          role="alert"
          className="m-0 flex items-start gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-1.5 text-sm text-warning"
        >
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{t("Выключено сервисом: {reason}", { reason: rule.disabled_reason })}</span>
        </p>
      )}
      <InlineError error={toggle.error} />
      <ConfirmDialog
        open={deleting}
        title={t("Удалить правило?")}
        text={text}
        confirmLabel={t("Удалить правило")}
        danger
        busy={remove.isPending}
        error={remove.error}
        onClose={() => setDeleting(false)}
        onConfirm={() => remove.mutate()}
      />
    </li>
  );
}

/** Вкладка «Автоматизации» на странице «Проект»: список правил «когда → то», переключение, создание и удаление. */
export function Automations({ pid }: { pid: number }) {
  const [adding, setAdding] = useState(false);
  const rules = useQuery({
    queryKey: qk.automations(pid),
    queryFn: () => listAutomations(pid),
    refetchInterval: 30_000,
  });

  return (
    <section className="flex flex-col gap-4" aria-label={t("Автоматизации проекта")}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-lg font-medium">{t("Правила «когда → то»")}</h2>
        <Button disabled={adding} onClick={() => setAdding(true)}>
          {t("Добавить правило")}
        </Button>
      </div>
      {adding && <RuleForm pid={pid} onClose={() => setAdding(false)} />}
      {rules.isError && <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />}
      {rules.isPending ? (
        <LoadingState text={t("Загрузка автоматизаций…")} />
      ) : (
        rules.data &&
        (rules.data.length === 0 ? (
          <EmptyState
            className="rounded-md border border-dashed border-border"
            title={t("Автоматизаций пока нет")}
            description={t("Добавьте правило, чтобы запускать действия по событиям задач или расписанию.")}
          />
        ) : (
          <ul className="m-0 list-none divide-y divide-border rounded-lg border border-border p-0">
            {rules.data.map((rule) => (
              <Rule key={rule.id} pid={pid} rule={rule} />
            ))}
          </ul>
        ))
      )}
    </section>
  );
}
