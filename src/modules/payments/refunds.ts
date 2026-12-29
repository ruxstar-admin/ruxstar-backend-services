import type { FastifyInstance } from "fastify";
import type { Collection, Document, ObjectId } from "mongodb";
import type { PaymentDoc, RefundTries } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";

export interface RefundEntry {
  refundId: string;
  amount: number;
  status: "pending" | "done";
  tries?: RefundTries;
  reason?: string | null;
  at: Date;
  /** Halls: which of the booking's payments it comes out of. */
  gatewayOrderId?: string;
}

export interface Refundable {
  _id: ObjectId;
  payment?: PaymentDoc | null;
  refund?: RefundEntry | null;
  refunds?: RefundEntry[];
}

/** Every refund on an order: most modules keep a list, some (and old print orders) one. */
export const refundEntries = (doc: Refundable): RefundEntry[] => doc.refunds ?? (doc.refund ? [doc.refund] : []);

/** Cashfree turned it down for good. It stays `pending` to the customer; staff send it again. */
export const refundFailed = (r: RefundEntry) => r.status === "pending" && !!r.tries?.failedAt;

/** The ID Cashfree has for the latest attempt. The first uses the refund's own. */
const attemptId = (r: RefundEntry) => r.tries?.id ?? r.refundId;

/** Refunds a sweep still has to ask about, given where the module keeps them. */
export const refundsToAsk = (field: "refund" | "refunds") => ({ [`${field}.status`]: "pending", [`${field}.tries.failedAt`]: null });

/** Changes one pending refund, only while it is still on the attempt `r` was read with. */
async function change(coll: Collection<Document>, doc: Refundable, r: RefundEntry, set: Record<string, unknown>, opts: { sent?: boolean; failedAt?: Date } = {}): Promise<boolean> {
  const match = {
    refundId: r.refundId,
    status: "pending",
    "tries.id": r.tries?.id ?? null,
    ...(opts.failedAt ? { "tries.failedAt": opts.failedAt } : {}),
  };
  const list = !!doc.refunds;
  const at = list ? "refunds.$." : "refund.";
  const filter = list ? { _id: doc._id, refunds: { $elemMatch: match } } : { _id: doc._id, ...Object.fromEntries(Object.entries(match).map(([k, v]) => [`refund.${k}`, v])) };
  const result = await coll.updateOne(filter, {
    $set: { ...Object.fromEntries(Object.entries(set).map(([k, v]) => [`${at}${k}`, v])), updatedAt: new Date() },
    ...(opts.sent ? { $inc: { [`${at}tries.count`]: 1 } } : {}),
  });
  return result.modifiedCount === 1;
}

/** What the gateway said about an attempt, written down. True when something changed. */
async function record(app: FastifyInstance, coll: Collection<Document>, doc: Refundable, r: RefundEntry, answer: { status: "pending" | "done" | "failed"; reason: string | null }): Promise<boolean> {
  const first = !r.tries?.at || !!r.tries.error;
  const now = new Date();
  if (answer.status === "done") return change(coll, doc, r, { status: "done", "tries.at": now, "tries.error": null, "tries.failedAt": null }, { sent: first });
  if (answer.status === "pending") return first || r.tries?.failedAt ? change(coll, doc, r, { "tries.at": now, "tries.error": null, "tries.failedAt": null }, { sent: first }) : false;
  app.log.error({ alert: "refund_failed", refund: attemptId(r), order: doc._id.toHexString(), reason: answer.reason }, "Cashfree turned a refund down; staff have to send it again");
  return change(coll, doc, r, { "tries.at": now, "tries.error": answer.reason ?? "Cashfree turned it down.", "tries.failedAt": now }, { sent: first });
}

/**
 * Asks Cashfree for each refund still on its way, or how it's going. The same attempt keeps the same ID, so repeating this never
 * sends money twice. If Cashfree can't be asked it is tried again on the next sweep; if Cashfree turns it down it waits for staff.
 */
export async function askRefunds<T extends Refundable>(app: FastifyInstance, coll: Collection<T>, doc: T, note: string): Promise<T> {
  const open = coll as unknown as Collection<Document>;
  let changed = false;
  for (const r of refundEntries(doc)) {
    const gatewayOrderId = r.gatewayOrderId ?? doc.payment?.gatewayOrderId;
    if (r.status !== "pending" || r.tries?.failedAt || !gatewayOrderId) continue;
    try {
      const answer = await app.payments.refund(gatewayOrderId, attemptId(r), r.amount, note);
      changed = (await record(app, open, doc, r, answer)) || changed;
    } catch (err) {
      const reason = err instanceof AppError ? (typeof err.cause === "string" ? err.cause : err.message) : "Something went wrong.";
      app.log.error({ err: (err as Error).message, order: doc._id.toHexString(), refund: attemptId(r) }, "Refund not started; it is retried on the next sweep");
      changed = (await change(open, doc, r, { "tries.at": new Date(), "tries.error": reason }, { sent: true })) || changed;
    }
  }
  return changed ? (((await open.findOne({ _id: doc._id })) as unknown as T | null) ?? doc) : doc;
}

/**
 * Staff sending a refund again. Cashfree is asked about the last attempt first: only when it says that one failed does a new
 * attempt start, and only one of several people asking at once starts it. So the money can't go out twice.
 */
export async function retryRefund<T extends Refundable>(app: FastifyInstance, coll: Collection<T>, doc: T, refundId: string, note: string): Promise<T> {
  const open = coll as unknown as Collection<Document>;
  const again = async () => ((await open.findOne({ _id: doc._id })) as unknown as T | null) ?? doc;
  const r = refundEntries(doc).find((x) => x.refundId === refundId);
  const gatewayOrderId = r?.gatewayOrderId ?? doc.payment?.gatewayOrderId;
  if (!r || !gatewayOrderId) throw new AppError("NOT_FOUND", "Refund not found.");
  if (r.status === "done") throw new AppError("CONFLICT", "This refund has gone through already.");
  const failedAt = r.tries?.failedAt;
  if (!failedAt) return askRefunds(app, coll, doc, note);

  const answer = await app.payments.refund(gatewayOrderId, attemptId(r), r.amount, note);
  if (answer.status !== "failed") {
    await record(app, open, doc, r, answer);
    return again();
  }
  const next = Number(/_r(\d+)$/.exec(r.tries?.id ?? "")?.[1] ?? 1) + 1;
  const mine = await change(open, doc, r, { "tries.id": `${refundId}_r${next}`, "tries.failedAt": null, "tries.error": null, "tries.at": null }, { failedAt });
  return mine ? askRefunds(app, coll, await again(), note) : again();
}
