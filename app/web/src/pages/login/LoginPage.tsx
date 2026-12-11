import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { EmptyState, LoadingState } from "@/components/app";
import { getMe, qk } from "../../api.ts";
import { redeemLoginLink } from "../../api/me.ts";
import { getCliHint } from "../../api/cli-hint.ts";
import { BareScreen } from "../../auth/screens.tsx";

/** Текст ошибки ссылки: код одноразовый и живёт 10 минут. */
export const LINK_FAILED = t("Ссылка устарела или уже использована — напишите боту /login, он пришлёт новую.");

// Код одноразовый: повторный запрос (второй рендер в StrictMode, возврат на страницу) не должен его тратить.
const redeemed = new Map<string, Promise<boolean>>();

function redeemOnce(code: string): Promise<boolean> {
  let p = redeemed.get(code);
  if (!p) {
    p = redeemLoginLink(code).catch(() => false);
    redeemed.set(code, p);
  }
  return p;
}

/** Для тестов: забыть открытые ссылки. */
export function resetRedeemedLinks(): void {
  redeemed.clear();
}

/**
 * `/login/:code` — вход по ссылке из Telegram (бот на `/login` в личке). Обычно ссылку обрабатывает сам сервис
 * (ставит куку и ведёт на главную); сюда сайт попадает, если ссылка открыта внутри уже открытого сайта.
 * Код принят и сервис узнал человека — на «Ждёт меня»; нет — понятный текст, что делать.
 */
export function LoginPage() {
  const { code = "" } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [state, setState] = useState<"pending" | "failed">("pending");

  useEffect(() => {
    let alive = true;
    void (async () => {
      const ok = code !== "" && (await redeemOnce(code));
      let signed = false;
      if (ok) {
        try {
          // кто вошёл — заново: прежний ответ (401 или другой человек) больше не верен
          client.removeQueries();
          await client.fetchQuery({ queryKey: qk.me(), queryFn: getMe, staleTime: 0 });
          signed = true;
        } catch {
          signed = false;
        }
      }
      if (!alive) return;
      if (signed) navigate("/", { replace: true });
      else setState("failed");
    })();
    return () => {
      alive = false;
    };
  }, [code, client, navigate]);

  // Подсказка с полным путём — только когда вход не удался; ошибка запроса = подсказки нет.
  const [command, setCommand] = useState<string | null>(null);
  useEffect(() => {
    if (state !== "failed") return;
    let alive = true;
    void (async () => {
      try {
        const hint = await getCliHint();
        if (alive) setCommand(hint.command);
      } catch {
        if (alive) setCommand(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [state]);

  return (
    <BareScreen title={t("Вход")}>
      {state === "pending" ? (
        <LoadingState text={t("вхожу по ссылке…")} />
      ) : (
        <>
          <EmptyState
            title={t("Не удалось войти")}
            description={LINK_FAILED}
            action={
              <Button asChild variant="outline">
                <Link to="/" className="text-foreground! no-underline">
                  {t("На главную")}
                </Link>
              </Button>
            }
          />
          {command !== null && (
            <div className="mt-4 text-center text-sm">
              <p>{t("Или выполните в терминале на этом компьютере:")}</p>
              <pre data-testid="cli-command" className="mt-2 overflow-x-auto rounded bg-muted p-2 font-mono text-xs">
                {command}
              </pre>
            </div>
          )}
        </>
      )}
    </BareScreen>
  );
}
