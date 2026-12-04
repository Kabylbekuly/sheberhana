import { t } from "@/i18n";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Toggle } from "@/components/ui/toggle";
import { ErrorState, LoadingState, SwitchField, TextField, notifyError, notifyOk } from "@/components/app";
import { getRoomDigest, previewRoomDigest, roomMetricsKeys, setRoomDigest } from "../../../api/room-metrics.ts";
import type { DigestKind, DigestSettings, RoomDigest } from "../../../api/room-metrics.ts";
import { Section } from "./Sections.tsx";
import { WEEKDAYS, cronOf, scheduleOf, scheduleText, type SimpleSchedule } from "./labels.ts";

const KINDS: { kind: DigestKind; field: keyof DigestSettings; title: string; hint: string }[] = [
  { kind: "owner", field: "owner_cron", title: t("Утренняя сводка"), hint: t("владельцу: на сайт и в его чат с ботом") },
  { kind: "group", field: "group_cron", title: t("Недельная сводка"), hint: t("в группу Telegram, без денег") },
];

/** Одна сводка: вкл/выкл, дни недели, время, «Сохранить» и «Показать пример». */
function DigestRow({ pid, data, k }: { pid: number; data: RoomDigest; k: (typeof KINDS)[number] }) {
  const client = useQueryClient();
  const initial = scheduleOf(data.settings[k.field], data.defaults[k.field]);
  const [s, setS] = useState<SimpleSchedule>(initial);
  const [preview, setPreview] = useState<string | null>(null);
  const saved = data.settings[k.field];
  useEffect(() => setS(scheduleOf(saved, data.defaults[k.field])), [saved, data.defaults, k.field]);

  const next = s.custom && s.enabled ? s.custom : cronOf(s);
  const dirty = next !== saved.trim();
  const save = useMutation({
    mutationFn: () => setRoomDigest(pid, { [k.field]: next }),
    onSuccess: (d) => {
      client.setQueryData(roomMetricsKeys.roomDigest(pid), d);
      notifyOk(`${k.title}: ${scheduleText(scheduleOf(d.settings[k.field], d.defaults[k.field]))}`);
    },
    onError: (e) => notifyError(e, t("Расписание не сохранилось")),
  });
  const show = useMutation({
    mutationFn: () => previewRoomDigest(pid, k.kind),
    onSuccess: (r) => setPreview(r.text),
    onError: (e) => notifyError(e, t("Пример не получился")),
  });

  return (
    <div data-digest={k.kind} className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3">
      <SwitchField
        label={k.title}
        hint={`${k.hint} · ${scheduleText(s)}`}
        checked={s.enabled}
        onCheckedChange={(v) => setS((p) => ({ ...p, enabled: v, custom: v ? p.custom : null }))}
      />
      {s.enabled ? (
        <div className="flex flex-wrap items-end gap-3">
          <div role="group" aria-label={t("Дни недели")} className="flex flex-wrap gap-1">
            {WEEKDAYS.map((w) => (
              <Toggle
                key={w.day}
                size="sm"
                variant="outline"
                aria-label={w.label}
                pressed={!s.custom && s.days.includes(w.day)}
                onPressedChange={(on) =>
                  setS((p) => {
                    const base = p.custom ? [] : p.days;
                    return { ...p, custom: null, days: on ? [...base, w.day] : base.filter((d) => d !== w.day) };
                  })
                }
              >
                {w.label}
              </Toggle>
            ))}
          </div>
          <div className="w-28">
            <TextField label={t("Время")} type="time" value={s.time} onChange={(e) => setS((p) => ({ ...p, custom: null, time: e.target.value || p.time }))} />
          </div>
        </div>
      ) : null}
      {s.enabled && !s.custom && s.days.length === 0 ? <p className="m-0 text-xs text-warning">{t("Не выбран ни один день — сводка не придёт")}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          {t("Сохранить")}
        </Button>
        <Button size="sm" variant="outline" disabled={show.isPending} onClick={() => show.mutate()}>
          {t("Показать пример")}
        </Button>
      </div>
      {preview !== null ? (
        <pre data-part="preview" className="m-0 max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-words">
          {preview}
        </pre>
      ) : null}
    </div>
  );
}

/** Настройки сводок чата — только владельцу сервиса (маршрут сервиса остальным отказывает). */
export function Digests({ pid }: { pid: number }) {
  const q = useQuery({ queryKey: roomMetricsKeys.roomDigest(pid), queryFn: () => getRoomDigest(pid) });
  return (
    <Section id="digests" title={t("Сводки")}>
      {q.isError ? (
        <ErrorState error={q.error} title={t("Настройки сводок не загрузились")} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <LoadingState rows={2} />
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
          {KINDS.map((k) => (
            <DigestRow key={k.kind} pid={pid} data={q.data} k={k} />
          ))}
        </div>
      )}
    </Section>
  );
}
