import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type {
  FallbackLink,
  FallbackSource,
  FallbackView,
  Model,
  ProjectFallback as ProjectFallbackBody,
} from "@sheberhana/shared";
import { getProjectFallback, listEngines, listModels, qk, updateProjectFallback } from "../../api.ts";
import { ErrorState, InlineError, LoadingState, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { t, tNodes } from "@/i18n";
import {
  DEFAULT_MODEL_LABEL,
  DEFAULT_ORDER,
  FallbackChainFields,
  duplicateLinks,
} from "../routing/FallbackEditor.tsx";

const MODES: { value: FallbackSource; label: string; help: string }[] = [
  {
    value: "global",
    label: t("Как в общих настройках"),
    help: t("использовать общую запасную цепочку сервиса"),
  },
  {
    value: "project",
    label: t("Своя цепочка"),
    help: t("задать отдельный порядок движков и число попыток для этого проекта"),
  },
];

function formatLink(link: FallbackLink): string {
  return link.model ? `${link.engine} · ${link.model}` : `${link.engine} · ${DEFAULT_MODEL_LABEL}`;
}

function retriesText(n: number): string {
  return n === 1 ? t("1 попытка на звено") : t("{n} попытки на звено", { n });
}

function sourceLabel(from: FallbackSource): string {
  return from === "project" ? t("своя цепочка проекта") : t("из общих настроек");
}

function Form({
  view,
  engines,
  models,
  pid,
}: {
  view: FallbackView;
  engines: string[];
  models: Model[];
  pid: number;
}) {
  const client = useQueryClient();
  const [mode, setMode] = useState<FallbackSource>(view.from);
  const [links, setLinks] = useState<FallbackLink[]>(() => view.effective.links);
  const [retries, setRetries] = useState<number>(() => view.effective.retries);

  const save = useMutation({
    mutationFn: (body: ProjectFallbackBody) => updateProjectFallback(pid, body),
    onSuccess: (saved) => {
      client.setQueryData(qk.projectFallback(pid), saved);
      setMode(saved.from);
      setLinks(saved.effective.links);
      setRetries(saved.effective.retries);
      notifyOk(t("Цепочка сохранена"));
    },
  });

  const busy = save.isPending;
  const dupes = duplicateLinks(links);
  const hasDupes = mode === "project" && dupes.size > 0;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (hasDupes) return;
    save.mutate(mode === "global" ? { links: null, retries: null } : { links, retries });
  }

  return (
    <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
      <p data-slot="fallback-source" className="m-0 text-xs text-muted-foreground">
        {tNodes("Сейчас действует: {source} — {chain}", {
          source: (
            <strong key="source" className="text-foreground">
              {sourceLabel(view.from)}
            </strong>
          ),
          chain:
            view.effective.links.length === 0
              ? t("порядок по умолчанию, {retries}", { retries: retriesText(view.effective.retries) })
              : `${view.effective.links.map(formatLink).join(" → ")}; ${retriesText(view.effective.retries)}`,
        })}
      </p>

      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0" disabled={busy}>
        <legend className="mb-1 text-ui font-medium">{t("Источник цепочки")}</legend>
        {MODES.map((m) => (
          <label key={m.value} className="flex cursor-pointer items-start gap-2 text-ui">
            <input
              type="radio"
              name={`project-fallback-${pid}`}
              value={m.value}
              checked={mode === m.value}
              onChange={() => {
                save.reset();
                setMode(m.value);
              }}
              className="mt-1"
            />
            <span>
              <strong>{m.label}</strong> <span className="text-muted-foreground">— {m.help}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {mode === "global" ? (
        <div
          data-slot="fallback-inherited"
          className="flex flex-col gap-2 rounded-md border bg-muted/30 p-3 text-sm"
        >
          <span className="text-xs font-medium text-muted-foreground">{t("Действующие звенья (из общих настроек)")}</span>
          {view.global.links.length === 0 ? (
            <p data-slot="fallback-default" className="m-0 text-muted-foreground">
              {t("Звеньев нет — порядок {order}.", { order: DEFAULT_ORDER })}
            </p>
          ) : (
            <ol aria-label={t("Звенья из общих настроек")} className="m-0 flex list-none flex-col gap-1 p-0">
              {view.global.links.map((link, i) => (
                <li key={`${link.engine}/${link.model ?? ""}`} className="flex items-baseline gap-2">
                  <span className="tabular-nums text-muted-foreground">{i + 1}.</span>
                  <span>{formatLink(link)}</span>
                </li>
              ))}
            </ol>
          )}
          <p className="m-0 text-xs text-muted-foreground">
            {tNodes("Попыток на звено: {n}", {
              n: (
                <strong key="n" className="text-foreground">
                  {view.global.retries}
                </strong>
              ),
            })}
          </p>
        </div>
      ) : (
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
      )}

      <InlineError error={save.error} title={t("Цепочка не сохранена")} />

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy || hasDupes} aria-busy={busy || undefined}>
          {busy ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить цепочку")}
        </Button>
        <Link className="text-xs underline" to="/routing">
          {t("Общая цепочка")}
        </Link>
      </div>
    </form>
  );
}

/** Блок «Запасная цепочка» в настройках проекта: наследование общей цепочки или своя для проекта. */
export function ProjectFallback({ pid }: { pid: number }) {
  const view = useQuery({ queryKey: qk.projectFallback(pid), queryFn: () => getProjectFallback(pid) });
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const failed = view.error ?? engines.error ?? models.error;

  return (
    <section aria-label={t("Запасная цепочка")} className="flex flex-col gap-3 border-t pt-4">
      <h3 className="m-0 text-ui font-medium">{t("Запасная цепочка")}</h3>
      <p className="m-0 text-xs text-muted-foreground">
        {t("Куда уходит задача, если движок упал, вышел, не закрыв задачу, или упёрся в лимит: звенья пробуются сверху вниз.")}
      </p>
      {failed ? (
        <ErrorState
          error={failed}
          onRetry={() => {
            void view.refetch();
            void engines.refetch();
            void models.refetch();
          }}
        />
      ) : !view.data || !engines.data || !models.data ? (
        <LoadingState rows={2} text={t("загрузка цепочки…")} />
      ) : (
        <Form
          key={pid}
          view={view.data}
          engines={engines.data.map((e) => e.name)}
          models={models.data}
          pid={pid}
        />
      )}
    </section>
  );
}
