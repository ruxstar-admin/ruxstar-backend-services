import type { FastifyBaseLogger } from "fastify";
import type { ObjectId } from "mongodb";
import type { PushMessage, PushSender } from "../../adapters/push.js";
import type { AlertKind, Database } from "../../platform/db.js";

/**
 * The notify helpers are called from many modules with just the database and a logger, so the sender is set
 * once, when the app is built.
 */
let target: { db: Database; sender: PushSender; log: FastifyBaseLogger; riders: PushSender } | null = null;

export function usePush(db: Database, sender: PushSender, log: FastifyBaseLogger, riders: PushSender): void {
  target = { db, sender, log, riders };
}

/** `about` names the kind of alert, for people who turned that kind off. Without it, it always goes out. */
export type Push = Omit<PushMessage, "to"> & { about?: AlertKind };

/**
 * Sends a phone notification to every app install these people are signed in on. It runs after the request
 * has answered and never throws: a missed notification must not undo what caused it. Tokens of removed apps
 * are forgotten. What is about deliveries also reaches the Ruxstar Delivery app, which has its own installs and sender.
 */
export function pushTo(userIds: ObjectId[], { about, ...push }: Push): Promise<void> {
  if (!target || userIds.length === 0) return Promise.resolve();
  const { db, sender, log, riders } = target;
  const forRiders = push.data.screen?.startsWith("delivery_");
  return (async () => {
    try {
      const now = new Date();
      const muted = about ? await db.users.find({ _id: { $in: userIds }, mutedAlerts: about }, { projection: { _id: 1 } }).toArray() : [];
      const wanted = muted.length ? userIds.filter((id) => !muted.some((u) => u._id.equals(id))) : userIds;
      if (!wanted.length) return;
      const sessions = await db.sessions
        .find(
          { userId: { $in: wanted }, client: forRiders ? { $in: ["app", "delivery"] } : "app", revokedAt: null, expiresAt: { $gt: now }, pushToken: { $type: "string" } },
          { projection: { pushToken: 1, client: 1, fullScreenOffers: 1 } },
        )
        .toArray();
      const { urgent, ...plain } = push;
      const to = (client: "app" | "delivery") => [...new Set(sessions.filter((s) => s.client === client).map((s) => s.pushToken!))];
      const drawsOffers = new Set(sessions.filter((s) => s.fullScreenOffers).map((s) => s.pushToken!));
      const [phones, riderPhones] = [to("app"), to("delivery")];
      const gone = (
        await Promise.all([
          phones.length ? sender.send(phones.map((t) => ({ to: t, ...plain }))) : [],
          riderPhones.length ? riders.send(riderPhones.map((t) => ({ to: t, ...plain, ...(urgent ? { urgent, ...(drawsOffers.has(t) ? { fullScreen: true } : {}) } : {}) }))) : [],
        ])
      ).flat();
      if (gone.length) await db.sessions.updateMany({ pushToken: { $in: gone } }, { $set: { pushToken: null, updatedAt: now } });
    } catch (err) {
      log.warn({ err: (err as Error).message }, "Push notification failed");
    }
  })();
}
