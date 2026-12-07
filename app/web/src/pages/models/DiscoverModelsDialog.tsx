import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DiscoveredModel, EngineModelsDiscovery } from "@sheberhana/shared";
import { createModel, discoverModels, qk } from "../../api.ts";
import { t } from "@/i18n";
import { ErrorState, InlineError, LoadingState, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

interface Picked extends DiscoveredModel {
  engine: string;
}

const key = (engine: string, modelId: string) => `${engine}\u0000${modelId}`;

function EngineBlock({
  d,
  label,
  picked,
  onToggle,
}: {
  d: EngineModelsDiscovery;
  label: string;
  picked: Map<string, Picked>;
  onToggle: (m: Picked, on: boolean) => void;
}) {
  const baseId = useId();
  const allOn = d.fresh.length > 0 && d.fresh.every((m) => picked.has(key(d.engine, m.model_id)));
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold">{label}</h3>
        {d.fresh.length > 1 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => d.fresh.forEach((m) => onToggle({ ...m, engine: d.engine }, !allOn))}
          >
            {allOn ? t("Снять все") : t("Выбрать все")}
          </Button>
        ) : null}
      </div>
      {d.error ? (
        <p className="m-0 text-sm text-destructive">{t("Список не получен: {error}", { error: d.error })}</p>
      ) : d.fresh.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Новых нет — все {n} моделей CLI уже в списке.", { n: d.total })}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {d.fresh.map((m, i) => {
            const id = `${baseId}-${i}`;
            return (
              <li key={m.model_id} className="flex items-start gap-2">
                <Checkbox
                  id={id}
                  checked={picked.has(key(d.engine, m.model_id))}
                  onCheckedChange={(v) => onToggle({ ...m, engine: d.engine }, v === true)}
                />
                <label htmlFor={id} className="flex min-w-0 flex-col text-sm">
                  <span>{m.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">{m.model_id}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * Поиск новых моделей в установленных CLI движков: сервис спрашивает список у каждого CLI, окно показывает те, которых
 * нет в каталоге. Добавляются только отмеченные — без уровня и без цен, их владелец задаёт потом.
 */
export function DiscoverModelsDialog({ labelFor, onClose }: { labelFor: (engine: string) => string; onClose: () => void }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: qk.modelsDiscover(), queryFn: discoverModels, staleTime: 0, gcTime: 0 });
  const [picked, setPicked] = useState<Map<string, Picked>>(new Map());

  const toggle = (m: Picked, on: boolean) =>
    setPicked((prev) => {
      const next = new Map(prev);
      if (on) next.set(key(m.engine, m.model_id), m);
      else next.delete(key(m.engine, m.model_id));
      return next;
    });

  const add = useMutation({
    mutationFn: async (models: Picked[]) => {
      for (const m of models) {
        await createModel({ engine: m.engine, provider: m.provider, model_id: m.model_id, name: m.name, tier: null, connection: "cli" });
      }
      return models.length;
    },
    onSettled: () => client.invalidateQueries({ queryKey: qk.models() }),
    onSuccess: (n) => {
      notifyOk(n === 1 ? t("Модель добавлена") : t("Добавлено моделей: {n}", { n }));
      onClose();
    },
  });

  const listed = (q.data ?? []).filter((d) => d.supported);
  const unsupported = (q.data ?? []).filter((d) => !d.supported).map((d) => labelFor(d.engine));

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("Новые модели в CLI движков")}</DialogTitle>
          <DialogDescription>
            {t("Отметьте, какие добавить. Уровень и цены у новых моделей пустые — их можно задать потом.")}
          </DialogDescription>
        </DialogHeader>
        {q.isPending ? (
          <LoadingState />
        ) : q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
            {listed.map((d) => (
              <EngineBlock key={d.engine} d={d} label={labelFor(d.engine)} picked={picked} onToggle={toggle} />
            ))}
            {unsupported.length > 0 ? (
              <p className="m-0 text-sm text-muted-foreground">
                {t("{engines}: CLI не показывает список моделей — их добавляют вручную.", { engines: unsupported.join(", ") })}
              </p>
            ) : null}
          </div>
        )}
        <InlineError error={add.error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("Закрыть")}
          </Button>
          <Button
            type="button"
            disabled={picked.size === 0 || add.isPending}
            aria-busy={add.isPending || undefined}
            onClick={() => add.mutate([...picked.values()])}
          >
            {add.isPending ? <Spinner aria-hidden="true" /> : null}
            {picked.size > 0 ? t("Добавить выбранные ({n})", { n: picked.size }) : t("Добавить выбранные")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
