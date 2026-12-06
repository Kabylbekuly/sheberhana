import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { engineProvider, type EngineInfo, type EnginePingResult, type Model } from "@sheberhana/shared";
import { t } from "@/i18n";
import { listEngines, listModels, pingEngine, qk } from "../../api.ts";
import { duration, money, tokens } from "../../format.ts";
import { EmptyState, ErrorState, InlineError, LoadingState, Page, PageHeader, SelectField, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { MemoryReserve } from "./MemoryReserve.tsx";
import { RunLimits } from "./RunLimits.tsx";
import { Reliability } from "./Reliability.tsx";

function pingParts(r: EnginePingResult): string[] {
  const parts = [duration(r.seconds)];
  if (r.usage) {
    const u = r.usage;
    parts.push(tokens(u.input + u.output + u.cache_read + u.cache_write), money(u.cost_usd));
  }
  return parts;
}

function PingResult({ r }: { r: EnginePingResult }) {
  if (!r.ok) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="destructive">{t("не отвечает")}</Badge>
        <span className="break-words text-destructive">{r.message}</span>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge className="bg-success text-success-foreground">{t("отвечает")}</Badge>
      <span className="font-mono text-xs text-muted-foreground">{pingParts(r).join(" · ")}</span>
    </div>
  );
}

function EngineRow({ engine, models }: { engine: EngineInfo; models: Model[] }) {
  const [model, setModel] = useState("");
  const ping = useMutation({
    mutationFn: () => pingEngine(engine.name, model ? { model } : {}),
    onSuccess: (r) => {
      if (r.ok) notifyOk(`${engine.name} ${[t("отвечает"), ...pingParts(r)].join(" · ")}`);
      else notifyError(t("{engine} не отвечает: {message}", { engine: engine.name, message: r.message }));
    },
    onError: (e) => notifyError(e, t("{engine}: проверка не удалась", { engine: engine.name })),
  });
  const provider = engineProvider(engine.name);
  const options = [
    { value: "", label: t("по умолчанию движка") },
    ...models.filter((m) => m.provider === provider).map((m) => ({ value: m.model_id, label: m.model_id })),
  ];
  return (
    <TableRow>
      <TableCell className="align-top font-mono font-medium">{engine.name}</TableCell>
      <TableCell className="whitespace-normal align-top">
        <div className="flex flex-wrap items-center gap-2">
          {engine.installed ? (
            <>
              <Badge className="bg-success text-success-foreground">{t("установлен")}</Badge>
              {engine.version ? <span className="font-mono text-xs text-muted-foreground">{engine.version}</span> : null}
            </>
          ) : (
            <>
              <Badge variant="outline" className="border-warning text-warning">
                {t("не установлен")}
              </Badge>
              {engine.message ? <span className="break-words text-muted-foreground">{engine.message}</span> : null}
            </>
          )}
        </div>
      </TableCell>
      <TableCell className="align-top">
        <SelectField
          label={<span className="sr-only">{t("Модель для {engine}", { engine: engine.name })}</span>}
          value={model}
          onValueChange={(v) => setModel(v)}
          options={options}
        />
      </TableCell>
      <TableCell className="align-top">
        <Button
          variant="outline"
          size="sm"
          disabled={!engine.installed || ping.isPending}
          aria-busy={ping.isPending || undefined}
          title={engine.installed ? undefined : t("движок не установлен")}
          onClick={() => ping.mutate()}
        >
          {ping.isPending ? <Spinner aria-hidden="true" /> : null}
          {t("Проверить подключение")}
        </Button>
      </TableCell>
      <TableCell className="whitespace-normal align-top">
        {ping.isError ? <InlineError error={ping.error} /> : null}
        {ping.data ? <PingResult r={ping.data} /> : null}
      </TableCell>
    </TableRow>
  );
}

export function EnginesPage() {
  const engines = useQuery({ queryKey: qk.engines(), queryFn: listEngines });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });

  return (
    <Page header={<PageHeader actions={<Link to="/models">{t("Каталог моделей")}</Link>} />}>
      <p className="m-0 text-muted-foreground">{t("Проверка идёт до 2 минут и тратит немного токенов.")}</p>
      {engines.isPending ? (
        <LoadingState />
      ) : engines.isError ? (
        <ErrorState error={engines.error} onRetry={() => void engines.refetch()} />
      ) : engines.data.length === 0 ? (
        <EmptyState title={t("у сервиса нет движков")} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Движок")}</TableHead>
              <TableHead>{t("Состояние")}</TableHead>
              <TableHead>{t("Модель")}</TableHead>
              <TableHead>{t("Проверка")}</TableHead>
              <TableHead>{t("Результат")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {engines.data.map((e) => (
              <EngineRow key={e.name} engine={e} models={models.data ?? []} />
            ))}
          </TableBody>
        </Table>
      )}
      <MemoryReserve />
      <RunLimits />
      <Reliability />
    </Page>
  );
}
