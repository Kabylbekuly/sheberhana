// Sheberhana как программа: окно Electron на службу sheberhana (127.0.0.1:<порт>).
// Своего сервера нет: служба жива — окно сразу на неё; нет — запуск как `sheberhana start` и экран «запускаю…».
// Вход — одноразовой ссылкой по токену владельца, как `sheberhana open`; токен и код ссылки не логируются.
import { app, BrowserWindow, Menu, screen, session, shell } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isExternalUrl, isHealthy, isServiceUrl, ownerLoginUrl, serviceConfig, startService, waitHealthy } from "./service.js";
import { splashUrl, RETRY_URL } from "./splash.js";
import { loadState, saveState, visibleOn } from "./window-state.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const iconPng = path.join(here, "..", "build", "icon.png");
const cfg = serviceConfig();

app.setName("Sheberhana");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  /** @type {BrowserWindow | null} */
  let win = null;
  let connecting = false;

  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  // Любое окно и любое содержимое: только служба внутри, остальное — в системный браузер.
  app.on("web-contents-created", (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (isServiceUrl(cfg, url)) return { action: "allow", overrideBrowserWindowOptions: windowOptions() };
      if (isExternalUrl(url)) setImmediate(() => void shell.openExternal(url));
      return { action: "deny" };
    });
    contents.on("will-navigate", (event, url) => {
      if (isServiceUrl(cfg, url)) return;
      event.preventDefault();
      if (url === RETRY_URL) void connect();
      else if (isExternalUrl(url)) void shell.openExternal(url);
    });
    contents.on("will-redirect", (event, url) => {
      if (!isServiceUrl(cfg, url)) event.preventDefault();
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });

  function windowOptions() {
    return {
      backgroundColor: "#17181b",
      title: "Sheberhana",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: true,
      },
    };
  }

  function createWindow() {
    const dir = app.getPath("userData");
    const state = loadState(dir);
    const placed = visibleOn(state, screen.getAllDisplays());
    win = new BrowserWindow({
      ...windowOptions(),
      width: state.width,
      height: state.height,
      ...(placed ? { x: state.x, y: state.y } : {}),
      minWidth: 480,
      minHeight: 360,
      show: false,
    });
    if (state.maximized) win.maximize();
    win.once("ready-to-show", () => win?.show());

    let timer;
    const remember = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!win || win.isDestroyed()) return;
        saveState(dir, { ...win.getNormalBounds(), maximized: win.isMaximized() });
      }, 400);
    };
    win.on("resize", remember);
    win.on("move", remember);
    win.on("close", () => {
      clearTimeout(timer);
      if (win && !win.isDestroyed()) saveState(dir, { ...win.getNormalBounds(), maximized: win.isMaximized() });
    });
    win.on("closed", () => {
      win = null;
    });

    // служба пропала посреди работы (перезапуск, сбой) — снова проверка и экран «запускаю…»
    win.webContents.on("did-fail-load", (_e, code, _desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && isServiceUrl(cfg, url)) void connect();
    });

    void connect();
  }

  /** Проверить службу, при надобности запустить и открыть окно уже вошедшим. */
  async function connect() {
    if (connecting || !win) return;
    connecting = true;
    try {
      if (!(await isHealthy(cfg))) {
        await show(splashUrl({ state: "starting", origin: cfg.origin }));
        try {
          await startService(cfg);
        } catch (err) {
          await show(splashUrl({ state: "error", origin: cfg.origin, message: err.message }));
          return;
        }
        if (!(await waitHealthy(cfg))) {
          await show(splashUrl({ state: "error", origin: cfg.origin, message: `служба не ответила на ${cfg.origin}/api/health за 30 с — смотрите sheberhana logs` }));
          return;
        }
      }
      const url = (await ownerLoginUrl(cfg)) ?? `${cfg.origin}/`;
      await show(url);
    } finally {
      connecting = false;
    }
  }

  async function show(url) {
    if (!win || win.isDestroyed()) return;
    try {
      await win.loadURL(url);
    } catch {
      // ошибка загрузки уже обработана в did-fail-load
    }
  }

  function buildMenu() {
    const template = [
      { role: "appMenu" },
      { role: "fileMenu" },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { label: "Reconnect to Service", click: () => void connect() },
          { type: "separator" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  app.whenReady().then(() => {
    // разрешения сайта: буфер обмена, уведомления и полный экран — только самой службе
    const allowed = new Set(["clipboard-sanitized-write", "clipboard-read", "notifications", "fullscreen"]);
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
      callback(allowed.has(permission) && isServiceUrl(cfg, wc.getURL()));
    });
    if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(iconPng);
    buildMenu();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
