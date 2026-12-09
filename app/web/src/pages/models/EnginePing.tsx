import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { engineProvider, type EngineInfo, type EnginePingResult, type Model } from "@sheberhana/shared";
import { t } from "@/i18n";
import { pingEngine } from "../../api.ts";
import { duration, money, tokens } from "../../format.ts";
import { Disclosure, InlineError, SelectField, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export function pingParts(r: EnginePingResult): string[] {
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

/** Проверка подключения движка: кнопка, необязательный выбор модели по раскрытию и результат. */
export function EnginePing({ engine, models }: { engine: EngineInfo; models: Model[] }) {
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
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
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
        {engine.installed ? (
          <Disclosure title={t("Модель")}>
            <SelectField
              label={<span className="sr-only">{t("Модель для {engine}", { engine: engine.name })}</span>}
              value={model}
              onValueChange={(v) => setModel(v)}
              options={options}
            />
          </Disclosure>
        ) : null}
      </div>
      {ping.isError ? <InlineError error={ping.error} /> : null}
      {ping.data ? <PingResult r={ping.data} /> : null}
    </div>
  );
}
