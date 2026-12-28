import type { FastifyInstance } from "fastify";
import type { Collection, Document } from "mongodb";
import type { Database, PaymentDoc } from "../../platform/db.js";
import { syncApptPayment } from "../appointments/orders.js";
import { syncCoachingPayment } from "../coaching/orders.js";
import { syncEventPayment } from "../events/orders.js";
import { syncGigPayment } from "../gigs/orders.js";
import { syncGymPayment } from "../gym/orders.js";
import { syncHallPayment } from "../halls/orders.js";
import { syncPayment } from "../pod/orders.js";
import { syncShopPayment } from "../shop/orders.js";
import { syncStayPayment } from "../stays/orders.js";
import { syncTurfPayment } from "../turf/orders.js";

type AnyDoc = Document & { _id: import("mongodb").ObjectId; status: string; createdAt: Date; payment?: PaymentDoc | null; payments?: PaymentDoc[]; refund?: unknown; refunds?: unknown[] };

export interface PaidModule {
  key: "pod" | "events" | "coaching" | "turf" | "stays" | "shop" | "gigs" | "appointments" | "halls" | "gym";
  coll: (db: Database) => Collection<AnyDoc>;
  /** One payment, or (halls) one per Cashfree order. */
  path: "payment" | "payments";
  sync: (app: FastifyInstance, db: Database, doc: AnyDoc) => Promise<AnyDoc>;
}

const as = (coll: unknown) => coll as Collection<AnyDoc>;
const by = (sync: unknown) => sync as PaidModule["sync"];

/** Everything customers pay for. Grocery orders are shop orders; clinics and salons are appointments. */
export const PAID_MODULES: PaidModule[] = [
  { key: "pod", coll: (db) => as(db.podOrders), path: "payment", sync: by(syncPayment) },
  { key: "events", coll: (db) => as(db.eventOrders), path: "payment", sync: by(syncEventPayment) },
  { key: "coaching", coll: (db) => as(db.coachingOrders), path: "payment", sync: by(syncCoachingPayment) },
  { key: "turf", coll: (db) => as(db.turfBookings), path: "payment", sync: by(syncTurfPayment) },
  { key: "stays", coll: (db) => as(db.staysReservations), path: "payment", sync: by(syncStayPayment) },
  { key: "shop", coll: (db) => as(db.shopOrders), path: "payment", sync: by(syncShopPayment) },
  { key: "gigs", coll: (db) => as(db.gigOrders), path: "payment", sync: by(syncGigPayment) },
  { key: "appointments", coll: (db) => as(db.apptBookings), path: "payment", sync: by(syncApptPayment) },
  { key: "halls", coll: (db) => as(db.hallBookings), path: "payments", sync: by(syncHallPayment) },
  { key: "gym", coll: (db) => as(db.gymMemberships), path: "payment", sync: by(syncGymPayment) },
];

export const paymentsOf = (doc: AnyDoc): PaymentDoc[] => doc.payments ?? (doc.payment ? [doc.payment] : []);

export interface PaymentEvent {
  gatewayOrderId: string;
  type: string;
  /** Paise. */
  amount: number | null;
}

/**
 * What a signed webhook leads to. The event only says something changed: the gateway is asked what, so a repeated, old or
 * out-of-order event changes nothing. `retry` asks Cashfree to send it again, when it says paid and the gateway couldn't be asked.
 */
export async function onPaymentEvent(app: FastifyInstance, db: Database, event: PaymentEvent): Promise<"done" | "retry"> {
  for (const m of PAID_MODULES) {
    const doc = await m.coll(db).findOne({ [`${m.path}.gatewayOrderId`]: event.gatewayOrderId });
    if (!doc) continue;
    const after = await m.sync(app, db, doc);
    const payment = paymentsOf(after).find((p) => p.gatewayOrderId === event.gatewayOrderId);
    return event.type === "PAYMENT_SUCCESS_WEBHOOK" && !payment?.paidAt ? "retry" : "done";
  }
  const now = new Date();
  await db.paymentEvents.updateOne(
    { _id: `${event.gatewayOrderId}:${event.type}` },
    { $setOnInsert: { gatewayOrderId: event.gatewayOrderId, type: event.type, amount: event.amount, firstAt: now }, $set: { lastAt: now }, $inc: { count: 1 } },
    { upsert: true },
  );
  app.log.error({ alert: "payment_unmatched", gatewayOrderId: event.gatewayOrderId, type: event.type }, "Cashfree sent an event for a payment no order has");
  return "done";
}

const LATE_DAYS = 3;
const FIRST_GAP_MS = 10 * 60_000;

/**
 * Looks again at checkouts that ended unpaid in the last days, in case the bank let the money through afterwards and the webhook
 * never came. Each is asked about less and less often. The module's own sync refunds what it finds.
 */
export async function sweepLatePayments(app: FastifyInstance, db: Database, now = new Date()): Promise<number> {
  let found = 0;
  for (const m of PAID_MODULES) {
    const unpaid = m.path === "payments" ? { payments: { $elemMatch: { paidAt: null } } } : { "payment.gatewayOrderId": { $type: "string" }, "payment.paidAt": null };
    const docs = await m
      .coll(db)
      .find({
        status: "cancelled",
        createdAt: { $gte: new Date(now.getTime() - LATE_DAYS * 24 * 60 * 60_000) },
        "price.total": { $gt: 0 },
        ...unpaid,
        $or: [{ payCheckAt: null }, { payCheckAt: { $lte: now } }],
      })
      .limit(50)
      .toArray();
    for (const doc of docs) {
      const open = paymentsOf(doc).filter((p) => !p.paidAt).length;
      const after = await m.sync(app, db, doc).catch((err: unknown) => {
        app.log.error({ err: (err as Error).message, order: doc._id.toHexString() }, "Late payment check failed; it is retried");
        return doc;
      });
      if (paymentsOf(after).filter((p) => !p.paidAt).length < open) found++;
      const gap = Math.max(FIRST_GAP_MS, (now.getTime() - doc.createdAt.getTime()) / 2);
      await m.coll(db).updateOne({ _id: doc._id }, { $set: { payCheckAt: new Date(now.getTime() + gap) } });
    }
  }
  return found;
}
