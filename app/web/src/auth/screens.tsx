import type { ReactNode } from "react";
import { Link } from "react-router";
import { t, tNodes } from "@/i18n";
import { Button } from "@/components/ui/button";
import { EmptyState, Page, PageHeader } from "@/components/app";

/** Экран без бокового меню: вход, ошибка ссылки. Заголовок — обычная шапка страницы (единственный h1). */
export function BareScreen({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main data-slot="bare-screen" className="min-h-svh bg-background">
      <Page header={<PageHeader title={title} />}>
        <div className="mx-auto w-full max-w-md">{children}</div>
      </Page>
    </main>
  );
}

/** Текст подсказки, как войти: ссылку присылает бот в личке. */
export const SIGN_IN_HINT = t("Напишите боту sheberhana в Telegram команду /login — он пришлёт ссылку для входа. Ссылка действует 10 минут.");

/** Подсказка владельцу: сайт открывается уже со входом командой в терминале. */
const OWNER_COMMAND = "sheberhana open";

/**
 * Ни сессии человека, ни токена владельца (`GET /api/me` → 401): вместо пустых страниц с ошибками —
 * как войти.
 */
export function SignInScreen() {
  return (
    <BareScreen title={t("Вход")}>
      <div className="flex flex-col gap-4">
        <EmptyState
          title={t("Вы владелец?")}
          description={
            <>
              {tNodes("Вы за компьютером, где работает sheberhana? Выполните в терминале {command} — сайт откроется уже со входом.", {
                command: <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground select-all">{OWNER_COMMAND}</code>,
              })}
            </>
          }
        />
        <EmptyState title={t("Войдите: напишите боту /login")} description={SIGN_IN_HINT} />
      </div>
    </BareScreen>
  );
}

/** Раздел владельца, открытый человеком со своим входом (по прямой ссылке). */
export function OwnerOnlyPage() {
  return (
    <Page header={<PageHeader title={t("Раздел только для владельца")} />}>
      <EmptyState
        title={t("Этот раздел только для владельца")}
        description={t("Вам открыты «Ждёт меня», доска, чат и база знаний ваших проектов.")}
        action={
          <Button asChild>
            <Link to="/" className="text-primary-foreground! no-underline">
              {t("К «Ждёт меня»")}
            </Link>
          </Button>
        }
      />
    </Page>
  );
}
