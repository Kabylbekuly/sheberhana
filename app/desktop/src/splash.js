// Экран, пока службы нет: «запускаю…» или ошибка с кнопкой «Повторить».
// Страница — data: URL без скриптов; кнопка — ссылка на RETRY_URL, её ловит will-navigate в main.js.

export const RETRY_URL = "sheberhana-desktop://retry";

const LOGO = `<svg viewBox="0 0 64 64" width="72" height="72" aria-hidden="true">
  <rect width="64" height="64" rx="14" fill="#f5b72f"/>
  <path d="M12 44 H52 M20 44 C28 44 28 22 36 22 H44" fill="none" stroke="#17181b" stroke-width="6" stroke-linecap="round"/>
  <circle cx="44" cy="22" r="6" fill="#f5b72f" stroke="#17181b" stroke-width="5"/>
</svg>`;

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** HTML экрана; state: "starting" | "error". */
export function splashHtml({ state, origin, message }) {
  const starting = state === "starting";
  const title = starting ? "Запускаю службу…" : "Служба не запустилась";
  const body = starting
    ? `<p class="muted">Sheberhana не отвечала на ${esc(origin)} — поднимаю её, как <code>sheberhana start</code>.</p><div class="bar"><span></span></div>`
    : `<p class="err">${esc(message ?? "неизвестная ошибка")}</p><p><a class="btn" href="${RETRY_URL}">Повторить</a></p>`;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Sheberhana</title>
<style>
  :root { color-scheme: dark; }
  html, body { height: 100%; margin: 0; }
  body { background: #17181b; color: #e8e6e1; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    display: grid; place-items: center; -webkit-user-select: none; user-select: none; }
  main { max-width: 440px; padding: 24px; text-align: center; }
  h1 { font-size: 20px; font-weight: 600; margin: 20px 0 8px; }
  .muted { color: #a19e97; margin: 0; }
  .err { color: #f2a7a0; margin: 0 0 20px; -webkit-user-select: text; user-select: text; }
  code { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; color: #e8e6e1; }
  .btn { display: inline-block; padding: 8px 18px; border-radius: 8px; background: #f5b72f; color: #17181b;
    font-weight: 600; text-decoration: none; }
  .btn:hover { background: #ffc94d; }
  .btn:focus-visible { outline: 2px solid #e8e6e1; outline-offset: 2px; }
  .bar { margin: 24px auto 0; width: 160px; height: 3px; border-radius: 2px; background: #2a2b30; overflow: hidden; }
  .bar span { display: block; width: 40%; height: 100%; background: #f5b72f; animation: slide 1.2s ease-in-out infinite; }
  @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
  @media (prefers-reduced-motion: reduce) { .bar span { animation: none; width: 100%; opacity: .5; } }
</style></head>
<body><main>${LOGO}<h1>${title}</h1>${body}</main></body></html>`;
}

export function splashUrl(opts) {
  return `data:text/html;charset=utf-8,${encodeURIComponent(splashHtml(opts))}`;
}
