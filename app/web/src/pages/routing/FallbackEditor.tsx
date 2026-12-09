import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import {
  FALLBACK_LINKS_MAX,
  FALLBACK_RETRIES_MAX,
  FALLBACK_RETRIES_MIN,
  engineProvider,
  reliabilityKey,
} from "@sheberhana/shared";
import type { FallbackChain, FallbackLink, Model } from "@sheberhana/shared";
import { t } from "@/i18n";
import { getFallback, qk, updateFallback } from "../../api.ts";
import { ErrorState, IconButton, InlineError, LoadingState, SelectField, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export const DEFAULT_MODEL_LABEL = t("модель движка по умолчанию");
export const DEFAULT_ORDER = t("по умолчанию: движки агентов-исполнителей, затем остальные движки сервиса");

/** Модели движка, которые можно поставить в звено: запуск по ключу API сервис в цепочку не принимает. */
function modelsOf(models: Model[], engine: string): string[] {
  const provider = engineProvider(engine);
  return models.filter((m) => m.provider === provider && m.connection !== "api_key").map((m) => m.model_id);
}

/** Номера строк (с нуля), чья пара движок+модель уже встречалась выше или ниже. */
export function duplicateLinks(links: FallbackLink[]): Set<number> {
  const seen = new Map<string, number[]>();
  links.forEach((l, i) => {
    const key = reliabilityKey(l.engine, l.model);
    seen.set(key, [...(seen.get(key) ?? []), i]);
  });
  const out = new Set<number>();
  for (const rows of seen.values()) if (rows.length > 1) rows.forEach((i) => out.add(i));
  return out;
}

/** Новое звено: первый движок, которого с моделью по умолчанию в цепочке ещё нет; иначе — первый движок. */
function nextLink(links: FallbackLink[], engines: string[]): FallbackLink | null {
  const first = engines[0];
  if (first === undefined) return null;
  const used = new Set(links.map((l) => reliabilityKey(l.engine, l.model)));
  return { engine: engines.find((e) => !used.has(reliabilityKey(e))) ?? first };
}

function move(links: FallbackLink[], i: number, step: -1 | 1): FallbackLink[] {
  const j = i + step;
  const a = links[i];
  const b = links[j];
  if (!a || !b) return links;
  const next = [...links];
  next[i] = b;
  next[j] = a;
  return next;
}

const RETRIES = Array.from({ length: FALLBACK_RETRIES_MAX - FALLBACK_RETRIES_MIN + 1 }, (_, i) =>
  String(FALLBACK_RETRIES_MIN + i),
);

export interface FallbackChainFieldsProps {
  links: FallbackLink[];
  retries: number;
  engines: string[];
  models: Model[];
  disabled?: boolean;
  onChangeLinks: (links: FallbackLink[]) => void;
  onChangeRetries: (retries: number) => void;
}

/** Управляемый редактор звеньев запасной цепочки и числа попыток на звено. */
export function FallbackChainFields({
  links,
  retries,
  engines,
  models,
  disabled = false,
  onChangeLinks,
  onChangeRetries,
}: FallbackChainFieldsProps) {
  const dupes = duplicateLinks(links);
  const full = links.length >= FALLBACK_LINKS_MAX;
  const fresh = nextLink(links, engines);

  return (
    <>
      {links.length === 0 ? (
        <p data-slot="fallback-default" className="m-0 text-muted-foreground">
          {t("Звеньев нет — порядок {order}.", { order: DEFAULT_ORDER })}
        </p>
      ) : (
        <ol aria-label={t("Звенья запасной цепочки")} className="m-0 flex list-none flex-col gap-3 p-0">
          {links.map((link, i) => {
            const n = i + 1;
            const engineList = engines.includes(link.engine) ? engines : [...engines, link.engine];
            const modelList = modelsOf(models, link.engine);
            if (link.model !== undefined && !modelList.includes(link.model)) modelList.push(link.model);
            const dupe = dupes.has(i);
            return (
              <li
                key={i}
                data-slot="fallback-link"
                data-duplicate={dupe ? "true" : undefined}
                className="grid grid-cols-[2rem_1fr_1fr_auto] items-start gap-x-3 gap-y-1"
              >
                <span aria-hidden="true" className="pt-7 text-sm tabular-nums text-muted-foreground">
                  {n}.
                </span>
                <SelectField
                  label={t("Движок звена {n}", { n })}
                  value={link.engine}
                  disabled={disabled}
                  error={dupe ? t("такое звено уже есть в цепочке") : undefined}
                  options={engineList.map((e) => ({ value: e, label: e }))}
                  onValueChange={(v) => onChangeLinks(links.map((l, j) => (j === i ? { engine: v } : l)))}
                />
                <SelectField
                  label={t("Модель звена {n}", { n })}
                  value={link.model ?? ""}
                  disabled={disabled}
                  options={[{ value: "", label: DEFAULT_MODEL_LABEL }, ...modelList.map((m) => ({ value: m, label: m }))]}
                  onValueChange={(v) => {
                    const model = v;
                    onChangeLinks(
                      links.map((l, j) => (j !== i ? l : model === "" ? { engine: l.engine } : { engine: l.engine, model })),
                    );
                  }}
                />
                <div className="flex gap-1 pt-6">
                  <IconButton
                    type="button"
                    label={t("Звено {n} выше", { n })}
                    icon={<ArrowUpIcon />}
                    disabled={disabled || i === 0}
                    onClick={() => onChangeLinks(move(links, i, -1))}
                  />
                  <IconButton
                    type="button"
                    label={t("Звено {n} ниже", { n })}
                    icon={<ArrowDownIcon />}
                    disabled={disabled || i === links.length - 1}
                    onClick={() => onChangeLinks(move(links, i, 1))}
                  />
                  <IconButton
                    type="button"
                    label={t("Убрать звено {n}", { n })}
                    icon={<Trash2Icon />}
                    disabled={disabled}
                    onClick={() => onChangeLinks(links.filter((_, j) => j !== i))}
                  />
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || full || fresh === null}
          onClick={() => {
            if (fresh && !full) onChangeLinks([...links, fresh]);
          }}
        >
          <PlusIcon aria-hidden="true" />
          {t("Добавить звено")}
        </Button>
        <span className="text-xs text-muted-foreground">
          {fresh === null
            ? t("В сервисе нет движков — добавить нечего.")
            : full
              ? t("В цепочке не больше {max} звеньев.", { max: FALLBACK_LINKS_MAX })
              : t("Звеньев: {n} из {max}.", { n: links.length, max: FALLBACK_LINKS_MAX })}
        </span>
      </div>
      <div className="max-w-xs">
        <SelectField
          label={t("Попыток на звено")}
          value={String(retries)}
          disabled={disabled}
          hint={t("От {min} до {max}: сколько раз задача запускается на звене, прежде чем уйти на следующее.", {
            min: FALLBACK_RETRIES_MIN,
            max: FALLBACK_RETRIES_MAX,
          })}
          options={RETRIES.map((r) => ({ value: r, label: r }))}
          onValueChange={(v) => onChangeRetries(Number(v))}
        />
      </div>
      {dupes.size > 0 ? (
        <p role="status" className="m-0 text-xs text-destructive">
          {t("В цепочке есть одинаковые звенья (движок и модель совпадают) — уберите повтор, чтобы сохранить.")}
        </p>
      ) : null}
    </>
  );
}

function Editor({ initial, engines, models }: { initial: FallbackChain; engines: string[]; models: Model[] }) {
  const client = useQueryClient();
  const [links, setLinks] = useState<FallbackLink[]>(initial.links);
  const [retries, setRetries] = useState(initial.retries);

  const save = useMutation({
    mutationFn: updateFallback,
    onSuccess: (saved) => {
      client.setQueryData(qk.fallback(), saved);
      setLinks(saved.links);
      setRetries(saved.retries);
      notifyOk(t("Цепочка сохранена"));
    },
  });

  const busy = save.isPending;
  const dupes = duplicateLinks(links);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (dupes.size > 0) return;
    save.mutate({ links, retries });
  }

  return (
    <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
      <FallbackChainFields
        links={links}
        retries={retries}
        engines={engines}
        models={models}
        disabled={busy}
        onChangeLinks={(next) => {
          save.reset();
          setLinks(next);
        }}
        onChangeRetries={(next) => {
          save.reset();
          setRetries(next);
        }}
      />
      <InlineError error={save.error} title={t("Цепочка не сохранена")} />
      <div>
        <Button type="submit" disabled={busy || dupes.size > 0} aria-busy={busy || undefined}>
          {busy ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить цепочку")}
        </Button>
      </div>
    </form>
  );
}

/**
 * Блок «Запасная цепочка»: общий список звеньев «движок + модель» по порядку и число попыток на звено.
 * Заголовок — у раскрытия на странице; цепочка запрашивается при первом показе блока.
 */
export function FallbackEditor({ engines, models }: { engines: string[]; models: Model[] }) {
  const fallback = useQuery({ queryKey: qk.fallback(), queryFn: getFallback });

  return (
    <section aria-label={t("Запасная цепочка")} className="flex max-w-3xl flex-col gap-3">
      <p className="m-0 text-muted-foreground">
        {t("Куда уходит задача, если движок упал, вышел, не закрыв задачу, или упёрся в лимит: звенья пробуются сверху вниз.")}
      </p>
      {fallback.error ? (
        <ErrorState error={fallback.error} onRetry={() => void fallback.refetch()} />
      ) : !fallback.data ? (
        <LoadingState rows={2} text={t("загрузка цепочки…")} />
      ) : (
        <Editor initial={fallback.data} engines={engines} models={models} />
      )}
    </section>
  );
}
