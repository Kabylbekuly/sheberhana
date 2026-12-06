import { useId, useState } from "react";
import { useNavigate } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ConfirmDialog, TextAreaField, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { qk, rebuildOrchestra } from "../../../api.ts";
import { orchestraUrl } from "../labels.tsx";
import { putOrchestra } from "../detail/use-orchestra.ts";

type Mode = "continue" | "fresh";

export const REBUILD_MODES: { value: Mode; label: string; hint: string }[] = [
  {
    value: "continue",
    get label() { return t("Продолжить"); },
    get hint() { return t("Тот же чат продолжается с части «что нужно»: роли видят ваши правки и всю прошлую переписку."); },
  },
  {
    value: "fresh",
    get label() { return t("С нуля"); },
    get hint() { return t("Новая сборка с пустым чатом и текущей командой; прошлая остаётся в истории и в сравнении итогов."); },
  },
];

/** «Что поменять» + «продолжить» / «с нуля» → подтверждение → `rebuildOrchestra` → страница оркестра. */
export function RebuildPanel({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const id = detail.orchestra.id;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const baseId = useId();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("continue");
  const [confirm, setConfirm] = useState(false);

  const rebuild = useMutation({
    mutationFn: () => rebuildOrchestra(id, { mode, text: text.trim() }),
    onSuccess: (d) => {
      qc.setQueryData(qk.orchestra(id), d);
      putOrchestra(qc, d.orchestra);
      void qc.invalidateQueries({ queryKey: ["orchestra", id] });
      void qc.invalidateQueries({ queryKey: ["orchestras"] });
      setConfirm(false);
      notifyOk(mode === "fresh" ? t("Сборка {n} начата с нуля", { n: d.build.number }) : t("Чат продолжается с правками"));
      void navigate(orchestraUrl(pid, id));
    },
  });

  const chosen = REBUILD_MODES.find((m) => m.value === mode)!;

  return (
    <section data-part="rebuild" aria-labelledby={`${baseId}-title`} className="flex flex-col gap-3">
      <h2 id={`${baseId}-title`} className="m-0 text-sm font-semibold">
        {t("Пересобрать чат")}
      </h2>
      <TextAreaField
        label={t("Что поменять")}
        hint={t("Правки уйдут ролям сообщением владельца в начале пересборки.")}
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <RadioGroup
        aria-label={t("Как пересобрать")}
        value={mode}
        onValueChange={(v) => setMode(v as Mode)}
        className="gap-2"
      >
        {REBUILD_MODES.map((m) => (
          <div key={m.value} className="flex items-start gap-2">
            <RadioGroupItem
              id={`${baseId}-${m.value}`}
              value={m.value}
              aria-describedby={`${baseId}-${m.value}-hint`}
              className="mt-0.5"
            />
            <div className="flex min-w-0 flex-col gap-0.5">
              <Label htmlFor={`${baseId}-${m.value}`}>{m.label}</Label>
              <span id={`${baseId}-${m.value}-hint`} className="text-xs text-muted-foreground">
                {m.hint}
              </span>
            </div>
          </div>
        ))}
      </RadioGroup>
      <div>
        <Button type="button" variant="outline" onClick={() => setConfirm(true)}>
          {t("Пересобрать чат")}
        </Button>
      </div>
      <ConfirmDialog
        open={confirm}
        title={mode === "fresh" ? t("Пересобрать чат с нуля?") : t("Продолжить чат с правками?")}
        text={chosen.hint}
        confirmLabel={t("Пересобрать")}
        busy={rebuild.isPending}
        error={rebuild.error}
        onConfirm={() => rebuild.mutate()}
        onClose={() => {
          setConfirm(false);
          rebuild.reset();
        }}
      >
        {text.trim() ? (
          <p data-part="rebuild-text" className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
            <span className="text-muted-foreground">{t("Что поменять: ")}</span>
            {text.trim()}
          </p>
        ) : (
          <p className="m-0 text-sm text-muted-foreground">{t("Правок не написано — чат пересоберётся с текущей командой.")}</p>
        )}
      </ConfirmDialog>
    </section>
  );
}
