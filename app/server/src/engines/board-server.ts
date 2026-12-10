import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { boardApprove } from "../ratings/stars.ts";
import type { EngineJob } from "./types.ts";

/**
 * Доска для модели — общая для всех движков (claude, codex, antigravity).
 *
 * Рядом с файлом задачи кладётся скрипт `sheber` (claude-board.sh), который curl-ом шлёт команду на одноразовый
 * адрес 127.0.0.1 этого запуска. Адрес и токен — только в окружении процесса движка. Права ролей проверяет
 * сервис (`boardCommand`), а не скрипт. Окружение процессов у движков своё и сюда не вынесено.
 */

/** Исходник скрипта доски, который копируется рядом с файлом задачи. */
export const BOARD_SCRIPT = new URL("./claude-board.sh", import.meta.url);

export type Answer = { ok: boolean; message: string };

/** Предел тела запроса к доске: больше — 413, тело не копится в памяти сервиса. */
export const BOARD_BODY_LIMIT = 1024 * 1024;

/** Ответ 500 модели: текст исключения сервиса к ней не уходит. */
export const BOARD_FAILED = "сбой сервиса при выполнении команды — подробности в журнале сервиса";

/**
 * Путь скрипта доски для задания: рядом с выгруженным файлом задачи. Без файла задачи (проверка связи,
 * планирование) — своя папка пользователя во временной; `installBoardScript` проверит, что она его и закрыта.
 */
export function boardScript(job: EngineJob): string {
  const dir = job.taskFile ? path.dirname(job.taskFile) : path.join(os.tmpdir(), `sheberhana-board-${process.getuid?.() ?? 0}`);
  return path.join(dir, "sheber");
}

const ALLOWED: Record<string, string[]> = {
  worker: ["note", "hold", "done", "expand-scope", "discover", "search"],
  reviewer: ["note", "approve", "reject", "search"],
  lead: ["note", "hold"],
};

/**
 * Команда модели (поля формы: cmd, id, text, path, scope, body, priority, area, stars) → действие session.
 * Договор: только своя задача (expand-scope и discover можно без id); линзе (`job.readOnly`) — отказ во всех
 * командах у любого движка; набор команд — по роли; отказ — ok:false с причиной на русском.
 * Исключение из session не ловится — его превращает в 500 `startBoard`.
 */
export async function boardCommand(job: EngineJob, f: URLSearchParams): Promise<Answer> {
  const cmd = f.get("cmd") ?? "";
  const id = f.get("id") ?? "";
  const text = f.get("text") ?? "";
  const selfScoped = cmd === "expand-scope" || cmd === "discover" || cmd === "search";
  if (!job.taskId || (selfScoped ? id !== "" && id !== job.taskId : id !== job.taskId)) {
    return { ok: false, message: `можно только свою задачу ${job.taskId ?? "(нет)"}` };
  }
  if (job.readOnly) return { ok: false, message: `${cmd}: линза только читает — команд доски у неё нет` };
  if (!(ALLOWED[job.role] ?? []).includes(cmd)) {
    const why = job.role === "worker"
      ? "исполнитель не выносит решение проверки по своей задаче"
      : job.role === "reviewer"
        ? "проверяющий не закрывает задачу и не ставит её на паузу — только approve или reject"
        : `команда ${cmd} недоступна`;
    return { ok: false, message: `${cmd}: ${why}` };
  }
  const s = job.session;
  switch (cmd) {
    case "note":
      return text.trim() ? s.note(text) : { ok: false, message: "note: пустой текст" };
    case "hold":
      return text.trim() ? s.hold(text) : { ok: false, message: "hold: нужна причина" };
    case "done":
      return s.done();
    case "expand-scope": {
      if (!s.expandScope) return { ok: false, message: "expand-scope: команда недоступна в этой сессии" };
      const p = (f.get("path") ?? "").trim();
      if (!p) return { ok: false, message: "expand-scope: нужен путь" };
      if (!text.trim()) return { ok: false, message: "expand-scope: нужна причина (--reason)" };
      return s.expandScope(p, text);
    }
    case "discover": {
      if (!s.discover) return { ok: false, message: "discover: команда недоступна в этой сессии" };
      if (!text.trim()) return { ok: false, message: "discover: нужен заголовок задачи" };
      const scope = (f.get("scope") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      const body = f.get("body") ?? "";
      const priority = (f.get("priority") ?? "").trim();
      const area = (f.get("area") ?? "").trim();
      return s.discover({
        title: text,
        scope,
        ...(body.trim() !== "" ? { body } : {}),
        ...(priority !== "" ? { priority } : {}),
        ...(area !== "" ? { area } : {}),
      });
    }
    case "search": {
      if (!s.search) return { ok: false, message: "search: команда недоступна в этой сессии" };
      if (!text.trim()) return { ok: false, message: 'search: нужен запрос, например: sheber search "слова из задачи"' };
      const raw = (f.get("limit") ?? "").trim();
      if (raw !== "" && !/^\d+$/.test(raw)) return { ok: false, message: "search: --limit — целое число" };
      return raw !== "" ? s.search(text, Number(raw)) : s.search(text);
    }
    case "approve":
      return boardApprove(s, text, f.get("stars"));
    case "reject":
      return text.trim() ? s.reject(text) : { ok: false, message: "reject: нужны замечания" };
  }
  return { ok: false, message: `неизвестная команда ${cmd}` };
}

/**
 * Одноразовый адрес доски на 127.0.0.1 (порт выбирает ОС) для одного запуска.
 * Договор ответов: не POST или неверный `Authorization: Bearer <token>` — 401; тело больше `BOARD_BODY_LIMIT` — 413;
 * ok — 200; отказ — 409 с причиной; исключение — 500 с общим текстом `BOARD_FAILED` (сама ошибка — в лог сервиса).
 * Тело ответа — text/plain. Обрыв клиента посреди тела — ответ закрыт, команда не выполняется.
 * `close()` рвёт и открытые соединения.
 */
export async function startBoard(job: EngineJob, token: string): Promise<{ url: string; close(): void }> {
  const server = http.createServer((req, res) => {
    const reply = (code: number, message: string) => {
      res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
      res.end(message);
    };
    const auth = req.headers.authorization ?? "";
    const want = Buffer.from(`Bearer ${token}`);
    const got = Buffer.from(auth);
    if (req.method !== "POST" || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      reply(401, "нет доступа");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    // обрыв клиента посреди тела: без слушателя 'error' уронил бы сервис; ответ закрываем, команду не выполняем
    req.on("error", () => {
      chunks.length = 0;
      res.destroy();
    });
    req.on("data", (c: Buffer) => {
      if (tooBig) return;
      size += c.length;
      if (size <= BOARD_BODY_LIMIT) {
        chunks.push(c);
        return;
      }
      // дальше тело не копим (дочитываем вхолостую, чтобы клиент получил ответ, а не обрыв)
      tooBig = true;
      chunks.length = 0;
    });
    req.on("end", () => {
      if (tooBig) {
        reply(413, `тело запроса больше ${BOARD_BODY_LIMIT} байт`);
        return;
      }
      boardCommand(job, new URLSearchParams(Buffer.concat(chunks).toString("utf8"))).then(
        (a) => reply(a.ok ? 200 : 409, a.message),
        (e) => {
          // подробности (пути, SQL) — только в лог сервиса, модели — общий текст
          console.error(`доска ${job.taskId ?? "(нет)"}: ${e instanceof Error ? e.message : String(e)}`);
          reply(500, BOARD_FAILED);
        },
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/**
 * Скрипт доски по пути `file` (0o755): запись во временный файл рядом и rename — соседние запуски не мешают,
 * на месте всегда целый файл; при сбое записи временный файл удаляется. Папка создаётся с 0o700; уже
 * существующая должна быть папкой (не ссылкой) этого пользователя, закрытой на запись для всех (o+w), — иначе отказ.
 * `source` — для тестов, по умолчанию `BOARD_SCRIPT`.
 */
export async function installBoardScript(file: string, source: URL | string = BOARD_SCRIPT): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o002) !== 0) {
    throw new Error(`папка доски ${dir} чужая или открыта на запись другим`);
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const data = await fs.readFile(source);
  // created: файл tmp наш (wx его создал); при EEXIST чужой файл с тем же именем не трогаем
  let created = false;
  try {
    const h = await fs.open(tmp, "wx", 0o755);
    created = true;
    try {
      await h.writeFile(data);
    } finally {
      await h.close();
    }
    await fs.rename(tmp, file);
  } catch (e) {
    if (created) {
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        /* исходная ошибка важнее сбоя уборки */
      }
    }
    throw e;
  }
}

/**
 * Простая очередь событий: производитель — процесс и отмена, потребитель — run().
 * Договор: после `end` очередь закрыта (`closed`), дальнейшие push молча отбрасываются; `drain` отдаёт
 * события по порядку и завершается сразу после `end`.
 */
export class Channel {
  private items: (EngineEvent | (() => void))[] = [];
  private waiting: (() => void) | null = null;
  closed = false;
  push(e: EngineEvent): void {
    if (this.closed) return;
    this.items.push(e);
    if (e.type === "end") this.closed = true;
    this.waiting?.();
    this.waiting = null;
  }
  /**
   * Действие в очереди событий: выполнится, когда получатель разберёт всё, что пришло раньше (for await тянет
   * следующее событие только после обработки прежнего). Так ответ инструмента не обгоняет шаг своего вызова.
   */
  defer(fn: () => void): void {
    if (this.closed) return;
    this.items.push(fn);
    this.waiting?.();
    this.waiting = null;
  }
  async *drain(): AsyncGenerator<EngineEvent> {
    for (;;) {
      const e = this.items.shift();
      if (typeof e === "function") {
        try {
          e();
        } catch {
          /* получатель ответа — справка: поток событий важнее */
        }
        continue;
      }
      if (e) {
        yield e;
        if (e.type === "end") return;
        continue;
      }
      await new Promise<void>((r) => (this.waiting = r));
    }
  }
}

/** Сигнал всей группе процессов движка (они стартуют с detached); нет pid или группы — ничего. */
export function killGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    /* группы уже нет */
  }
}
