import { Link, useParams, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";

import { ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { t } from "@/i18n";
import { getOrchestra, orchestrasKeys } from "../../api/orchestras.ts";

const isId = (s: string | undefined): s is string => s !== undefined && /^[1-9]\d{0,14}$/.test(s);

/** Номер сборки из `?build=`: только положительное целое, иначе — последняя. */
const buildOf = (s: string | null): number | undefined => (s !== null && /^[1-9]\d{0,8}$/.test(s) ? Number(s) : undefined);

/** Оригинал идеи только для чтения: цель, сообщения выбранной сборки, итог. Ничего не отправляет. */
export function IdeaSourcePage() {
  const params = useParams();
  const [search] = useSearchParams();
  const validIds = isId(params.pid) && isId(params.id);
  const pid = validIds ? Number(params.pid) : 0;
  const id = validIds ? Number(params.id) : 0;
  const build = buildOf(search.get("build"));

  const q = useQuery({
    queryKey: orchestrasKeys.orchestra(id, build),
    enabled: validIds,
    retry: false,
    queryFn: () => getOrchestra(id, build),
  });

  const back = validIds ? (
    <Link data-part="idea-source-back" className="text-sm underline" to={`/p/${pid}/chats/${id}`}>
      {t("К перенесённому чату")}
    </Link>
  ) : null;

  const missing = (
    <div data-part="idea-source-missing">
      <ErrorState error={new Error(t("Исходная идея не найдена"))} title={t("Источник недоступен")} />
      {back}
    </div>
  );

  let body;
  if (!validIds) body = missing;
  else if (q.isPending) body = <LoadingState />;
  else if (q.isError) {
    body = (
      <div>
        <ErrorState error={q.error} />
        {back}
      </div>
    );
  } else {
    const d = q.data;
    // чужой проект или не идея — как будто источника нет
    if (d.orchestra.project_id !== pid || d.orchestra.kind !== "idea") body = missing;
    else {
      body = (
        <article data-part="idea-source" className="flex flex-col gap-4 p-4">
          <p data-part="idea-source-goal" className="whitespace-pre-wrap text-sm">
            {d.orchestra.goal}
          </p>
          {d.builds.length > 1 ? (
            <nav data-part="idea-source-builds" aria-label={t("Сборки")} className="flex flex-wrap gap-2 text-sm">
              {d.builds.map((b) => (
                <Link
                  key={b.number}
                  to={`?build=${b.number}`}
                  aria-current={b.number === d.build.number ? "page" : undefined}
                  className={b.number === d.build.number ? "font-medium underline" : "text-muted-foreground"}
                >
                  {t("Сборка {n}", { n: b.number })}
                </Link>
              ))}
            </nav>
          ) : null}
          <ol data-part="idea-source-messages" className="flex flex-col gap-2">
            {d.messages.map((m) => (
              <li key={m.id} data-author={m.author} className="rounded-md border border-border p-2 text-sm">
                <span className="text-xs text-muted-foreground">{m.author}</span>
                <p className="whitespace-pre-wrap">{m.text}</p>
              </li>
            ))}
          </ol>
          {d.orchestra.report.trim() !== "" ? (
            <section data-part="idea-source-report">
              <h2 className="text-sm font-medium">{t("Итог")}</h2>
              <p className="whitespace-pre-wrap text-sm">{d.orchestra.report}</p>
            </section>
          ) : null}
          {back}
        </article>
      );
    }
  }

  return (
    <Page>
      <PageHeader title={t("Исходная идея")} />
      {body}
    </Page>
  );
}
