import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Select } from "@/components/ui/select";
import { ErrorState, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getOrchestra, qk } from "../../../api.ts";
import { LinkedMarkdown } from "../../../markdown/LinkedMarkdown.tsx";
import { lastBuild } from "../detail/use-orchestra.ts";

function Text({ pid, text, empty }: { pid: number; text: string; empty: string }) {
  return text.trim() ? (
    <LinkedMarkdown pid={pid} text={text} />
  ) : (
    <p className="m-0 text-sm text-muted-foreground">{empty}</p>
  );
}

/** Одна сторона сравнения: выбор сборки и её итог (`summary`) и ТЗ (`spec`). */
function Side({
  pid,
  detail,
  side,
  value,
  onChange,
}: {
  pid: number;
  detail: OrchestraDetail;
  side: string;
  value: number;
  onChange: (n: number) => void;
}) {
  const id = detail.orchestra.id;
  const last = lastBuild(detail);
  const selectId = useId();
  const isCurrent = value === detail.build.number;
  const q = useQuery({
    queryKey: qk.orchestra(id, value === last ? undefined : value),
    queryFn: () => getOrchestra(id, value === last ? undefined : value),
    enabled: !isCurrent,
  });
  const data = isCurrent ? detail : q.data;
  const builds = [...detail.builds].sort((a, b) => b.number - a.number);

  return (
    <section data-part="compare-side" data-build={value} aria-label={t("{side}: сборка {n}", { side, n: value })} className="flex min-w-0 flex-col gap-2">
      <label htmlFor={selectId} className="text-xs font-medium">
        {side}
      </label>
      <Select
        id={selectId}
        size="sm"
        value={String(value)}
        onValueChange={(v) => onChange(Number(v))}
        options={builds.map((b) => ({
          value: String(b.number),
          label: b.number === last ? t("Сборка {n} (последняя)", { n: b.number }) : t("Сборка {n}", { n: b.number }),
        }))}
      />
      {data ? (
        <>
          <h3 className="m-0 text-xs font-semibold">{t("Итог")}</h3>
          <div data-part="compare-summary">
            <Text pid={pid} text={data.build.summary} empty={t("Итога нет.")} />
          </div>
          <h3 className="m-0 text-xs font-semibold">{t("ТЗ")}</h3>
          <div data-part="compare-spec">
            <Text pid={pid} text={data.build.spec} empty={t("ТЗ нет.")} />
          </div>
        </>
      ) : q.isError ? (
        <ErrorState error={q.error} title={t("Сборка не загрузилась")} onRetry={() => void q.refetch()} />
      ) : (
        <LoadingState text={t("загружаю сборку…")} />
      )}
    </section>
  );
}

/** Сравнение итогов двух сборок рядом; по умолчанию — предпоследняя и последняя. Одна сборка — сравнивать нечего. */
export function BuildCompare({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const numbers = detail.builds.map((b) => b.number).sort((a, b) => a - b);
  const last = lastBuild(detail);
  const [left, setLeft] = useState(numbers.length >= 2 ? numbers[numbers.length - 2]! : last);
  const [right, setRight] = useState(last);

  return (
    <section data-part="compare" aria-labelledby="summary-compare-title" className="flex flex-col gap-3">
      <h2 id="summary-compare-title" className="m-0 text-sm font-semibold">
        {t("Сравнить сборки")}
      </h2>
      {numbers.length < 2 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Сборка одна — сравнивать пока не с чем.")}</p>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Side pid={pid} detail={detail} side={t("Слева")} value={left} onChange={setLeft} />
          <Side pid={pid} detail={detail} side={t("Справа")} value={right} onChange={setRight} />
        </div>
      )}
    </section>
  );
}
