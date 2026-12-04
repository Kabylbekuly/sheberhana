import { useRef, useState } from "react";
import { PaperclipIcon } from "lucide-react";
import { isImageName, isVideoName } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CheckboxField, TextAreaField, TextField } from "@/components/app";
import { VARIANT_KIND_LABEL, type NewVariant, type VariantKind } from "../markdown/variants.ts";
import { filesOf } from "./Attachments.tsx";
import type { TaskFiles } from "./useTaskFiles.ts";

const KINDS: VariantKind[] = ["media", "code", "text", "link"];

export interface VariantDialogProps {
  open: boolean;
  onClose: () => void;
  files: TaskFiles;
  onAdd: (v: NewVariant) => void;
}

/** «Добавить вариант»: имя, вид (фото/видео, код, текст, ссылка), содержимое и «выбран». */
export function VariantDialog({ open, onClose, files, onAdd }: VariantDialogProps) {
  const [kind, setKind] = useState<VariantKind>("media");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [content, setContent] = useState("");
  const [lang, setLang] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [chosen, setChosen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  function reset() {
    setKind("media");
    setTitle("");
    setNote("");
    setContent("");
    setLang("");
    setPicked([]);
    setChosen(false);
  }

  const media = files.items.filter((f) => isImageName(f.name) || isVideoName(f.name));
  const ready = kind === "media" ? picked.length > 0 : content.trim() !== "";

  function submit() {
    if (!ready) return;
    onAdd({ kind, title, note, content, lang, files: picked, chosen });
    reset();
    onClose();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("Добавить вариант")}</DialogTitle>
          <DialogDescription>
            {t("Варианты встают рядом в разделе «Варианты». Исполнитель делает тот, что отмечен «✓ выбран».")}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <ToggleGroup
            type="single"
            variant="outline"
            value={kind}
            onValueChange={(v) => v && setKind(v as VariantKind)}
            aria-label={t("Вид варианта")}
          >
            {KINDS.map((k) => (
              <ToggleGroupItem key={k} value={k} className="px-3">
                {t(VARIANT_KIND_LABEL[k])}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <TextField label={t("Название")} hint={t("пусто — «Вариант A», «Вариант B»…")} value={title} onChange={(e) => setTitle(e.target.value)} />
          {kind === "media" ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{t("Фото и видео")}</span>
                <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={() => input.current?.click()}>
                  <PaperclipIcon aria-hidden="true" /> {t("Загрузить")}
                </Button>
                <input
                  ref={input}
                  type="file"
                  multiple
                  hidden
                  accept="image/*,video/*"
                  aria-label={t("Загрузить фото или видео")}
                  onChange={(e) => {
                    const names = files.add(filesOf(e.target.files));
                    setPicked((p) => [...p, ...names]);
                    e.target.value = "";
                  }}
                />
              </div>
              {media.length ? (
                <ul className="m-0 grid list-none grid-cols-4 gap-2 p-0">
                  {media.map((f) => {
                    const on = picked.includes(f.name);
                    return (
                      <li key={f.name}>
                        <button
                          type="button"
                          aria-pressed={on}
                          aria-label={f.name}
                          onClick={() => setPicked((p) => (on ? p.filter((x) => x !== f.name) : [...p, f.name]))}
                          className={`block aspect-video w-full overflow-hidden rounded-md border-2 bg-muted ${on ? "border-primary" : "border-transparent"}`}
                        >
                          {isImageName(f.name) ? (
                            <img src={f.url} alt="" className="size-full object-cover" />
                          ) : (
                            <span className="flex size-full items-center justify-center p-1 text-[11px]">{f.name}</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">{t("Загрузите скриншот, фото или видео — или вставьте его ⌘V в текст задачи.")}</p>
              )}
            </div>
          ) : kind === "code" ? (
            <>
              <TextField label={t("Язык")} hint={t("tsx, css, sql… — для подсветки")} value={lang} onChange={(e) => setLang(e.target.value)} />
              <TextAreaField label={t("Код")} mono rows={10} value={content} onChange={(e) => setContent(e.target.value)} />
            </>
          ) : kind === "text" ? (
            <TextAreaField label={t("Текст")} rows={6} value={content} onChange={(e) => setContent(e.target.value)} />
          ) : (
            <TextField label={t("Ссылка")} type="url" placeholder="https://…" value={content} onChange={(e) => setContent(e.target.value)} />
          )}
          <TextField label={t("Пояснение")} hint={t("коротко: чем этот вариант отличается")} value={note} onChange={(e) => setNote(e.target.value)} />
          <CheckboxField label={t("Этот вариант выбран — исполнитель делает его")} checked={chosen} onCheckedChange={(c) => setChosen(c === true)} />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("Отмена")}
          </Button>
          <Button type="button" disabled={!ready} onClick={submit}>
            {t("Добавить вариант")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
