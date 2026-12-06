import { KB_PAGE_KIND_LABEL } from "@sheberhana/shared";
import type { KbPageKind } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";

/** Адрес базы знаний проекта. */
export function kbUrl(pid: number): string {
  return `/p/${pid}/kb`;
}

/** Адрес страницы базы знаний. */
export function kbPageUrl(pid: number, id: number): string {
  return `/p/${pid}/kb/${id}`;
}

/** Адрес правки страницы. */
export function kbEditUrl(pid: number, id: number): string {
  return `/p/${pid}/kb/${id}/edit`;
}

/** Адрес новой страницы; `parent` — под какой страницей создавать. */
export function kbNewUrl(pid: number, parent?: number): string {
  return `/p/${pid}/kb/new${parent === undefined ? "" : `?parent=${parent}`}`;
}

/** Адрес истории страницы. */
export function kbHistoryUrl(pid: number, id: number): string {
  return `/p/${pid}/kb/${id}/history`;
}

/** Адрес корзины базы знаний. */
export function kbTrashUrl(pid: number): string {
  return `/p/${pid}/kb/trash`;
}

/** Адрес списка вопросов владельцу. */
export function kbQuestionsUrl(pid: number): string {
  return `/p/${pid}/kb/questions`;
}

const ROLE_LABEL: Record<string, string> = {
  architect: t("архитектор"),
  backend: t("бэкенд"),
  frontend: t("фронтенд"),
  devops: t("девопс"),
  cto: t("техлид"),
  writer: t("писатель"),
  lead: "lead",
};

/** Подпись роли-владельца страницы; неизвестный ключ показывается как есть. */
export function kbRoleLabel(role: string): string {
  return Object.hasOwn(ROLE_LABEL, role) ? ROLE_LABEL[role]! : role;
}

/** Значок роли, которая ведёт страницу. */
export function KbRoleBadge({ role }: { role: string }) {
  return (
    <Badge variant="outline" data-role={role} title={t("Ведёт роль: {role}", { role: kbRoleLabel(role) })} className="text-muted-foreground">
      {kbRoleLabel(role)}
    </Badge>
  );
}

/** Пометка «устарела»: источники страницы изменила задача, а страницу — нет. */
export function KbStaleBadge({ by }: { by: string }) {
  return (
    <Badge variant="outline" data-stale={by} title={t("Источники изменила задача {id}", { id: by })} className="border-warning text-warning">
      {t("устарела")}
    </Badge>
  );
}

/** Значок вида страницы: подпись из `KB_PAGE_KIND_LABEL`. */
export function KbKindBadge({ kind }: { kind: KbPageKind }) {
  return (
    <Badge variant="secondary" data-kind={kind} className="text-muted-foreground">
      {t(KB_PAGE_KIND_LABEL[kind])}
    </Badge>
  );
}
