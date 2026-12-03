import type { FastifyInstance, FastifyReply } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PushKeySchema, PushSubscribeResultSchema, PushSubscriptionInputSchema } from "@sheberhana/shared";
import type { ApiError } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { nowSecond } from "../core/time.ts";
import { deletePushSubscription, listPushSubscriptions, savePushSubscription } from "../db/notifications.ts";
import type { VapidKeys } from "../notify/push.ts";
import { parseBody } from "./errors.ts";

// Подписка браузера (телефона) на web push. Модуль без `register`: app.ts подключает его сам с ключами VAPID.

const UnsubscribeSchema = z.object({ endpoint: z.string().min(1) });

function notConfigured(reply: FastifyReply) {
  const body: ApiError = { error: "push_off", message: "web push не настроен: нет ключей VAPID" };
  return reply.code(503).send(body);
}

export function registerPush(app: FastifyInstance, opts: { db: DatabaseSync; keys: VapidKeys | undefined }): void {
  const { db, keys } = opts;

  app.get("/api/push/key", async (_req, reply) => {
    if (!keys) return notConfigured(reply);
    return PushKeySchema.parse({ public_key: keys.publicKey });
  });

  app.post("/api/push/subscribe", async (req, reply) => {
    if (!keys) return notConfigured(reply);
    const sub = parseBody(PushSubscriptionInputSchema, req.body);
    // в журнал — только служба: адрес подписки и ключи (auth — секрет) туда не попадают
    setAuditMeta(req, { details: { host: new URL(sub.endpoint).host } });
    const row = savePushSubscription(db, { endpoint: sub.endpoint, ...sub.keys }, nowSecond());
    return PushSubscribeResultSchema.parse({ id: row.id, count: listPushSubscriptions(db).length });
  });

  app.delete("/api/push/subscribe", async (req) => {
    const { endpoint } = parseBody(UnsubscribeSchema, req.body);
    setAuditMeta(req, { details: { host: URL.canParse(endpoint) ? new URL(endpoint).host : "" } });
    return { removed: deletePushSubscription(db, endpoint) };
  });
}
