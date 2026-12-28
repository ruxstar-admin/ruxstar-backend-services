import type { FastifyInstance } from "fastify";
import { MongoServerError, type ClientSession, type Collection, type ObjectId } from "mongodb";
import type { GatewayPayment } from "../../adapters/payments.js";
import type { Database, LedgerEntryDoc, PaymentDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";

/** While the bank is still deciding on a payment, a hold is kept this long at most past the moment that was first seen. */
export const PENDING_GRACE_MS = 30 * 60_000;
/** Each look at a payment the bank is deciding on keeps its hold this much longer. */
const PENDING_STEP_MS = 5 * 60_000;
/** Cashfree can't take a payment on an order this old, so it isn't asked any more. */
const LATE_LIMIT_MS = 60 * 24 * 60 * 60_000;

/** What every paid order, booking and membership has in common. */
export interface Payable {
  _id: ObjectId;
  status: string;
  createdAt: Date;
  holdUntil?: Date | null;
}

const open = <T extends Payable>(coll: Collection<T>) => coll as unknown as Collection<Payable>;

/**
 * Asks the gateway about a payment, and keeps what it says that the customer has to see: the method once it's paid, and whether
 * the bank is still deciding, which hides Pay and keeps the hold a little longer. `path` is where the payment is in the document.
 */
export async function askPayment<T extends Payable>(app: FastifyInstance, coll: Collection<T>, doc: T, payment: PaymentDoc, path = "payment"): Promise<{ answer: GatewayPayment; doc: T }> {
  const answer = await app.payments.status(payment.gatewayOrderId);
  const now = Date.now();
  const set: Record<string, unknown> = {};
  if (answer.status === "paid") {
    if (answer.method) set[`${path}.method`] = answer.method;
    if (payment.pendingAt) set[`${path}.pendingAt`] = null;
  } else if (answer.pending) {
    const since = payment.pendingAt ?? new Date(now);
    if (!payment.pendingAt) set[`${path}.pendingAt`] = since;
    const until = Math.min(now + PENDING_STEP_MS, since.getTime() + PENDING_GRACE_MS);
    if (doc.holdUntil && until > doc.holdUntil.getTime()) set.holdUntil = new Date(until);
  } else if (answer.pending === false && payment.pendingAt) set[`${path}.pendingAt`] = null;
  if (!Object.keys(set).length) return { answer, doc };
  // Only while the document is where it was read, so a caller never acts on a step somebody else has taken.
  const after = await open(coll).findOneAndUpdate({ _id: doc._id, status: doc.status }, { $set: set as Partial<Payable> }, { returnDocument: "after" });
  return { answer, doc: (after as unknown as T | null) ?? doc };
}

/** Whether the bank is still deciding on the last attempt, for the customer's view. */
export const paymentPending = (payment: PaymentDoc | null | undefined) => !!payment && !payment.paidAt && !!payment.pendingAt;

/** Stops a second payment while the first is still being decided, in every app version. */
export function assertNotPending(payment: PaymentDoc | null | undefined) {
  if (paymentPending(payment)) throw new AppError("PAYMENT_PENDING");
}

/** A revived order waits this long for its own confirm step, which runs straight away. */
const REVIVE_HOLD_MS = 10 * 60_000;

class Gone extends Error {}

/**
 * An order that only ran out of time, and is then paid for: what it held is taken again and it goes back to waiting, so the
 * module's own confirm step finishes it. Null when a person cancelled it, what it was for is gone or started, or somebody else
 * got there first; then it is refunded.
 */
export async function revive<T extends Payable & { timeline: { by: string }[] }>(
  db: Database,
  coll: Collection<T>,
  doc: T,
  answer: GatewayPayment,
  take: (session: ClientSession, order: T) => Promise<boolean>,
  o: { unset?: Record<string, "">; path?: "payment" | "payments.0" } = {},
): Promise<T | null> {
  if (doc.status !== "cancelled" || doc.timeline.at(-1)?.by !== "system") return null;
  const path = o.path ?? "payment";
  try {
    return await db.transaction(async (session) => {
      const now = new Date();
      const done = (await (coll as unknown as Collection).findOneAndUpdate(
        { _id: doc._id, status: "cancelled", [`${path}.paidAt`]: null },
        {
          $set: { status: "awaiting_payment", holdUntil: new Date(now.getTime() + REVIVE_HOLD_MS), reason: null, [`${path}.method`]: answer.method, [`${path}.pendingAt`]: null, updatedAt: now },
          ...(o.unset ? { $unset: o.unset } : {}),
          $push: { timeline: { status: "awaiting_payment", at: now, by: "system" } } as never,
        },
        { session, returnDocument: "after" },
      )) as unknown as T | null;
      if (!done) return null;
      if (!(await take(session, done))) throw new Gone();
      return done;
    });
  } catch (err) {
    // A duplicate key is the slot or seat having gone to somebody else.
    if (err instanceof Gone || (err instanceof MongoServerError && err.code === 11000)) return null;
    throw err;
  }
}

/**
 * A payment that went through after its order was cancelled or ran out of time. What it was for has gone back on sale, so the
 * money comes in and goes straight back, all of it, once: only the call that marks the order paid adds the refund and its ledger
 * lines. The module's own refund step and sweep then see it through.
 */
export async function catchLatePayment<T extends Payable & { payment: PaymentDoc | null; price: { total: number } }>(
  app: FastifyInstance,
  db: Database,
  coll: Collection<T>,
  doc: T,
  o: {
    /** Where the module keeps refunds: one, or a list. */
    field: "refund" | "refunds";
    refund: (at: Date) => object;
    ledger: (after: T, at: Date) => LedgerEntryDoc[];
    tell: (after: T) => Promise<unknown>;
    /** Keeps the order instead, when what it was for is still free. */
    confirm?: (answer: GatewayPayment) => Promise<T | null>;
  },
): Promise<T> {
  if (!lateToCheck(doc)) return doc;
  const answer = await app.payments.status(doc.payment!.gatewayOrderId).catch(() => null);
  if (answer?.status !== "paid") return doc;
  const kept = await o.confirm?.(answer);
  if (kept) return kept;
  const now = new Date();
  const after = await db.transaction(async (session) => {
    const set: Record<string, unknown> = { "payment.paidAt": now, "payment.paymentId": answer.paymentId, "payment.method": answer.method, "payment.pendingAt": null, updatedAt: now };
    const refund = o.refund(now);
    if (o.field === "refund") set.refund = refund;
    const done = (await (coll as unknown as Collection).findOneAndUpdate(
      { _id: doc._id, status: "cancelled", "payment.paidAt": null },
      { $set: set, ...(o.field === "refunds" ? { $push: { refunds: refund } as never } : {}) },
      { session, returnDocument: "after" },
    )) as unknown as T | null;
    if (!done) return null;
    for (const entry of o.ledger(done, now)) await db.ledgerEntries.insertOne(entry, { session });
    return done;
  });
  if (!after) return ((await open(coll).findOne({ _id: doc._id })) as unknown as T | null) ?? doc;
  app.log.warn({ order: doc._id.toHexString(), gatewayOrderId: doc.payment!.gatewayOrderId }, "Paid after it was cancelled; refunding in full");
  await o.tell(after);
  return after;
}

const lateToCheck = (doc: Payable & { payment: PaymentDoc | null; price: { total: number } }) =>
  doc.status === "cancelled" && !!doc.payment && !doc.payment.paidAt && doc.price.total > 0 && doc.createdAt.getTime() > Date.now() - LATE_LIMIT_MS;

export const LATE_REASON = "Your payment came through after this was cancelled, so all of it is being refunded.";
