import { useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpenIcon, FileTextIcon, InboxIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, isMac, notifyOk } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { createWorkDoc, listDocEntries, qk } from "../../../api.ts";
import { useCanWrite, useViewer } from "../../../auth/viewer.ts";
import { ago } from "../../../format.ts";
import { kbTrashUrl } from "../../kb/labels.tsx";
import { DeleteEntryDialog, type DeleteTarget } from "./DeleteEntryDialog.tsx";
import { docTasksLabel, docUrl, entryUrl, entryViewLabel, isInboxDoc, orderEntries } from "./labels.ts";

/**
 * Документы проекта: сверху — что с ними делать и строка «новый документ» (название и Enter),
 * ниже — карточки на всю ширину: название, начало текста, когда менялся и задачи из его абзацев.
 * «Входящие» всегда первые.
 */
export function DocsPage() {
  const pid = Number(useParams().pid);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const canWrite = useCanWrite(pid);
  const viewer = useViewer();
  const isOwner = viewer.kind === "owner";
  const [title, setTitle] = useState("");
  const [toDelete, setToDelete] = useState<DeleteTarget | null>(null);

  const docs = useQuery({
    queryKey: qk.docEntries(pid),
    queryFn: () => listDocEntries(pid),
  });

  const ordered = useMemo(() => (docs.data ? orderEntries(docs.data) : []), [docs.data]);

  const create = useMutation({
    mutationFn: (name: string) => createWorkDoc(pid, { title: name }),
    onSuccess: (doc) => {
      qc.setQueryData(qk.workDoc(pid, doc.id), doc);
      void qc.invalidateQueries({ queryKey: qk.workDocs(pid) });
      setTitle("");
      notifyOk(t("Создан документ «{title}»", { title: doc.title }));
      navigate(docUrl(pid, doc.id));
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = title.trim();
    if (name === "" || create.isPending) return;
    create.mutate(name);
  };

  const shortcut = isMac() ? "⌘K" : "Ctrl+K";

  return (
    <Page header={<PageHeader />}>
      <div className="flex w-full flex-col gap-4">
        <p data-part="docs-hint" className="m-0 text-sm text-muted-foreground">
          {tNodes(
            "Пишите текст как в заметках. Поставьте курсор в абзац и нажмите {shortcut} — техлид предложит из него задачу, и она появится на доске.",
            { shortcut: <Kbd key="shortcut">{shortcut}</Kbd> },
          )}
        </p>

        {canWrite ? (
          <form onSubmit={submit} aria-label={t("Новый документ")} className="flex w-full flex-col gap-1.5">
            <div className="flex gap-2">
              <Input
                aria-label={t("Название нового документа")}
                placeholder={t("Новый документ: напишите название и нажмите Enter")}
                value={title}
                maxLength={200}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (create.isError) create.reset();
                }}
                disabled={create.isPending}
                className="h-10 flex-1"
              />
              <Button type="submit" size="sm" className="h-10" disabled={title.trim() === "" || create.isPending} aria-busy={create.isPending || undefined}>
                <PlusIcon className="size-4" aria-hidden="true" />
                {t("Новый документ")}
              </Button>
            </div>
            {create.isError ? (
              <p role="alert" className="m-0 text-xs text-destructive">
                {t("Документ не создан: {error}", {
                  error: create.error instanceof Error ? create.error.message : String(create.error),
                })}
              </p>
            ) : null}
          </form>
        ) : null}

        <div className="flex justify-end">
          <Link to={kbTrashUrl(pid)} className="text-sm text-muted-foreground">
            {t("Корзина")}
          </Link>
        </div>

        {docs.isError ? (
          <ErrorState error={docs.error} title={t("Не удалось загрузить документы")} onRetry={() => void docs.refetch()} />
        ) : docs.isPending ? (
          <LoadingState text={t("Загрузка документов…")} />
        ) : ordered.length === 0 ? (
          <EmptyState
            className="rounded-md border border-dashed border-border"
            title={t("Документов пока нет")}
            description={
              canWrite
                ? t("Напишите название в строке выше — документ откроется, и можно писать.")
                : t("В этом проекте ещё нет документов.")
            }
          />
        ) : (
          <ul aria-label={t("Документы")} className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(20rem,1fr))] gap-3 p-0">
            {ordered.map((doc) => {
              const inbox = doc.view === "doc" && isInboxDoc(doc);
              const Icon = inbox ? InboxIcon : doc.view === "page" ? BookOpenIcon : FileTextIcon;
              const tasks = docTasksLabel(doc.tasks);
              return (
                <li
                  key={doc.id}
                  data-doc-id={doc.id}
                  data-view={doc.view}
                  data-inbox={inbox ? "true" : undefined}
                  className="relative flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3 text-card-foreground shadow-xs hover:border-muted-foreground/40 hover:shadow-sm focus-within:border-ring motion-safe:transition-[border-color,box-shadow]"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    {/* вся карточка — ссылка на документ: растянутая ссылка поверх карточки */}
                    <Link
                      to={entryUrl(pid, doc, isOwner)}
                      className="font-medium break-words text-foreground! no-underline after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:outline-none"
                    >
                      {doc.title}
                    </Link>
                    {isOwner ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="relative z-10 -my-1 ml-auto h-7 shrink-0 px-2 text-xs text-muted-foreground"
                        aria-label={t("В корзину: {title}", { title: doc.title })}
                        onClick={() => setToDelete({ id: doc.id, title: doc.title, view: doc.view })}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                        {t("В корзину")}
                      </Button>
                    ) : null}
                  </div>
                  <p data-part="view" className="m-0 w-fit rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                    {entryViewLabel(doc)}
                  </p>
                  {doc.excerpt ? (
                    <p data-part="excerpt" className="m-0 text-sm break-words text-muted-foreground">
                      {doc.excerpt}
                    </p>
                  ) : (
                    <p data-part="excerpt" className="m-0 text-sm text-muted-foreground/70 italic">
                      {t("пока пусто")}
                    </p>
                  )}
                  <p className="m-0 mt-auto flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                    <span>
                      {tNodes("изменён {time}", {
                        time: <time key="time" dateTime={doc.updated} title={doc.updated}>{ago(doc.updated)}</time>,
                      })}
                    </span>
                    {tasks ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span data-part="doc-tasks" className="text-foreground">
                          {tasks}
                        </span>
                      </>
                    ) : null}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <DeleteEntryDialog pid={pid} target={toDelete} onClose={() => setToDelete(null)} />
    </Page>
  );
}
