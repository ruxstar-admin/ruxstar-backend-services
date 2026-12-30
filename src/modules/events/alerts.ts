import type { FastifyInstance } from "fastify";
import type { ObjectId, WithId } from "mongodb";
import type { Database, EventDoc } from "../../platform/db.js";
import { notifyEvent } from "../notifications/notify.js";
import { isPublic } from "./rules.js";

const BATCH = 500;

/** Tells everyone who asked about a city that a public event there just went on sale. An event is published once, so they hear once. Logged, never thrown. */
export async function tellCity(app: FastifyInstance, db: Database, event: WithId<EventDoc>): Promise<void> {
  if (!event.venue || !isPublic(event)) return;
  const city = event.venue.city.trim().toLowerCase();
  const when = event.startsAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  try {
    let after: ObjectId | null = null;
    for (;;) {
      const alerts = await db.eventAlerts.find({ city, ...(after ? { _id: { $gt: after } } : {}) }).sort({ _id: 1 }).limit(BATCH).toArray();
      if (!alerts.length) return;
      await notifyEvent(db, app.log, {
        actor: event.vendorId ?? event._id,
        type: "event.updated",
        title: `New event in ${event.venue.city}: ${event.title}`,
        body: `${when} at ${event.venue.name}. You asked for event alerts in ${event.venue.city}.`,
        to: alerts.filter((a) => !event.vendorId?.equals(a.userId)).map((a) => ({ userId: a.userId, link: { screen: "event", id: event._id.toHexString() } })),
      });
      if (alerts.length < BATCH) return;
      after = alerts.at(-1)!._id;
    }
  } catch (err) {
    app.log.warn({ err: (err as Error).message, event: event._id.toHexString() }, "City alerts not sent");
  }
}
