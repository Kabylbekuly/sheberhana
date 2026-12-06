import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ROLE_KEY_RE, ROLE_RIGHTS, type AgentRole, type Role } from "@sheberhana/shared";
import { t } from "@/i18n";
import { createRole, deleteRole, qk, updateRole } from "../../api.ts";
import {
  ConfirmDialog,
  InlineError,
  SelectField,
  TextAreaField,
  TextField,
  errorText,
  notifyOk,
} from "@/components/app";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

export const RIGHTS_ORDER: AgentRole[] = ["lead", "worker", "reviewer"];

/** Названия групп по правам. */
export const RIGHTS_GROUP: Record<AgentRole, string> = {
  lead: t("Ведут"),
  worker: t("Делают"),
  reviewer: t("Проверяют"),
};

const RIGHTS_OPTIONS = RIGHTS_ORDER.map((value) => ({
  value,
  label: `${RIGHTS_GROUP[value]} — ${t(ROLE_RIGHTS[value].label)}`,
}));

const MAX_INSTRUCTION = 4000;

interface FormState {
  key: string;
  title: string;
  rights: AgentRole;
  summary: string;
  instruction: string;
}

type FormErrors = Partial<Record<keyof FormState, string>>;

function fromRole(r: Role | null): FormState {
  return r
    ? { key: r.key, title: r.title, rights: r.rights, summary: r.summary, instruction: r.instruction }
    : { key: "", title: "", rights: "worker", summary: "", instruction: "" };
}

/** Ошибка сервиса про ключ роли — показываем у поля «Ключ». */
function isKeyError(error: unknown): boolean {
  const text = errorText(error)?.toLowerCase() ?? "";
  return text.includes("ключ") || /\bkey\b/.test(text);
}

/**
 * Окно роли: `role` — открыть и править, `null` — добавить новую.
 * У встроенной роли ключ и «Удалить» недоступны; у своей — «Удалить» с подтверждением.
 */
export function RoleDialog({ role, onClose }: { role: Role | null; onClose: () => void }) {
  const client = useQueryClient();
  const [form, setForm] = useState<FormState>(fromRole(role));
  const [errors, setErrors] = useState<FormErrors>({});
  const [confirming, setConfirming] = useState(false);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  const done = async (message: string) => {
    await client.invalidateQueries({ queryKey: qk.roles() });
    notifyOk(message);
    onClose();
  };

  const save = useMutation({
    mutationFn: () => {
      const body = {
        title: form.title.trim(),
        rights: form.rights,
        summary: form.summary.trim(),
        instruction: form.instruction,
      };
      return role ? updateRole(role.id, body) : createRole({ ...body, key: form.key.trim() });
    },
    onSuccess: () => done(role ? t("Сохранено") : t("Роль добавлена")),
  });

  const remove = useMutation({
    mutationFn: () => deleteRole(role!.id),
    onSuccess: () => done(t("Роль удалена")),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const next: FormErrors = {};
    if (!role) {
      const key = form.key.trim();
      if (!key) next.key = t("Укажите ключ");
      else if (!ROLE_KEY_RE.test(key)) next.key = t("Латиница, цифры и дефис, начинается с буквы");
    }
    if (!form.title.trim()) next.title = t("Укажите название");
    if (form.instruction.length > MAX_INSTRUCTION) next.instruction = t("Не длиннее {max} символов", { max: MAX_INSTRUCTION });
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    save.reset();
    save.mutate();
  }

  const keyServerError = save.error && isKeyError(save.error) ? errorText(save.error) : null;
  const rights = ROLE_RIGHTS[form.rights];

  return (
    <>
      <Dialog open onOpenChange={(open) => (open || confirming ? undefined : onClose())}>
        <DialogContent className="sm:max-w-2xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{role ? role.title : t("Добавить роль")}</DialogTitle>
            <DialogDescription>
              {role
                ? t("{kind} · ключ {key}", { kind: role.builtin ? t("Встроенная роль") : t("Своя роль"), key: role.key })
                : t("Роль задаёт права агентов и инструкцию, которую они получают.")}
            </DialogDescription>
          </DialogHeader>
          <form id="role-form" className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
            {role ? null : (
              <TextField
                label={t("Ключ")}
                required
                value={form.key}
                error={errors.key ?? keyServerError}
                hint={t("Латиница, цифры и дефис, например data-analyst.")}
                onChange={(e) => set("key", e.target.value)}
              />
            )}
            <TextField
              label={t("Название")}
              required
              value={form.title}
              error={errors.title}
              onChange={(e) => set("title", e.target.value)}
            />
            <SelectField
              label={t("Права")}
              value={form.rights}
              options={RIGHTS_OPTIONS}
              hint={`${t(rights.label)}: ${t(rights.text)}.`}
              onValueChange={(v) => set("rights", v as AgentRole)}
            />
            <TextField
              label={t("Что делает")}
              value={form.summary}
              hint={t("Одна строка для списка ролей.")}
              onChange={(e) => set("summary", e.target.value)}
            />
            <TextAreaField
              label={t("Инструкция")}
              rows={12}
              value={form.instruction}
              error={errors.instruction}
              hint={t("{n} из {max} символов. Агенты этой роли получают её целиком.", { n: form.instruction.length, max: MAX_INSTRUCTION })}
              onChange={(e) => set("instruction", e.target.value)}
            />
            <InlineError error={keyServerError ? null : save.error} />
            <DialogFooter className="sm:justify-between">
              {role && !role.builtin ? (
                <Button type="button" variant="outline" className="text-destructive" onClick={() => setConfirming(true)}>
                  {t("Удалить")}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex flex-col-reverse gap-2 sm:flex-row">
                <Button type="button" variant="outline" onClick={onClose}>
                  {t("Отмена")}
                </Button>
                <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
                  {save.isPending ? <Spinner aria-hidden="true" /> : null}
                  {role ? t("Сохранить") : t("Добавить")}
                </Button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {role && !role.builtin ? (
        <ConfirmDialog
          open={confirming}
          danger
          title={t("Удалить роль «{title}»?", { title: role.title })}
          text={t("Роль исчезнет из списка. Если у неё есть агенты, сервис не даст её удалить.")}
          confirmLabel={t("Удалить роль")}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => {
            remove.reset();
            setConfirming(false);
          }}
        />
      ) : null}
    </>
  );
}
