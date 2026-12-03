import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/app";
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
    mutationFn: (t: DeleteTarget) => (t.view === "doc" ? deleteWorkDoc(pid, t.id) : deleteKbPage(pid, t.id)),
    onSuccess: (_page, t) => {
      void qc.invalidateQueries({ queryKey: ["kb", pid] });
      void qc.invalidateQueries({ queryKey: qk.workDocs(pid) });
      toast.success(`«${t.title}» в корзине`, { action: { label: "Корзина", onClick: () => navigate(kbTrashUrl(pid)) } });
      remove.reset();
      onClose();
      onDeleted?.(t);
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
      title={target ? `Удалить «${target.title}» в корзину?` : ""}
      text={
        target?.view === "page"
          ? "Страница уйдёт в корзину базы знаний вместе с вложенными страницами. Восстановить можно из корзины."
          : "Документ уйдёт в корзину базы знаний. Восстановить можно из корзины."
      }
      confirmLabel="В корзину"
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
