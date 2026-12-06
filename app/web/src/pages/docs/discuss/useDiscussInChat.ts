import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { docQuoteChatTitle, docQuoteDraft } from "@sheberhana/shared";

import { notifyError } from "@/components/app";
import { t } from "@/i18n";
import { createChat, qk } from "../../../api.ts";

/** Что обсуждать: номер абзаца (null — вне абзаца) и текст абзаца или выделения. */
export interface DiscussTarget {
  para: number | null;
  text: string;
}

/** Состояние перехода в чат: черновик, который страница чата кладёт в поле ввода. */
export interface DiscussNavState {
  draft: string;
}

export interface DiscussHandle {
  /** Создать новый чат проекта с цитатой абзаца черновиком; пока создаётся — повторный вызов игнорируется. */
  discuss: (target: DiscussTarget) => void;
  busy: boolean;
}

/**
 * «Обсудить в чате» (SPR-61-WEB-DOC_DISCUSS_CHAT): новый чат проекта с названием «Обсуждение: …» и переход в него,
 * цитата абзаца со ссылкой назад — черновиком в состоянии перехода. Сообщение не отправляется: ход модели
 * запускает только сам владелец. Если пока создавался чат открыли другой документ (или ушли со страницы) —
 * не уводим пользователя: чат уже создан и виден в списке чатов.
 */
export function useDiscussInChat(pid: number, docId: number, title: string): DiscussHandle {
  const navigate = useNavigate();
  const client = useQueryClient();
  const docKey = `${pid}:${docId}`;
  // Документ на странице прямо сейчас; null — страница документа ушла.
  const currentRef = useRef<string | null>(docKey);
  useLayoutEffect(() => {
    currentRef.current = docKey;
    return () => {
      currentRef.current = null;
    };
  }, [docKey]);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  const discuss = useCallback(
    ({ para, text }: DiscussTarget) => {
      if (busyRef.current || text.trim() === "") return;
      busyRef.current = true;
      setBusy(true);
      const from = docKey;
      const finish = () => {
        busyRef.current = false;
        setBusy(false);
      };
      let creating: Promise<{ id: number }>;
      try {
        const draft = docQuoteDraft({ pid, docId, title, para, text });
        // createChat может бросить синхронно — это та же ошибка создания чата.
        creating = Promise.resolve(createChat(pid, { title: docQuoteChatTitle(title) })).then((chat) => {
          // список чатов слева (и архивный, и обычный) — как «Новый чат» в дереве проекта
          void client.invalidateQueries({ queryKey: qk.chatList(pid).slice(0, 3) });
          if (currentRef.current !== from) return chat;
          const state: DiscussNavState = { draft };
          navigate(`/p/${pid}/c/${chat.id}`, { state });
          return chat;
        });
      } catch (err) {
        notifyError(err, t("Чат не создан"));
        finish();
        return;
      }
      void creating.catch((err: unknown) => notifyError(err, t("Чат не создан"))).finally(finish);
    },
    [pid, docId, title, docKey, client, navigate],
  );

  return { discuss, busy };
}
