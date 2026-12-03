import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ROADMAP_IMPORT_MAX } from "@sheberhana/shared";
import { InlineError, TextAreaField } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { importRoadmap, qk } from "../../api.ts";

const keys = (list: string[]) => (list.length > 0 ? ` (${list.map((k) => `v${k}`).join(", ")})` : "");

/** «Импорт из markdown»: вставить текст ROADMAP.md — сервис создаст новые версии и обновит существующие; затем итог. */
export function ImportDialog({ pid, onClose }: { pid: number; onClose: () => void }) {
  const client = useQueryClient();
  const [text, setText] = useState("");
  const [empty, setEmpty] = useState(false);

  const run = useMutation({
    mutationFn: () => importRoadmap(pid, text),
    onSuccess: () => client.invalidateQueries({ queryKey: qk.roadmap(pid) }),
  });
  const busy = run.isPending;
  const result = run.data;
  const tooLong = text.length > ROADMAP_IMPORT_MAX;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!text.trim()) {
      setEmpty(true);
      return;
    }
    if (!tooLong) run.mutate();
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      {/* в итоге импорта закрывает кнопка «Закрыть» внизу: второго одноимённого крестика нет */}
      <DialogContent showCloseButton={!busy && !result}className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Импорт из markdown</DialogTitle>
          <DialogDescription>
            Вставьте текст ROADMAP.md. Версия — заголовок вида <code className="font-mono text-xs">### v0.6 «Тема» — описание</code>, под ним пункт{" "}
            <code className="font-mono text-xs">- Готово, когда: а; б</code>. Новые версии добавятся, существующие обновят тему, описание и «Готово, когда».
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <div role="status" data-part="import-result" className="flex flex-col gap-1 text-sm">
              {result.created.length === 0 && result.updated.length === 0 ? (
                <p className="m-0">Изменений нет: версий в тексте не нашлось или карта уже совпадает с ним.</p>
              ) : (
                <>
                  <p className="m-0">
                    Создано версий: {result.created.length}
                    {keys(result.created)}
                  </p>
                  <p className="m-0">
                    Обновлено версий: {result.updated.length}
                    {keys(result.updated)}
                  </p>
                </>
              )}
            </div>
            <DialogFooter>
              <Button type="button" onClick={onClose}>
                Закрыть
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
            <TextAreaField
              label="Текст ROADMAP.md"
              required
              mono
              rows={10}
              error={tooLong ? "Текст слишком длинный" : empty && !text.trim() ? "Вставьте текст" : undefined}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <InlineError error={run.error} title="Импорт не прошёл" />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                Отмена
              </Button>
              <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
                Импортировать
                {busy ? " …" : ""}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
