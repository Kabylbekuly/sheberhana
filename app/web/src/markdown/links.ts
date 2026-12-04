import { kbAgentName, kbTitleKey, parseKbLinks } from "@sheberhana/shared";
import type { KbLinkRef, TaskStatus } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Известные цели ссылок проекта: страницы, задачи, агенты. */
export interface LinkTargets {
  pid: number;
  pages: readonly { id: number; title: string }[];
  tasks?: readonly { id: string; status: TaskStatus }[];
  agents?: readonly { id: number; name: string }[];
}

/** Во что превращается одна ссылка `[[...]]`. `href` есть всегда: у пустой страницы — адрес создания. */
export interface ResolvedLink {
  ref: KbLinkRef;
  text: string;
  href: string | null;
  missing: boolean;
  status: TaskStatus | null;
}

/** Разрешатель ссылок для `Markdown`. */
export type LinkResolver = (ref: KbLinkRef) => ResolvedLink;

const enc = encodeURIComponent;

export function newPageHref(pid: number, title: string): string {
  return `/p/${pid}/kb/new?title=${enc(title)}`;
}

/** Разрешатель по известным целям. Задачи и агенты, которых нет в списках, — пустые ссылки. */
export function makeResolver(t: LinkTargets): LinkResolver {
  const pages = new Map<string, number>();
  for (const p of t.pages) {
    const k = kbTitleKey(p.title);
    if (!pages.has(k)) pages.set(k, p.id);
  }
  const tasks = new Map((t.tasks ?? []).map((x) => [x.id, x.status] as const));
  const agents = new Map((t.agents ?? []).map((a) => [kbTitleKey(a.name), a.id] as const));
  return (ref) => {
    if (ref.kind === "task") {
      const status = tasks.get(ref.target);
      return {
        ref,
        text: ref.label ?? ref.target,
        href: status === undefined ? null : `/p/${t.pid}/tasks/${enc(ref.target)}`,
        missing: status === undefined,
        status: status ?? null,
      };
    }
    if (ref.kind === "agent") {
      const id = agents.get(kbTitleKey(kbAgentName(ref.target)));
      return {
        ref,
        text: ref.label ?? ref.target,
        href: id === undefined ? null : `/agents/${id}`,
        missing: id === undefined,
        status: null,
      };
    }
    const id = pages.get(kbTitleKey(ref.target));
    return {
      ref,
      text: ref.label ?? ref.target,
      href: id === undefined ? newPageHref(t.pid, ref.target) : `/p/${t.pid}/kb/${id}`,
      missing: id === undefined,
      status: null,
    };
  };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Подставляет вместо `[[...]]` готовый HTML-якорь; код не трогается (`parseKbLinks` его пропускает). */
export function applyLinks(text: string, resolve: LinkResolver): string {
  const refs = parseKbLinks(text);
  let out = "";
  let at = 0;
  for (const ref of refs) {
    const r = resolve(ref);
    out += text.slice(at, ref.start);
    at = ref.end;
    const cls = `kb-link kb-link-${ref.kind}${r.missing ? " kb-link-missing" : ""}`;
    const dot = r.status
      ? `<span class="kb-link-status" data-status="${esc(r.status)}" style="background:var(--color-status-${esc(r.status)})"></span>`
      : "";
    const title = r.missing
      ? ref.kind === "page"
        ? esc(t("Страницы пока нет — нажмите, чтобы создать"))
        : esc(t("Не найдено"))
      : "";
    const attrs = `class="${cls}" data-kind="${ref.kind}"${r.missing ? ' data-missing="1"' : ""}${title ? ` title="${title}"` : ""}`;
    out += r.href
      ? `<a ${attrs} href="${esc(r.href)}">${dot}${esc(r.text)}</a>`
      : `<span ${attrs}>${dot}${esc(r.text)}</span>`;
  }
  return out + text.slice(at);
}
