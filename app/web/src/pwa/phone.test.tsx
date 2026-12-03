import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { PhonePair, PhoneSession } from "@sheberhana/shared";
import { Toaster } from "@/components/ui/sonner";
import { json, mockApi, newClient } from "../test/helpers.tsx";
import { PhoneBlock, describeDevice } from "./PhoneBlock.tsx";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/test-sub-1";
const SUB_JSON = {
  endpoint: ENDPOINT,
  expirationTime: null,
  keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", auth: "tBHItJI5svbpez7KI4CCXg" },
};
// валидный base64url VAPID ключ
const VAPID_KEY = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U";

class FakeNotification {
  static permission: NotificationPermission = "default";
  static grantOnRequest: NotificationPermission = "granted";
  static requestPermission = vi.fn(async () => {
    FakeNotification.permission = FakeNotification.grantOnRequest;
    return FakeNotification.permission;
  });
  static reset(permission: NotificationPermission = "default", grant: NotificationPermission = "granted") {
    FakeNotification.permission = permission;
    FakeNotification.grantOnRequest = grant;
    FakeNotification.requestPermission.mockClear();
  }
}

interface FakePushEnv {
  getSubscription: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  setCurrent: (sub: unknown) => void;
}

function stubPush(initialSub: boolean = false): FakePushEnv {
  const unsubscribe = vi.fn(async () => {
    current = null;
    return true;
  });
  const makeSub = () => ({
    endpoint: ENDPOINT,
    toJSON: () => SUB_JSON,
    unsubscribe,
  });
  let current: ReturnType<typeof makeSub> | null = initialSub ? makeSub() : null;
  const getSubscription = vi.fn(async () => current);
  const subscribe = vi.fn(async () => {
    current = makeSub();
    return current;
  });
  const registration = { pushManager: { getSubscription, subscribe } };
  const register = vi.fn(async () => registration);
  const getRegistration = vi.fn(async () => registration);

  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("PushManager", function PushManager() {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { register, getRegistration },
  });

  return {
    getSubscription,
    subscribe,
    unsubscribe,
    register,
    setCurrent(sub) {
      current = sub as ReturnType<typeof makeSub> | null;
    },
  };
}

function removePushSupport() {
  vi.stubGlobal("PushManager", undefined);
}

function renderBlock() {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <Toaster />
        <PhoneBlock />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  FakeNotification.reset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("describeDevice: понятно называет устройство по User-Agent", () => {
  expect(describeDevice("")).toBe("Устройство без подписи");
  expect(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1")).toBe("iPhone · Safari");
  expect(describeDevice("Mozilla/5.0 (Linux; Android 15) Chrome/130.0.0.0 Mobile Safari/537.36")).toBe("Android · Chrome");
});

test("QR входа: при наличии url показывает SVG QR-код и ссылку; при url=null — подсказку Tailscale", async () => {
  stubPush(false);
  let pairResp: PhonePair = {
    code: "code-123",
    url: "https://mac.tail1234.ts.net/pair/code-123",
    expires: "2026-11-30 15:30:00",
    hint: null,
  };
  const { calls } = mockApi({
    "GET /api/pair/sessions": { items: [] },
    "POST /api/pair": () => json(pairResp),
  });
  const user = userEvent.setup();
  renderBlock();

  await screen.findByText("Активных входов с телефона нет.");
  await user.click(screen.getByRole("button", { name: "Показать QR для входа" }));

  const qr = await screen.findByRole("img", { name: "QR-код для входа с телефона" });
  expect(qr.tagName.toLowerCase()).toBe("svg");
  expect(qr.querySelector("path")?.getAttribute("d")).toBeTruthy();
  expect(screen.getByText("https://mac.tail1234.ts.net/pair/code-123")).toBeTruthy();
  expect(screen.getByText(/действует до 15:30/)).toBeTruthy();
  expect(calls.some((c) => c.method === "POST" && c.url === "/api/pair")).toBe(true);

  // Второй запрос: tailscale не настроен — url=null, видна подсказка и код текстом
  pairResp = {
    code: "code-456",
    url: null,
    expires: "2026-11-30 15:35:00",
    hint: "выполните `tailscale serve --bg 4310` и выдайте код снова",
  };
  await user.click(screen.getByRole("button", { name: "Обновить QR для входа" }));
  expect(await screen.findByText(/tailscale serve --bg 4310/)).toBeTruthy();
  expect(screen.getByText("code-456")).toBeTruthy();
  expect(screen.queryByRole("img", { name: "QR-код для входа с телефона" })).toBeNull();
});

test("список входов и «Отозвать все»: загрузка, ошибка с повтором, отзыв с подтверждением", async () => {
  stubPush(false);
  let failSessions = true;
  let sessions: PhoneSession[] = [
    {
      id: 1,
      created: "2026-11-30 14:00:00",
      last_seen: "2026-11-30 14:55:00",
      user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1",
    },
  ];
  const { calls } = mockApi({
    "GET /api/pair/sessions": () =>
      failSessions ? json({ error: "boom", message: "ошибка чтения сессий" }, 500) : json({ items: sessions }),
    "DELETE /api/pair/sessions": () => {
      const revoked = sessions.length;
      sessions = [];
      return json({ revoked });
    },
  });
  const user = userEvent.setup();
  renderBlock();

  // Ошибка и «Повторить»
  expect(await screen.findByText(/ошибка чтения сессий/)).toBeTruthy();
  failSessions = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));

  const list = await screen.findByRole("list", { name: "Входы с телефона" });
  expect(within(list).getByText("iPhone · Safari")).toBeTruthy();
  expect(screen.getByText("входов: 1")).toBeTruthy();

  // «Отмена» в диалоге не отправляет DELETE
  await user.click(screen.getByRole("button", { name: "Отозвать все" }));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Отмена" }));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);

  // Подтверждение отзывает все входы
  await user.click(screen.getByRole("button", { name: "Отозвать все" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Отозвать все" }));
  await waitFor(() => expect(screen.getByText("Активных входов с телефона нет.")).toBeTruthy());
  expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/pair/sessions")).toBe(true);
  expect(screen.getByRole("button", { name: "Отозвать все" }).hasAttribute("disabled")).toBe(true);
});

test("переключатель «Push на этом устройстве»: запрос разрешения, подписка и отписка (Push API подменён)", async () => {
  const push = stubPush(false);
  const { calls } = mockApi({
    "GET /api/pair/sessions": { items: [] },
    "GET /api/push/key": { public_key: VAPID_KEY },
    "POST /api/push/subscribe": { id: 1, count: 1 },
    "DELETE /api/push/subscribe": { removed: true },
  });
  const user = userEvent.setup();
  renderBlock();

  const sw = await screen.findByRole("switch", { name: "Push на этом устройстве" });
  await waitFor(() => expect(sw.hasAttribute("disabled")).toBe(false));
  expect(sw.getAttribute("aria-checked")).toBe("false");

  // Включение: запрашивается разрешение, ключ VAPID, подписка в PushManager и POST /api/push/subscribe
  await user.click(sw);
  await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("true"));
  expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
  expect(push.subscribe).toHaveBeenCalledTimes(1);
  const subArg = push.subscribe.mock.calls[0]![0] as { userVisibleOnly: boolean; applicationServerKey: Uint8Array };
  expect(subArg.userVisibleOnly).toBe(true);
  expect(subArg.applicationServerKey).toBeInstanceOf(Uint8Array);
  expect(subArg.applicationServerKey.length).toBe(65);
  const postSub = calls.find((c) => c.method === "POST" && c.url === "/api/push/subscribe");
  expect(postSub?.body).toEqual(SUB_JSON);

  // Выключение: DELETE /api/push/subscribe { endpoint } и sub.unsubscribe()
  await user.click(sw);
  await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
  expect(push.unsubscribe).toHaveBeenCalledTimes(1);
  const delSub = calls.find((c) => c.method === "DELETE" && c.url === "/api/push/subscribe");
  expect(delSub?.body).toEqual({ endpoint: ENDPOINT });
});

test("push: ошибка сервиса или отсутствие поддержки — показаны понятно", async () => {
  stubPush(false);
  mockApi({
    "GET /api/pair/sessions": { items: [] },
    "GET /api/push/key": () => json({ error: "push_off", message: "web push не настроен: нет ключей VAPID" }, 503),
  });
  const user = userEvent.setup();
  renderBlock();
  const sw = await screen.findByRole("switch", { name: "Push на этом устройстве" });
  await waitFor(() => expect(sw.hasAttribute("disabled")).toBe(false));
  await user.click(sw);
  expect(await screen.findByText(/нет ключей VAPID/)).toBeTruthy();
  expect(sw.getAttribute("aria-checked")).toBe("false");

  cleanup();
  removePushSupport();
  mockApi({ "GET /api/pair/sessions": { items: [] } });
  renderBlock();
  const sw2 = await screen.findByRole("switch", { name: "Push на этом устройстве" });
  expect(sw2.hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(/не поддерживает web push/)).toBeTruthy();
});
