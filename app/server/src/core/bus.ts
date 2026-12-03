import type { ServerEvent } from "@sheberhana/shared";

export class EventBus {
  #subs = new Set<(e: ServerEvent) => void>();

  on(fn: (e: ServerEvent) => void): () => void {
    const sub = (e: ServerEvent) => fn(e);
    this.#subs.add(sub);
    return () => {
      this.#subs.delete(sub);
    };
  }

  emit(e: ServerEvent): void {
    for (const fn of [...this.#subs]) {
      try {
        fn(e);
      } catch {
        // ошибка подписчика не должна мешать остальным
      }
    }
  }
}
