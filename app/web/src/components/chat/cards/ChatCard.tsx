import { parseChatCard, type ChatCard as ChatCardData } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Spinner } from "@/components/ui/spinner";
import { InlineError } from "@/components/app";
import { findTask, useChatLinks, type CardScope } from "./shared.tsx";
import { ConfirmCard } from "./ConfirmCard.tsx";
import { PlanCard } from "./PlanCard.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { TaskCard } from "./TaskCard.tsx";

export interface ChatCardProps {
  pid: number;
  chatId: number;
  /** Текст сообщения `kind: "card"` (JSON карточки) или уже разобранная карточка. */
  card: string | ChatCardData;
  /** Для вопроса: последняя ли это карточка вопроса по задаче в ленте. */
  latest?: boolean;
}

/** Тихая строка вместо карточки, которую нельзя показать. */
function Quiet({ text }: { text: string }) {
  return (
    <p data-slot="chat-card" data-card="unknown" className="text-center text-xs text-muted-foreground">
      {text}
    </p>
  );
}

/** Карточка в ленте: разбирает текст, читает живое состояние (один запрос на чат) и выбирает вид. */
export function ChatCard({ pid, chatId, card, latest }: ChatCardProps) {
  const data = typeof card === "string" ? parseChatCard(card) : card;
  if (!data) return <Quiet text={t("Карточка, которую сайт не умеет показать")} />;
  return <ChatCardView scope={{ pid, chatId }} card={data} latest={latest} />;
}

function ChatCardView({ scope, card, latest }: { scope: CardScope; card: ChatCardData; latest?: boolean }) {
  const view = useChatLinks(scope);

  if (view.isPending) {
    return (
      <div data-slot="chat-card" data-card={card.type} aria-busy="true" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Spinner aria-hidden="true" role="presentation" className="size-3" />
        {t("Загрузка карточки…")}
      </div>
    );
  }
  if (view.isError) {
    return (
      <div data-slot="chat-card" data-card={card.type}>
        <InlineError error={view.error} title={t("Не удалось загрузить карточку")} />
      </div>
    );
  }

  const v = view.data;
  switch (card.type) {
    case "task":
    case "plan": {
      const link = v.links.find((l) => l.id === card.link_id);
      if (!link) return <Quiet text={card.type === "task" ? t("Задача из чата недоступна") : t("План из чата недоступен")} />;
      return card.type === "task" ? <TaskCard scope={scope} link={link} /> : <PlanCard scope={scope} link={link} />;
    }
    case "confirm":
      return <ConfirmCard scope={scope} keyId={card.key_id} confirm={v.confirms.find((c) => c.key_id === card.key_id) ?? null} />;
    case "question":
      return <QuestionCard scope={scope} taskId={card.task_id} task={findTask(v, card.task_id)} latest={latest} />;
  }
}
