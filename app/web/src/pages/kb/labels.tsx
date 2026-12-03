import { KB_PAGE_KIND_LABEL } from "@sheberhana/shared";
import type { KbPageKind } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";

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
  architect: "архитектор",
  backend: "бэкенд",
  frontend: "фронтенд",
  devops: "девопс",
  cto: "техлид",
  writer: "писатель",
  lead: "lead",
};

/** Подпись роли-владельца страницы; неизвестный ключ показывается как есть. */
export function kbRoleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role;
}

/** Значок роли, которая ведёт страницу. */
export function KbRoleBadge({ role }: { role: string }) {
  return (
    <Badge variant="outline" data-role={role} title={`Ведёт роль: ${kbRoleLabel(role)}`} className="text-muted-foreground">
      {kbRoleLabel(role)}
    </Badge>
  );
}

/** Пометка «устарела»: источники страницы изменила задача, а страницу — нет. */
export function KbStaleBadge({ by }: { by: string }) {
  return (
    <Badge variant="outline" data-stale={by} title={`Источники изменила задача ${by}`} className="border-warning text-warning">
      устарела
    </Badge>
  );
}

/** Значок вида страницы: подпись из `KB_PAGE_KIND_LABEL`. */
export function KbKindBadge({ kind }: { kind: KbPageKind }) {
  return (
    <Badge variant="secondary" data-kind={kind} className="text-muted-foreground">
      {KB_PAGE_KIND_LABEL[kind]}
    </Badge>
  );
}
