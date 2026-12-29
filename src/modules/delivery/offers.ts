import type { FastifyInstance } from "fastify";
import type { ObjectId } from "mongodb";
import type { Database, DeliveryJobDoc } from "../../platform/db.js";
import { notifyRider } from "../notifications/notify.js";

type Point = { lat: number; lng: number };

/** Partner offers go to at most this many riders at once. */
const OFFER_FANOUT = 100;
/** The nearest free riders see a partner offer first, for this long; then everyone online in the city does. */
const FIRST_RIDERS = 5;
const FIRST_MS = 60_000;

const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** Who sees a new partner offer first: the free riders nearest the shop. Empty, so everyone at once, when that can't be told or few are online. */
export async function firstRiders(db: Database, city: string, shop: Point | null, vendorId: ObjectId, now: Date): Promise<Pick<DeliveryJobDoc, "first" | "openAt">> {
  if (!shop) return {};
  const online = (await db.riderStates.find({ online: true, city }).limit(1000).toArray()).filter((r) => !r._id.equals(vendorId));
  const busy = await db.deliveryJobs.find({ riderId: { $in: online.map((r) => r._id) }, busy: true }, { projection: { riderId: 1 } }).toArray();
  const free = online.filter((r) => r.point && !busy.some((j) => j.riderId!.equals(r._id)));
  if (free.length === 0 || online.length <= FIRST_RIDERS) return {};
  const near = free.map((r) => ({ id: r._id, d: squared(shop, r.point!) })).sort((a, b) => a.d - b.d);
  return { first: near.slice(0, FIRST_RIDERS).map((r) => r.id), openAt: new Date(now.getTime() + FIRST_MS) };
}

/** Good enough to order riders in one city. */
const squared = (a: Point, b: Point) => (a.lat - b.lat) ** 2 + ((a.lng - b.lng) * Math.cos((a.lat * Math.PI) / 180)) ** 2;

/** The part of a query that hides an offer from riders whose turn hasn't come. Offers from before this have no `openAt`. */
export const myTurn = (riderId: ObjectId, now: Date) => ({ $or: [{ openAt: { $exists: false } }, { openAt: { $lte: now } }, { first: riderId }] });

async function tell(app: FastifyInstance, db: Database, job: DeliveryJobDoc, to: ObjectId[]) {
  await notifyRider(db, app.log, {
    to,
    actor: job.vendorId,
    type: "delivery.offer",
    jobId: job._id,
    title: `New delivery: ${inr(job.pay)}`,
    body: `${job.pickup.name} to ${job.drop.city}${job.distanceKm ? `, about ${job.distanceKm} km` : ""}. First to accept gets it.`,
  });
}

async function everyoneElse(db: Database, job: DeliveryJobDoc) {
  const told = [...(job.first ?? []), ...job.passedBy, job.vendorId];
  const riders = await db.riderStates.find({ online: true, city: job.city, _id: { $nin: told } }, { projection: { _id: 1 } }).limit(OFFER_FANOUT).toArray();
  return riders.map((r) => r._id);
}

/** Alerts the riders a new partner offer goes to first. */
export const tellFirst = async (app: FastifyInstance, db: Database, job: DeliveryJobDoc) => tell(app, db, job, job.first ?? (await everyoneElse(db, job)));

/**
 * Alerts everyone else once an offer's first minute is over. Run when any rider in the city looks at their offers, which open apps do
 * every few seconds, and by the 10-minute job; whoever clears `openAt` sends the alerts, so they go out once.
 */
export async function openOffers(app: FastifyInstance, db: Database, city?: string, now = new Date()) {
  const due = { carrier: "partner" as const, status: "offered" as const, openAt: { $lte: now }, offerUntil: { $gt: now }, ...(city ? { city } : {}) };
  for (;;) {
    const job = await db.deliveryJobs.findOneAndUpdate(due, { $unset: { openAt: "" } });
    if (!job) return;
    await tell(app, db, job, await everyoneElse(db, job));
  }
}
