import { KB_PAGE_KIND_LABEL, WORK_DOC_INBOX_TITLE } from "@sheberhana/shared";
import type { DocEntry, WorkDoc, WorkDocListItem } from "@sheberhana/shared";
import { kbEditUrl, kbPageUrl } from "../../kb/labels.tsx";

export const docsUrl = (pid: number) => `/p/${pid}/docs`;
export const docUrl = (pid: number, id: number) => `/p/${pid}/docs/${id}`;

export function isInboxDoc(doc: Pick<WorkDocListItem, "title">): boolean {
  return doc.title === WORK_DOC_INBOX_TITLE;
}

/** Список документов: «Входящие» всегда первым, остальные — в порядке ответа сервиса. */
export function orderDocs(docs: readonly WorkDocListItem[]): WorkDocListItem[] {
  const inbox: WorkDocListItem[] = [];
  const rest: WorkDocListItem[] = [];
  for (const d of docs) {
    if (isInboxDoc(d)) inbox.push(d);
    else rest.push(d);
  }
  return [...inbox, ...rest];
}

/** Куда ведёт запись: документ — в свой редактор; страница БЗ — в редактор (владелец) или просмотр (человек). */
export function entryUrl(pid: number, entry: Pick<DocEntry, "id" | "view">, isOwner: boolean): string {
  if (entry.view === "doc") return docUrl(pid, entry.id);
  return isOwner ? kbEditUrl(pid, entry.id) : kbPageUrl(pid, entry.id);
}

/** Вид записи: «Документ» или «База знаний · <вид страницы>». */
export function entryViewLabel(entry: Pick<DocEntry, "view" | "kind">): string {
  if (entry.view === "doc") return "Документ";
  const kind = Object.hasOwn(KB_PAGE_KIND_LABEL, entry.kind) ? KB_PAGE_KIND_LABEL[entry.kind] : entry.kind;
  return `База знаний · ${kind}`;
}

/** «Входящие» первыми, дальше по `updated` от новых (при равенстве — больший id). */
export function orderEntries(entries: readonly DocEntry[]): DocEntry[] {
  const inbox: DocEntry[] = [];
  const rest: DocEntry[] = [];
  for (const e of entries) {
    if (e.view === "doc" && isInboxDoc(e)) inbox.push(e);
    else rest.push(e);
  }
  rest.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : b.id - a.id));
  return [...inbox, ...rest];
}

export function docAuthorLabel(doc: Pick<WorkDoc, "updated_by" | "updated_by_name">): string {
  const name = doc.updated_by_name.trim();
  if (name) return name;
  return doc.updated_by === "owner" ? "владелец" : doc.updated_by;
}

function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const dd = n % 100;
  if (d === 1 && dd !== 11) return one;
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return few;
  return many;
}

export function docLinksLabel(count: number): string {
  if (count <= 0) return "нет меток";
  return `${count} ${plural(count, "метка", "метки", "меток")}`;
}

/** Задачи из абзацев документа одной строкой: «задач из текста: 3 · в работе 1 · готово 2»; задач нет — пустая строка. */
export function docTasksLabel(tasks: Pick<WorkDocListItem, "tasks">["tasks"]): string {
  if (tasks.total <= 0) return "";
  const parts = [`задач из текста: ${tasks.total}`];
  if (tasks.work > 0) parts.push(`в работе ${tasks.work}`);
  if (tasks.done > 0) parts.push(`готово ${tasks.done}`);
  return parts.join(" · ");
}
