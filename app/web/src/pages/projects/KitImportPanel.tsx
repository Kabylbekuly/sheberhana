import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { KitImportResult } from "@sheberhana/shared";
import { importKit, qk } from "../../api.ts";
import { InlineError, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

/** Сводка переноса задач kit: сколько перенесено и что пропущено с причинами. */
export function KitImportSummary({ result }: { result: KitImportResult }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
      <p className="m-0 font-medium">
        Перенесено задач: {result.imported.length}
        {result.skipped.length ? `, пропущено: ${result.skipped.length}` : ""}
      </p>
      {result.skipped.length ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
          {result.skipped.map((s) => (
            <li key={s.file}>
              <span className="font-mono break-all">{s.file}</span> <span className="text-muted-foreground">— {s.reason}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function KitImportPanel({ pid }: { pid: number }) {
  const client = useQueryClient();
  const run = useMutation({
    mutationFn: () => importKit(pid),
    onSuccess: async (r) => {
      await client.invalidateQueries({ queryKey: qk.tasks(pid) });
      notifyOk(`Перенесено задач: ${r.imported.length}`);
    },
  });
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={run.isPending} onClick={() => run.mutate()}>
          {run.isPending ? <Spinner /> : null}
          Перенести задачи из доски kit
        </Button>
        <span className="text-xs text-muted-foreground">уже перенесённые задачи пропускаются, файлы kit не меняются</span>
      </div>
      <InlineError error={run.isError ? run.error : null} />
      {run.data ? <KitImportSummary result={run.data} /> : null}
    </div>
  );
}
