import { useState } from "react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/app";
import { t } from "@/i18n";

export function WorkflowDraft({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function copy() {
    setError(null);
    setCopied(false);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setError(new Error(t("Не удалось скопировать. Выделите и скопируйте текст вручную.")));
    }
  }
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={t("Черновик правил")}>
      <p className="m-0 text-sm text-muted-foreground">
        {t(
          "По желанию: проверьте черновик и добавьте его в .sheberhana/WORKFLOW.md главной ветки самостоятельно или отдельной задачей. Сайт не записывает файл в репозиторий.",
        )}
      </p>
      <pre className="max-h-96 overflow-auto rounded-md border p-3 text-xs whitespace-pre-wrap break-words">{text}</pre>
      <Button type="button" variant="outline" onClick={() => void copy()}>{t("Скопировать")}</Button>
      {copied ? <p role="status">{t("Скопировано")}</p> : null}
      <InlineError error={error} />
    </section>
  );
}
