import { useState } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { AttentionItem } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineError, errorText } from "@/components/app";
import { t } from "@/i18n";
import { ago } from "../../../format.ts";
import { request, qk } from "../../../api.ts";
import { ATTENTION_KIND_LABEL, projectUrl } from "../labels.tsx";

const ANY = { parse: (data: unknown): unknown => data };

/**
 * «CLI устарел»: команда обновления и кнопка «Обновить» (POST /api/engines/:name/update-cli).
 * Отказ сервера (например, «на движке идут запуски») показывается текстом; после успеха список пунктов обновляется.
 */
export function CliUpdateButton({ item }: { item: AttentionItem }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const engine = item.engine ?? "";

  const update = async () => {
    setBusy(true);
    setError(null);
    try {
      await request(ANY, "POST", `/api/engines/${encodeURIComponent(engine)}/update-cli`);
      setDone(true);
      await client.invalidateQueries({ queryKey: qk.attention() });
      await client.invalidateQueries({ queryKey: qk.engines() });
    } catch (e) {
      setError(errorText(e) ?? t("неизвестная ошибка"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li data-kind={item.kind} className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 last:border-b-0">
      <div className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="secondary">{t(ATTENTION_KIND_LABEL.cli_outdated)}</Badge>
        <Link to={projectUrl(item.project_id)} className="shrink-0 text-muted-foreground">
          {item.project_name}
        </Link>
        <span className="ml-auto whitespace-nowrap">{ago(item.time)}</span>
      </div>
      <p className="m-0 break-words text-ui text-foreground">
        {engine ? `${engine}: ` : ""}
        {item.cli_installed ?? "?"} → {t("нужна ≥")} {item.cli_required ?? "?"}
      </p>
      {item.cli_update_command ? <code className="break-all font-mono text-xs">{item.cli_update_command}</code> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="h-auto min-h-11 sm:h-8 sm:min-h-8" disabled={busy || done || !engine} onClick={() => void update()}>
          {busy ? t("Обновляю…") : t("Обновить")}
        </Button>
        {done ? <span className="text-xs text-success">{t("Обновлено")}</span> : null}
      </div>
      {error ? <InlineError error={error} /> : null}
    </li>
  );
}
