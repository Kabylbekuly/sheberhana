import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const SW_CODE = readFileSync(join(process.cwd(), "public", "sw.js"), "utf-8");

interface SwHarness {
  listeners: Map<string, (event: unknown) => void>;
  skipWaiting: ReturnType<typeof vi.fn>;
  claim: ReturnType<typeof vi.fn>;
  showNotification: ReturnType<typeof vi.fn>;
  matchAll: ReturnType<typeof vi.fn>;
  openWindow: ReturnType<typeof vi.fn>;
  dispatch: (name: string, event: Record<string, unknown>) => Promise<void>;
}

function loadSw(): SwHarness {
  const listeners = new Map<string, (event: unknown) => void>();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => undefined);
  const showNotification = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => []);
  const openWindow = vi.fn(async () => null);

  const self = {
    location: { origin: "https://mac.tail1234.ts.net" },
    skipWaiting,
    registration: { showNotification },
    clients: { claim, matchAll, openWindow },
    addEventListener(name: string, fn: (event: unknown) => void) {
      listeners.set(name, fn);
    },
  };

  new Function("self", SW_CODE)(self);

  return {
    listeners,
    skipWaiting,
    claim,
    showNotification,
    matchAll,
    openWindow,
    async dispatch(name, event) {
      const promises: Promise<unknown>[] = [];
      const fn = listeners.get(name);
      if (!fn) throw new Error(`нет обработчика ${name}`);
      fn({
        ...event,
        waitUntil(p: Promise<unknown>) {
          promises.push(Promise.resolve(p));
        },
      });
      await Promise.all(promises);
    },
  };
}

describe("service worker (public/sw.js)", () => {
  it("подписывается на push и notificationclick, но не кэширует fetch", () => {
    const sw = loadSw();
    expect(sw.listeners.has("install")).toBe(true);
    expect(sw.listeners.has("activate")).toBe(true);
    expect(sw.listeners.has("push")).toBe(true);
    expect(sw.listeners.has("notificationclick")).toBe(true);
    expect(sw.listeners.has("fetch")).toBe(false);
  });

  it("по событию push показывает уведомление с полями из JSON", async () => {
    const sw = loadSw();
    const payload = {
      id: 42,
      kind: "hold_question",
      title: "Вопрос по SPR-37-WEB-PHONE_PWA",
      body: "Нужен ли QR?",
      url: "/p/1/tasks/SPR-37-WEB-PHONE_PWA",
      task_id: "SPR-37-WEB-PHONE_PWA",
    };
    await sw.dispatch("push", { data: { json: () => payload, text: () => JSON.stringify(payload) } });
    expect(sw.showNotification).toHaveBeenCalledWith("Вопрос по SPR-37-WEB-PHONE_PWA", {
      body: "Нужен ли QR?",
      icon: "/icon.svg",
      badge: "/icon.svg",
      tag: "sheberhana-42",
      data: {
        url: "/p/1/tasks/SPR-37-WEB-PHONE_PWA",
        id: 42,
        kind: "hold_question",
        task_id: "SPR-37-WEB-PHONE_PWA",
      },
    });
  });

  it("чужой адрес в push заменяет на «/»", async () => {
    const sw = loadSw();
    await sw.dispatch("push", {
      data: { json: () => ({ id: 7, kind: "failed", title: "Сбой", body: "x", url: "https://evil.example/phish", task_id: null }) },
    });
    expect(sw.showNotification).toHaveBeenCalledWith(
      "Сбой",
      expect.objectContaining({ data: expect.objectContaining({ url: "/" }) }),
    );
  });

  it("по клику закрывает уведомление и открывает адрес (в существующей вкладке или новой)", async () => {
    const sw = loadSw();
    const close = vi.fn();
    await sw.dispatch("notificationclick", { notification: { close, data: { url: "/p/1/tasks/SPR-1" } } });
    expect(close).toHaveBeenCalledTimes(1);
    expect(sw.openWindow).toHaveBeenCalledWith("https://mac.tail1234.ts.net/p/1/tasks/SPR-1");

    const focus = vi.fn(async () => undefined);
    const navigate = vi.fn(async (u: string) => ({ url: u, focus }));
    sw.matchAll.mockResolvedValueOnce([{ url: "https://mac.tail1234.ts.net/", navigate, focus }]);
    const close2 = vi.fn();
    await sw.dispatch("notificationclick", { notification: { close: close2, data: { url: "/p/2" } } });
    expect(close2).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("https://mac.tail1234.ts.net/p/2");
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
