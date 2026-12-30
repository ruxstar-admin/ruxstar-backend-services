import type { FastifyInstance } from "fastify";
import type { Collection, Document, ObjectId } from "mongodb";
import type { BusinessModule, Database, HallPaymentDoc, PaymentDoc } from "../../platform/db.js";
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
import type { RefundEntry } from "./refunds.js";

export type AnyDoc = Document & {
  _id: ObjectId;
  orderNo: number;
  customerId: ObjectId;
  status: string;
  createdAt: Date;
  payment?: PaymentDoc | null;
  payments?: HallPaymentDoc[];
  refund?: RefundEntry | null;
  refunds?: RefundEntry[];
};

export interface PaidModule {
  key: "pod" | "events" | "coaching" | "turf" | "stays" | "shop" | "gigs" | "appointments" | "halls" | "gym";
  coll: (db: Database) => Collection<AnyDoc>;
  /** One payment, or (halls) one per Cashfree order. */
  path: "payment" | "payments";
  /** Where its refunds are: a list, or the one it can have. */
  refunds: "refund" | "refunds";
  /** What the business side calls it: shop orders can be grocery, appointments are clinic or salon. */
  modules: BusinessModule[];
  sync: (app: FastifyInstance, db: Database, doc: AnyDoc) => Promise<AnyDoc>;
}

const as = (coll: unknown) => coll as Collection<AnyDoc>;
const by = (sync: unknown) => sync as PaidModule["sync"];

/** Everything customers pay for. Grocery orders are shop orders; clinics and salons are appointments. */
export const PAID_MODULES: PaidModule[] = [
  { key: "pod", coll: (db) => as(db.podOrders), path: "payment", refunds: "refunds", modules: ["pod"], sync: by(syncPayment) },
  { key: "events", coll: (db) => as(db.eventOrders), path: "payment", refunds: "refund", modules: ["events"], sync: by(syncEventPayment) },
  { key: "coaching", coll: (db) => as(db.coachingOrders), path: "payment", refunds: "refund", modules: ["coaching"], sync: by(syncCoachingPayment) },
  { key: "turf", coll: (db) => as(db.turfBookings), path: "payment", refunds: "refunds", modules: ["turf"], sync: by(syncTurfPayment) },
  { key: "stays", coll: (db) => as(db.staysReservations), path: "payment", refunds: "refund", modules: ["stays"], sync: by(syncStayPayment) },
  { key: "shop", coll: (db) => as(db.shopOrders), path: "payment", refunds: "refunds", modules: ["shop", "grocery"], sync: by(syncShopPayment) },
  { key: "gigs", coll: (db) => as(db.gigOrders), path: "payment", refunds: "refunds", modules: ["gigs"], sync: by(syncGigPayment) },
  { key: "appointments", coll: (db) => as(db.apptBookings), path: "payment", refunds: "refunds", modules: ["clinic", "salon"], sync: by(syncApptPayment) },
  { key: "halls", coll: (db) => as(db.hallBookings), path: "payments", refunds: "refunds", modules: ["halls"], sync: by(syncHallPayment) },
  { key: "gym", coll: (db) => as(db.gymMemberships), path: "payment", refunds: "refunds", modules: ["gym"], sync: by(syncGymPayment) },
];

export const moduleOf = (m: PaidModule, doc: AnyDoc): BusinessModule => m.modules.find((x) => x === doc.module) ?? m.modules[0]!;

/** What an order was for and from whom, in words, for lists that mix modules. */
export function orderAbout(doc: AnyDoc, module: BusinessModule): { module: BusinessModule; business: { id: string | null; name: string }; label: string } {
  const d = doc as Record<string, any>;
  const lines = (d.lines ?? []) as { title?: string }[];
  const label: Record<BusinessModule, () => string> = {
    pod: () => d.productLabel,
    events: () => d.eventTitle,
    coaching: () => `${d.courseTitle}, ${d.batchName}`,
    turf: () => `${d.groundName}, ${d.courtName}`,
    stays: () => `${d.propertyName}, ${d.roomName}`,
    shop: () => `${lines[0]?.title ?? "Order"}${lines.length > 1 ? ` and ${lines.length - 1} more` : ""}`,
    grocery: () => label.shop(),
    gigs: () => d.title,
    clinic: () => ((d.services ?? []) as { name: string }[]).map((x) => x.name).join(", ") || d.placeName,
    salon: () => label.clinic(),
    halls: () => `${d.hallName}, ${d.venueName}`,
    gym: () => `${d.plan.label} membership`,
  };
  const id = (module === "pod" ? d.shopId : d.businessId) as ObjectId | null;
  return { module, business: { id: id?.toHexString() ?? null, name: module === "pod" ? d.shopName : d.businessName }, label: label[module]() };
}

const REFUND_DAYS = 7;
/** When a refund should be with the customer: banks take up to 7 days. */
export const refundExpectedBy = (at: Date) => new Date(at.getTime() + REFUND_DAYS * 24 * 60 * 60_000);

/** A customer's paid order by its ID, whichever module it is in. */
export async function findPaid(db: Database, customerId: ObjectId, id: ObjectId): Promise<{ module: PaidModule; doc: AnyDoc } | null> {
  const found = await Promise.all(PAID_MODULES.map((m) => m.coll(db).findOne({ _id: id, customerId, [`${m.path}.paidAt`]: { $type: "date" } })));
  const at = found.findIndex(Boolean);
  return at < 0 ? null : { module: PAID_MODULES[at]!, doc: found[at]! };
}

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
