import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/app";
import { t } from "@/i18n";
import { deleteKbPage, deleteWorkDoc, qk } from "../../../api.ts";
import { kbTrashUrl } from "../../kb/labels.tsx";

export interface DeleteTarget {
  id: number;
  title: string;
  view: "doc" | "page";
}

/**
 * Подтверждение «В корзину» для документа или страницы БЗ. Документ — `DELETE …/docs/:id`, страница — `DELETE …/kb/pages/:id`.
 * По успеху: уведомление со ссылкой на корзину, сброс `["kb", pid]` и `onDeleted`; ошибка остаётся в окне.
 */
export function DeleteEntryDialog({
  pid,
  target,
  onClose,
  onDeleted,
}: {
  pid: number;
  target: DeleteTarget | null;
  onClose: () => void;
  onDeleted?: (target: DeleteTarget) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();

  const remove = useMutation({
    mutationFn: (entry: DeleteTarget) => (entry.view === "doc" ? deleteWorkDoc(pid, entry.id) : deleteKbPage(pid, entry.id)),
    onSuccess: (_page, entry) => {
      void qc.invalidateQueries({ queryKey: ["kb", pid] });
      void qc.invalidateQueries({ queryKey: qk.workDocs(pid) });
      toast.success(t("«{title}» в корзине", { title: entry.title }), {
        action: { label: t("Корзина"), onClick: () => navigate(kbTrashUrl(pid)) },
      });
      remove.reset();
      onClose();
      onDeleted?.(entry);
    },
  });

  const close = () => {
    if (remove.isPending) return;
    remove.reset();
    onClose();
  };

  return (
    <ConfirmDialog
      open={target !== null}
      title={target ? t("Удалить «{title}» в корзину?", { title: target.title }) : ""}
      text={
        target?.view === "page"
          ? t("Страница уйдёт в корзину базы знаний вместе с вложенными страницами. Восстановить можно из корзины.")
          : t("Документ уйдёт в корзину базы знаний. Восстановить можно из корзины.")
      }
      confirmLabel={t("В корзину")}
      danger
      busy={remove.isPending}
      error={remove.error}
      onConfirm={() => {
        if (target && !remove.isPending) remove.mutate(target);
      }}
      onClose={close}
    />
  );
}
