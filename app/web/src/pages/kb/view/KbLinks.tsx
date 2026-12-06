import { Fragment } from "react";
import { Link } from "react-router";
import type { KbBacklink, KbLinkOut } from "@sheberhana/shared";

import { StatusBadge } from "@/components/app";
import { t } from "@/i18n";
import { newPageHref } from "../../../markdown/links.ts";
import { kbPageUrl } from "../labels.tsx";

const LINK = "text-foreground! underline-offset-2 hover:underline";

/** Строка контекста, где `[[ссылки]]` подсвечены. */
export function HighlightedContext({ text }: { text: string }) {
  const parts = text.split(/(\[\[[^[\]\n]+?\]\])/);
  return (
    <>
      {parts.map((s, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-sm bg-primary/20 px-0.5 text-foreground">
            {s}
          </mark>
        ) : (
          <Fragment key={i}>{s}</Fragment>
        ),
      )}
    </>
  );
}

function backHref(pid: number, b: KbBacklink): string {
  return b.from_kind === "page" ? kbPageUrl(pid, Number(b.from_id)) : `/p/${pid}/tasks/${encodeURIComponent(b.from_id)}`;
}

/** «Ссылаются сюда»: страницы и задачи со строкой контекста. */
export function Backlinks({ pid, items }: { pid: number; items: readonly KbBacklink[] }) {
  return (
    <section aria-labelledby="kb-backlinks-h" data-part="backlinks" className="flex flex-col gap-2 border-t border-border pt-3">
      <h2 id="kb-backlinks-h" className="m-0 text-sm font-medium">
        {t("Ссылаются сюда")} <span className="font-mono text-xs text-muted-foreground">{items.length}</span>
      </h2>
      {items.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Сюда пока никто не ссылается")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {items.map((b) => (
            <li key={`${b.from_kind}:${b.from_id}`} data-from={`${b.from_kind}:${b.from_id}`} className="flex flex-col gap-0.5">
              <span className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-xs text-muted-foreground">{b.from_kind === "page" ? t("страница") : t("задача")}</span>
                <Link to={backHref(pid, b)} className={LINK}>
                  {b.title}
                </Link>
                {b.status ? <StatusBadge status={b.status} /> : null}
              </span>
              {b.context ? (
                <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  <HighlightedContext text={b.context} />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function outHref(pid: number, l: KbLinkOut): string | null {
  if (l.to_id === null) return l.kind === "page" ? newPageHref(pid, l.target) : null;
  if (l.kind === "page") return kbPageUrl(pid, Number(l.to_id));
  if (l.kind === "task") return `/p/${pid}/tasks/${encodeURIComponent(l.to_id)}`;
  return `/agents/${l.to_id}`;
}

/** «Ссылки отсюда»: свёрнутый список исходящих ссылок. */
export function OutLinks({ pid, items, label = t("Ссылки отсюда") }: { pid: number; items: readonly KbLinkOut[]; label?: string }) {
  if (items.length === 0) return null;
  return (
    <details data-part="outlinks" className="text-sm">
      <summary className="cursor-pointer font-medium">
        {label} <span className="font-mono text-xs text-muted-foreground">{items.length}</span>
      </summary>
      <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
        {items.map((l, i) => {
          const href = outHref(pid, l);
          const text = l.title ?? l.target;
          const missing = l.to_id === null;
          return (
            <li key={`${l.kind}:${l.target}:${i}`} className="flex flex-wrap items-center gap-2">
              {href ? (
                <Link to={href} className={missing ? `${LINK} text-muted-foreground! underline decoration-dashed` : LINK}>
                  {text}
                </Link>
              ) : (
                <span className="text-muted-foreground">{text}</span>
              )}
              {l.status ? <StatusBadge status={l.status} /> : null}
              {l.subtitle ? <span className="text-xs text-muted-foreground">{l.subtitle}</span> : null}
              {missing ? (
                <span className="text-xs text-muted-foreground">{l.kind === "page" ? t("пусто — создать") : t("не найдено")}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
