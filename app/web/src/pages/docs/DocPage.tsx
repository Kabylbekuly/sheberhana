import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { Trash2Icon } from "lucide-react";

import { ErrorState, LoadingState, Page, PageHeader, isMac } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { t } from "@/i18n";
import { isPerson, useViewer } from "../../auth/viewer.ts";
import { useDiscussInChat } from "./discuss/useDiscussInChat.ts";
import { useParaFocus } from "./discuss/useParaFocus.ts";
import { DeleteEntryDialog, type DeleteTarget } from "./list/DeleteEntryDialog.tsx";
import { docsUrl } from "./list/labels.ts";
import { DocContextMenu } from "./context/DocContextMenu.tsx";
import { DocHint } from "./hints/DocHint.tsx";
import { DocEditor } from "./editor/DocEditor.tsx";
import { useDocEditor } from "./editor/useDocEditor.ts";
import { DocDetached, DocMargin } from "./margin/DocMargin.tsx";
import { useDocMargin } from "./margin/useDocMargin.ts";
import { SuggestPanel } from "./suggest/SuggestPanel.tsx";
import { locatePara, useSuggest, type SuggestEntry } from "./suggest/useSuggest.ts";

/**
 * Страница рабочего документа: шапка с именем документа, редактор на всю высоту, поля справа с метками
 * задач напротив абзацев (на узком экране — под текстом), «Отвязанные» под текстом и панель ⌘K снизу
 * (SPR-54-WEB-DOC_SUGGEST).
 */
export function DocPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const docId = Number(params.doc);
  const validId = Number.isInteger(pid) && pid > 0 && Number.isInteger(docId) && docId > 0;

  const navigate = useNavigate();
  const viewer = useViewer();
  const isOwner = viewer.kind === "owner";
  const [toDelete, setToDelete] = useState<DeleteTarget | null>(null);

  const editor = useDocEditor(pid, docId);
  const margin = useDocMargin(pid, docId, editor);
  const suggest = useSuggest(pid, docId, editor);
  useParaFocus(editor);
  // «Обсудить в чате»: чаты только владельцу — человеку со своим входом пункта и кнопки нет.
  const canDiscuss = !isPerson(viewer);
  const chat = useDiscussInChat(pid, docId, editor.doc?.title ?? "");
  const discussEntry = (entry: SuggestEntry) => {
    // Пока техлид думал, выше могли дописать абзацы — номер ищем по тексту абзаца, как при выборе варианта.
    chat.discuss({ para: locatePara(editor.text, entry), text: entry.paraText });
  };

  if (!validId) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={t("Неверный номер документа")} title={t("Документ не найден")} />
      </Page>
    );
  }

  if (editor.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={editor.error} title={t("Не удалось загрузить документ")} onRetry={editor.refetch} />
      </Page>
    );
  }

  if (editor.isPending || !editor.doc) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState text={t("Загрузка документа…")} />
      </Page>
    );
  }

  const doc = editor.doc;

  return (
    <Page header={<PageHeader object={doc.title} actions={!editor.readOnly && (
      <>
        <Button variant="outline" title={t("для абзаца под курсором")}
          onMouseDown={(event) => event.preventDefault()} onClick={suggest.suggestHere}>
          {t("Предложить задачу")} <Kbd>{isMac() ? "⌘K" : "Ctrl+K"}</Kbd>
        </Button>
        {isOwner ? (
          <Button variant="outline" onClick={() => setToDelete({ id: doc.id, title: doc.title, view: "doc" })}>
            <Trash2Icon className="size-4" aria-hidden="true" />
            {t("В корзину")}
          </Button>
        ) : null}
      </>
    )} />}>
      <div data-doc-id={doc.id} className="mx-auto flex w-full max-w-6xl flex-col gap-4">
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_16.25rem]">
          {/* ⌘K / ⌘Enter в тексте: ловим на обёртке, пока событие не дошло до палитры команд на document */}
          <div className="relative min-w-0" onKeyDown={suggest.onKeyDown}>
            <DocContextMenu docKey={`${pid}:${docId}`} editor={editor} placed={margin.placed} suggest={suggest}
              {...(canDiscuss ? { onDiscuss: chat.discuss } : {})}>
              <DocEditor editor={editor} doc={doc} />
            </DocContextMenu>
            <DocHint key={doc.id} editor={editor} panelOpen={suggest.open !== null} />
          </div>
          <aside data-slot="doc-margin" aria-label={t("Поля документа")} className="min-w-0">
            <DocMargin pid={pid} editor={editor} margin={margin} />
          </aside>
        </div>
        <DocDetached pid={pid} links={margin.detached} />
        <SuggestPanel suggest={suggest} discussBusy={chat.busy} {...(canDiscuss ? { onDiscuss: discussEntry } : {})} />
      </div>
      <DeleteEntryDialog pid={pid} target={toDelete} onClose={() => setToDelete(null)}
        onDeleted={() => navigate(docsUrl(pid))} />
    </Page>
  );
}
