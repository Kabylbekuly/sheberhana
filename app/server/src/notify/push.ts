import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { isPushServiceUrl } from "@sheberhana/shared";
import type { Notification, NotificationChannels } from "@sheberhana/shared";
import { deletePushSubscription, listPushSubscriptions } from "../db/notifications.ts";
import type { PushSubscriptionRow } from "../db/notifications.ts";
import type { NotificationChannelSink } from "./channels.ts";

// Web push без зависимостей: подпись VAPID (RFC 8292, ES256) и шифрование aes128gcm (RFC 8291, RFC 8188)
// на node:crypto. Ключи VAPID — файл JWK 0600 в SHEBERHANA_HOME, создаётся при первом запуске.

export interface VapidKeys {
  /** Открытый ключ P-256 без сжатия (65 байт), base64url — `applicationServerKey` браузера. */
  publicKey: string;
  privateKey: crypto.KeyObject;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function rawPublicKey(jwk: crypto.JsonWebKey): Buffer {
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
}

function keysFromJwk(jwk: crypto.JsonWebKey): VapidKeys {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || !jwk.x || !jwk.y) throw new Error("ключ VAPID не P-256");
  return { publicKey: b64url(rawPublicKey(jwk)), privateKey: crypto.createPrivateKey({ key: jwk, format: "jwk" }) };
}

/**
 * Новые ключи — атомарно: запись во временный файл 0600 рядом и link() на место.
 * link не перезаписывает: если файл уже появился (второй процесс), возвращается EEXIST и берётся он.
 */
function createVapidFile(file: string): void {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(privateKey.export({ format: "jwk" })) + "\n", { mode: 0o600, flag: "wx" });
    fs.linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Ошибка содержимого файла ключей (а не доступа к нему): только её чиним заменой ключей. */
class VapidFileCorrupt extends Error {}

/**
 * Прочитать ключи. Ошибки файловой системы (нет доступа, chmod чужого файла — EPERM и т.п.) пробрасываются как есть:
 * рабочие ключи из-за них не заменяются. Битое содержимое — `VapidFileCorrupt`.
 */
function readVapidFile(file: string): VapidKeys {
  if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  const text = fs.readFileSync(file, "utf8");
  try {
    return keysFromJwk(JSON.parse(text) as crypto.JsonWebKey);
  } catch {
    // текст ошибки разбора (JSON.parse) может содержать фрагмент файла, в том числе ключа d — в лог не идёт
    throw new VapidFileCorrupt("не JSON или не ключ P-256");
  }
}

/** Свободное имя для битого файла: `<file>.bad`, занято — `<file>.bad.1`, `.bad.2`…; прошлые не затираются. */
function badFileName(file: string): string {
  if (!fs.existsSync(`${file}.bad`)) return `${file}.bad`;
  for (let i = 1; ; i++) if (!fs.existsSync(`${file}.bad.${i}`)) return `${file}.bad.${i}`;
}

/**
 * Ключи VAPID из файла; нет файла — создать (права 0600). Права шире — сузить до 0600.
 * Файл битый (пустой, не JSON, не P-256) — отложить его в `<file>.bad` и создать новые ключи:
 * старые подписки телефонов с новым ключом не сработают (служба push ответит 4xx), их переподпишет сайт.
 * Ошибки доступа (EACCES, EPERM…) не чинятся заменой: пробрасываются, сервис стартует без push.
 */
export function loadOrCreateVapidKeys(file: string, log?: (msg: string) => void): VapidKeys {
  if (!fs.existsSync(file)) createVapidFile(file);
  try {
    return readVapidFile(file);
  } catch (err) {
    if (!(err instanceof VapidFileCorrupt)) throw err;
    const bad = badFileName(file);
    log?.(`push: файл ключей VAPID повреждён (${err.message}), отложен в ${bad}, созданы новые ключи`);
    fs.renameSync(file, bad);
    createVapidFile(file);
    return readVapidFile(file);
  }
}

/** Заголовок `Authorization: vapid t=<JWT>, k=<ключ>` для службы push по адресу подписки. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, nowSec: number): string {
  const aud = new URL(endpoint).origin;
  const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject })));
  const data = `${header}.${claims}`;
  const sig = crypto.sign("sha256", Buffer.from(data), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${data}.${b64url(sig)}, k=${keys.publicKey}`;
}

function hkdf(ikm: Buffer, salt: Buffer, info: Buffer, len: number): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));
}

/**
 * Предел открытого текста: службы push принимают тело до 4096 байт, из них заголовок aes128gcm —
 * 86 байт (salt 16 + rs 4 + idlen 1 + ключ 65), разделитель записи 1 и тег GCM 16. Одна запись при этом меньше rs=4096.
 */
export const PUSH_MAX_PLAINTEXT = 4096 - 86 - 1 - 16;

/**
 * Тело сообщения push, зашифрованное для подписки (aes128gcm, одна запись).
 * `ephemeral` и `salt` — для тестов; по умолчанию новые на каждое сообщение.
 */
export function encryptPushPayload(
  payload: Buffer,
  sub: { p256dh: string; auth: string },
  opts?: { ephemeral?: crypto.ECDH; salt?: Buffer },
): Buffer {
  const uaPublic = Buffer.from(sub.p256dh, "base64url");
  const authSecret = Buffer.from(sub.auth, "base64url");
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("p256dh подписки — не ключ P-256");
  if (authSecret.length < 16) throw new Error("auth подписки короче 16 байт");
  if (payload.length > PUSH_MAX_PLAINTEXT) throw new Error(`сообщение push длиннее ${PUSH_MAX_PLAINTEXT} байт`);
  const ecdh = opts?.ephemeral ?? crypto.createECDH("prime256v1");
  if (!opts?.ephemeral) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = opts?.salt ?? crypto.randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hkdf(shared, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02 — разделитель последней записи (RFC 8188)
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** Запрос к службе push: что отправить и куда. Отправку подменяют в тестах. */
export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
}

export type PushSend = (req: PushRequest) => Promise<{ status: number }>;

const fetchSend: PushSend = async ({ endpoint, headers, body }) => {
  // redirect: "error" — заголовок Authorization VAPID не уходит на чужой адрес по перенаправлению
  const res = await fetch(endpoint, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15000) });
  await res.arrayBuffer().catch(() => undefined);
  return { status: res.status };
};

/** Что видит телефон: заголовок, текст и адрес страницы (service worker сайта открывает `url`). */
export function pushMessage(n: Notification): Buffer {
  const build = (title: string, body: string) =>
    Buffer.from(JSON.stringify({ id: n.id, kind: n.kind, title, body, url: n.url, task_id: n.task_id ?? null }));
  let title = n.title;
  let body = n.text;
  let out = build(title, body);
  // длинное уведомление укорачивается до предела записи, а не теряется на службе push (сначала текст, потом заголовок)
  // лишнее считается в байтах JSON, а режем по символам: кириллица — 2 байта, эмодзи — 4, экранирование — больше,
  // поэтому срезаем символы с конца, пока не наберём нужное число байт (иначе русский текст пропадал целиком)
  const shorten = (s: string, over: number): string => {
    const chars = [...s];
    let removed = 0;
    // байты символа внутри JSON-строки (без обрамляющих кавычек): «"» и «\» — по 2, управляющие — до 6
    while (chars.length > 0 && removed < over) removed += Buffer.byteLength(JSON.stringify(chars.pop()!)) - 2;
    return chars.length > 0 ? `${chars.join("")}…` : "";
  };
  while (out.length > PUSH_MAX_PLAINTEXT && (body.length > 0 || title.length > 0)) {
    const over = out.length - PUSH_MAX_PLAINTEXT + Buffer.byteLength("…");
    if (body.length > 0) body = shorten(body, Math.max(over, 16));
    else title = shorten(title, Math.max(over, 16));
    out = build(title, body);
  }
  return out;
}

export interface PushChannelOptions {
  db: DatabaseSync;
  keys: VapidKeys;
  /** `sub` в JWT VAPID — контакт отправителя (mailto: или https:). */
  subject?: string;
  send?: PushSend;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface PushChannel {
  sink: NotificationChannelSink;
  /** Отправить одно уведомление во все подписки (ждёт ответы служб push). */
  deliver(n: Notification): Promise<void>;
}

/**
 * Канал web push: то, что правило пускает в браузер или в Telegram (вопрос агента, сбой, готово к приёмке),
 * уходит во все сохранённые подписки. В тихие часы оба флага сняты — push молчит. 404/410 — подписка удалена.
 */
export function createPushChannel(opts: PushChannelOptions): PushChannel {
  const { db, keys } = opts;
  const subject = opts.subject ?? "mailto:sheberhana@localhost";
  const send = opts.send ?? fetchSend;
  const now = opts.now ?? (() => Date.now());

  async function deliverOne(sub: PushSubscriptionRow, payload: Buffer): Promise<void> {
    // подписки, сохранённые до списка служб, или вписанные в базу руками, — не на известную службу: не стучимся
    if (!isPushServiceUrl(sub.endpoint)) {
      opts.log?.(`push: адрес подписки не известной службы push, пропущен (${sub.id})`);
      return;
    }
    const body = encryptPushPayload(payload, sub);
    const res = await send({
      endpoint: sub.endpoint,
      headers: {
        authorization: vapidAuthorization(sub.endpoint, keys, subject, Math.floor(now() / 1000)),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: "high",
      },
      body,
    });
    if (res.status === 404 || res.status === 410) deletePushSubscription(db, sub.endpoint);
    else if (res.status >= 300) opts.log?.(`push: служба ответила ${res.status} (${new URL(sub.endpoint).host})`);
  }

  async function deliver(n: Notification): Promise<void> {
    const payload = pushMessage(n);
    await Promise.all(
      listPushSubscriptions(db).map((sub) =>
        deliverOne(sub, payload).catch((err: unknown) => opts.log?.(`push: не отправлено — ${String(err)}`)),
      ),
    );
  }

  return {
    deliver,
    sink: {
      name: "push",
      send(n: Notification, channels: NotificationChannels): Promise<void> | void {
        if (!channels.browser && !channels.telegram) return;
        return deliver(n);
      },
    },
  };
}
