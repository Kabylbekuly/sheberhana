/** Адрес списка чатов идей проекта. */
export function chatsUrl(pid: number): string {
  return `/p/${pid}/chats`;
}

/** Адрес страницы чата идеи. */
export function chatUrl(pid: number, id: number): string {
  return `/p/${pid}/chats/${id}`;
}
