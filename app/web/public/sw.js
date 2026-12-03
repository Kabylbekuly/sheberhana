// Service worker sheberhana: только web push (страницы и запросы не кэшируются).

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function safeUrl(raw) {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
}

function parsePayload(data) {
  if (!data) return { title: "sheberhana", body: "", url: "/" };
  try {
    const json = data.json();
    if (json && typeof json === "object") {
      return {
        id: json.id ?? null,
        kind: typeof json.kind === "string" ? json.kind : null,
        title: typeof json.title === "string" && json.title ? json.title : "sheberhana",
        body: typeof json.body === "string" ? json.body : "",
        url: safeUrl(json.url),
        task_id: typeof json.task_id === "string" ? json.task_id : null,
      };
    }
  } catch {
    // не JSON — пробуем как обычный текст
  }
  try {
    return { title: "sheberhana", body: String(data.text() || ""), url: "/" };
  } catch {
    return { title: "sheberhana", body: "", url: "/" };
  }
}

self.addEventListener("push", (event) => {
  const payload = parsePayload(event.data);
  const options = {
    body: payload.body,
    icon: "/icon.svg",
    badge: "/icon.svg",
    data: {
      url: payload.url,
      id: payload.id ?? null,
      kind: payload.kind ?? null,
      task_id: payload.task_id ?? null,
    },
  };
  if (payload.id != null) options.tag = `sheberhana-${payload.id}`;
  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rel = safeUrl(event.notification.data && event.notification.data.url);
  const target = new URL(rel, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (typeof client.url === "string" && client.url.startsWith(self.location.origin)) {
          const nav = typeof client.navigate === "function" ? client.navigate(target).catch(() => client) : Promise.resolve(client);
          return nav.then((c) => (c && typeof c.focus === "function" ? c.focus() : undefined));
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
