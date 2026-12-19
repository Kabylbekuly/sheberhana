import { useState } from "react";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { comboKeys, useHotkey, useHotkeyHint, useHotkeyHints, type HotkeyHint } from "@/components/app";
import { t } from "../i18n/index.ts";

/** Одна строка на сочетание: формы, открытые разом, подписывают Cmd/Ctrl+Enter одинаково. */
function unique(hints: readonly HotkeyHint[]): HotkeyHint[] {
  const seen = new Set<string>();
  return hints.filter((h) => {
    const key = h.combo + "\n" + h.label;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function HintList({ title, hints }: { title: string; hints: HotkeyHint[] }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="m-0 text-xs font-semibold uppercase text-muted-foreground">{title}</h3>
      <dl className="m-0 flex flex-col gap-1.5">
        {hints.map((h) => (
          <div key={h.combo + h.label} className="flex items-center justify-between gap-4 text-sm">
            <dt>{h.label}</dt>
            <dd className="m-0">
              <KbdGroup>
                {comboKeys(h.combo).map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </KbdGroup>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Окно быстрых клавиш: `?` вне поля ввода — клавиши этой страницы и те, что работают везде. */
export function ShortcutsDialog() {
  const [open, setOpen] = useState(false);
  useHotkey("shift+?", () => setOpen(true), { label: t("Быстрые клавиши"), global: true });
  useHotkeyHint("mod+b", t("Свернуть или развернуть меню"), { global: true });
  const hints = useHotkeyHints();
  const page = unique(hints.filter((h) => !h.global));
  const global = unique(hints.filter((h) => h.global));
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t("Быстрые клавиши")}</DialogTitle>
        </DialogHeader>
        {page.length > 0 ? <HintList title={t("На этой странице")} hints={page} /> : null}
        <HintList title={t("Везде")} hints={global} />
      </DialogContent>
    </Dialog>
  );
}
