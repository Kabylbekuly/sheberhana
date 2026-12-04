import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpIcon, FolderIcon, GitBranchIcon } from "lucide-react";
import type { DirListing } from "@sheberhana/shared";
import { listDirs, qk } from "../../api.ts";
import { IconButton, InlineError, LoadingState, TextField } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";

export function FolderPicker(props: { value: string; onChange(path: string): void; onPick(path: string): void }) {
  const { value, onChange, onPick } = props;
  // undefined — домашняя папка; иначе путь, который просим у сервиса
  const [target, setTarget] = useState<string | undefined>(undefined);
  // последний успешный список: при ошибке остаётся на экране
  const [shown, setShown] = useState<DirListing | null>(null);
  const q = useQuery({ queryKey: qk.dirs(target), queryFn: () => listDirs(target), retry: false });

  useEffect(() => {
    if (q.data) setShown(q.data);
  }, [q.data]);

  const go = (path: string) => {
    setTarget(path);
    onChange(path);
  };
  const open = () => {
    const p = value.trim();
    if (p) setTarget(p);
  };

  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-64 flex-1">
          <TextField
            label={t("Путь к папке")}
            className="font-mono text-xs"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                open();
              }
            }}
          />
        </div>
        <Button type="button" variant="outline" onClick={open} disabled={!value.trim()}>
          {t("Открыть")}
        </Button>
        <Button type="button" variant="outline" onClick={() => (shown ? go(shown.home) : setTarget(undefined))}>
          {t("Домой")}
        </Button>
        <IconButton
          label={t("Вверх")}
          variant="outline"
          icon={<ArrowUpIcon />}
          onClick={() => shown?.parent && go(shown.parent)}
          disabled={!shown?.parent}
        />
      </div>
      <InlineError error={q.isError ? q.error : null} />
      {!shown ? (
        q.isPending ? <LoadingState /> : null
      ) : (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs break-all text-muted-foreground">{shown.path}</span>
            <Button type="button" size="sm" onClick={() => onPick(shown.path)}>
              {t("Выбрать эту папку")}
            </Button>
          </div>
          {shown.entries.length === 0 ? (
            <p className="m-0 text-muted-foreground">{t("подпапок нет")}</p>
          ) : (
            <ul className="m-0 max-h-80 list-none overflow-auto rounded-lg border border-border bg-card p-0">
              {shown.entries.map((e) => (
                <li key={e.path} className="flex items-center gap-2 border-b border-border px-2 py-1 last:border-b-0">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent px-1 py-1 text-left text-ui text-foreground outline-none hover:text-primary focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    onClick={() => go(e.path)}
                  >
                    {e.git ? (
                      <GitBranchIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
                    ) : (
                      <FolderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{e.name}</span>
                  </button>
                  {e.git ? <Badge variant="outline">git</Badge> : null}
                  {e.git ? (
                    <Button type="button" variant="outline" size="sm" aria-label={t("Выбрать {name}", { name: e.name })} onClick={() => onPick(e.path)}>
                      {t("Выбрать")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {shown.truncated ? <p className="m-0 text-muted-foreground">{t("показаны первые {n} папок", { n: shown.entries.length })}</p> : null}
        </>
      )}
    </div>
  );
}
