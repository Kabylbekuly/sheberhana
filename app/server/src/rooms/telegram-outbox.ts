// Очередь отправки в группы Telegram (чат проекта): своя очередь на каждую группу, по порядку,
// не больше perMinute сообщений в минуту в одну группу (у Telegram ~20 в минуту на группу),
// при 429 «retry after N» — пауза N секунд и повтор. Сбой отправки пишется в журнал и не ломает запись в чат:
// сообщение в базе уже есть, очередь только доставляет копию.

/** Что нужно от канала Telegram: вызов Bot API (ошибки уже без токена). */
export interface OutboxApi {
  callApi<T>(method: string, body: Record<string, unknown>): Promise<T>;
}

export interface OutboxJob {
  chat_id: number;
  method: string;
  /** Тело запроса собирается в момент отправки (тема форума к этому времени уже создана); null — пропустить. */
  body: () => Record<string, unknown> | null;
  onSent?: (result: unknown) => void;
  /** Доставка не удалась окончательно (не 429 или кончились повторы). */
  onFailed?: (err: unknown) => void;
  /** Что отправляется — для журнала. */
  what?: string;
}

export interface TelegramOutbox {
  enqueue(job: OutboxJob): void;
  /** Дождаться, пока все очереди опустеют (тесты, остановка). */
  idle(): Promise<void>;
  /** Сколько заданий ждёт отправки. */
  pending(): number;
  dispose(): void;
}

export interface TelegramOutboxOptions {
  api: OutboxApi;
  /** Сообщений в минуту в одну группу; по умолчанию 20. */
  perMinute?: number;
  windowMs?: number;
  /** Сколько раз повторять после 429; по умолчанию 5. */
  maxRetries?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

/** Секунды из ошибки 429 («Too Many Requests: retry after 7»); не 429 — null. */
export function retryAfterSec(err: unknown): number | null {
  const text = err instanceof Error ? err.message : String(err);
  const m = /retry after (\d+)/i.exec(text);
  if (m) return Math.max(1, Number(m[1]));
  return /too many requests|\b429\b/i.test(text) ? 1 : null;
}

export function createTelegramOutbox(opts: TelegramOutboxOptions): TelegramOutbox {
  const perMinute = opts.perMinute ?? 20;
  const windowMs = opts.windowMs ?? 60_000;
  const maxRetries = opts.maxRetries ?? 5;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? defaultSleep;
  const log = (m: string) => opts.log?.(`telegram/очередь: ${m}`);

  interface ChatQueue {
    jobs: OutboxJob[];
    sent: number[];
    running: Promise<void> | null;
  }
  const queues = new Map<number, ChatQueue>();
  let disposed = false;

  async function throttle(q: ChatQueue): Promise<void> {
    for (;;) {
      const t = now();
      while (q.sent.length > 0 && q.sent[0]! <= t - windowMs) q.sent.shift();
      if (q.sent.length < perMinute) return;
      await sleep(q.sent[0]! + windowMs - t);
    }
  }

  async function deliver(q: ChatQueue, job: OutboxJob): Promise<void> {
    let body: Record<string, unknown> | null;
    try {
      body = job.body();
    } catch (err) {
      log(`${job.what ?? job.method}: не собрано: ${err instanceof Error ? err.message : String(err)}`);
      job.onFailed?.(err);
      return;
    }
    if (body === null) return;
    for (let attempt = 0; ; attempt++) {
      await throttle(q);
      if (disposed) return;
      try {
        q.sent.push(now());
        const result = await opts.api.callApi<unknown>(job.method, body);
        try {
          job.onSent?.(result);
        } catch (err) {
          log(`${job.what ?? job.method}: после отправки: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      } catch (err) {
        const wait = retryAfterSec(err);
        if (wait !== null && attempt < maxRetries) {
          log(`${job.what ?? job.method}: 429, повтор через ${wait} с`);
          await sleep(wait * 1000);
          continue;
        }
        log(`${job.what ?? job.method}: не отправлено: ${err instanceof Error ? err.message : String(err)}`);
        job.onFailed?.(err);
        return;
      }
    }
  }

  function run(chatId: number, q: ChatQueue): void {
    if (q.running) return;
    q.running = (async () => {
      while (!disposed && q.jobs.length > 0) await deliver(q, q.jobs.shift()!);
    })().finally(() => {
      q.running = null;
      if (!disposed && q.jobs.length > 0) run(chatId, q);
    });
  }

  return {
    enqueue(job) {
      if (disposed) return;
      let q = queues.get(job.chat_id);
      if (!q) {
        q = { jobs: [], sent: [], running: null };
        queues.set(job.chat_id, q);
      }
      q.jobs.push(job);
      run(job.chat_id, q);
    },
    async idle() {
      for (;;) {
        const busy = [...queues.values()].map((q) => q.running).filter((p): p is Promise<void> => p !== null);
        if (busy.length === 0) return;
        await Promise.all(busy);
      }
    },
    pending: () => [...queues.values()].reduce((n, q) => n + q.jobs.length, 0),
    dispose() {
      disposed = true;
      for (const q of queues.values()) q.jobs.length = 0;
    },
  };
}
