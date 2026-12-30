import type { FastifyInstance } from "fastify";
import type { ObjectId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import type { AuditLogDoc, Database, PodOrderDoc, PodProblemDoc, PodRefundDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { giveBack } from "../coupons/coupons.js";
import { creditOrder } from "../invoices/issue.js";
import { notifyOrder } from "../notifications/notify.js";
import { refundsToAsk } from "../payments/refunds.js";
import {
  askForRefund,
  FILES_KEPT_MS,
  hasPendingRefund,
  IN_HAND,
  LATE_LIMIT_MS,
  ledgerFor,
  moveOrder,
  partialRefundLedger,
  readyDate,
  refundsOf,
  rupees,
  shopRefundable,
  shopShareLeft,
  unreleased,
} from "./orders.js";
import { READY_DELAY_MAX } from "./contracts.js";
import { designDue, designStep } from "./design-check.js";
import { stopTrip, tripEnded } from "../delivery/stop.js";
import { expireOffer, offerExpired } from "../delivery/trips.js";

export interface Staff {
  actor: AuditLogDoc["actor"];
  userId: ObjectId;
  ip: string | null;
}
type Resolution = NonNullable<PodProblemDoc["resolution"]>;

const SYSTEM = { kind: "system" as const, actor: { id: null, kind: "system" as const } };
const DAY_MS = 24 * 60 * 60_000;
const problemOpen = (order: PodOrderDoc) => order.problem?.status === "open";
const releaseDue = (order: PodOrderDoc, now: Date) =>
  order.status === "delivered" && !!order.releaseAt && order.releaseAt <= now && !order.releasedAt && !problemOpen(order);
const acceptOverdue = (order: PodOrderDoc, now: Date) => order.status === "placed" && !!order.acceptBy && order.acceptBy <= now;
const longLate = (order: PodOrderDoc, now: Date) =>
  IN_HAND.includes(order.status) && !!order.readyBy && readyDate(order)!.getTime() + LATE_LIMIT_MS <= now.getTime() && !problemOpen(order) && order.designCheck?.state !== "sent";

/** The shop needs longer: moves the ready date while the order is still being made, and tells the customer why. */
export async function moveReadyDate(
  app: FastifyInstance,
  db: Database,
  order: PodOrderDoc,
  { days, reason }: { days: number; reason: string },
  by: { actor: AuditLogDoc["actor"]; ip: string | null },
): Promise<PodOrderDoc> {
  const shown = readyDate(order);
  if (!["accepted", "printing"].includes(order.status) || !order.readyBy || !shown) throw new AppError("ORDER_STATE");
  const now = new Date();
  const to = new Date(Math.max(shown.getTime(), now.getTime()) + days * DAY_MS);
  if (to.getTime() > Math.max(order.readyBy.getTime() + READY_DELAY_MAX * DAY_MS, now.getTime())) {
    const message = `The ready date can move at most ${READY_DELAY_MAX} days from the one you first promised.`;
    throw new AppError("VALIDATION_FAILED", message, [{ path: "body/days", message }]);
  }
  const after = await db.transaction(async (session) => {
    // The date it was read with is part of the filter, so two taps can't add up.
    const moved = await db.podOrders.findOneAndUpdate(
      { _id: order._id, status: order.status, ...(order.readyMoved ? { "readyMoved.to": order.readyMoved.to } : { readyMoved: null }) },
      { $set: { readyMoved: { to, reason, at: now }, updatedAt: now } },
      { session, returnDocument: "after" },
    );
    if (!moved) return null;
    await writeAudit(
      db,
      {
        actor: by.actor,
        scope: { module: "pod", businessId: order.shopId },
        action: "pod_order.ready_date",
        target: { type: "pod_order", id: order._id },
        diff: { readyBy: { from: shown.toISOString(), to: to.toISOString() }, reason: { from: null, to: reason } },
        ip: by.ip,
      },
      session,
    );
    return moved;
  });
  if (!after) throw new AppError("ORDER_STATE");
  const day = to.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
  await notifyOrder(db, app.log, {
    to: order.customerId,
    actor: order.vendorId,
    orderId: order._id,
    type: "order.updated",
    forShop: false,
    title: `Now ready by ${day}: #${order.orderNo}`,
    body: `${order.shopName} needs longer: ${reason}`,
  });
  return after;
}

/** The problem's photos go with the order's files, 30 days after it is settled. */
const expirePhotos = (app: FastifyInstance, order: PodOrderDoc) => Promise.all((order.problem?.photos ?? []).map((p) => app.printFiles.expire(p.key)));

/** Moves the share to available in one transaction; null when the order changed since it was read. */
async function release(db: Database, order: PodOrderDoc, now: Date, early?: { reason: string; staff: Staff }): Promise<PodOrderDoc | null> {
  return db.transaction(async (session) => {
    const after = await db.podOrders.findOneAndUpdate(
      { _id: order._id, status: "delivered", releasedAt: null, "problem.status": { $ne: "open" } },
      { $set: { releasedAt: now, updatedAt: now, ...(early ? { earlyRelease: { by: early.staff.userId, reason: early.reason, at: now } } : {}) } },
      { session, returnDocument: "after" },
    );
    if (!after) return null;
    for (const entry of ledgerFor("release", after, now)) await db.ledgerEntries.insertOne(entry, { session });
    if (early) {
      await writeAudit(
        db,
        {
          actor: early.staff.actor,
          scope: { module: "pod", businessId: order.shopId },
          action: "pod_order.release",
          target: { type: "pod_order", id: order._id },
          diff: { releasedAt: { from: null, to: now }, releaseAt: { from: order.releaseAt ?? null, to: now }, reason: { from: null, to: early.reason } },
          ip: early.staff.ip,
        },
        session,
      );
    }
    return after;
  });
}

const announceRelease = async (app: FastifyInstance, db: Database, order: PodOrderDoc, early: boolean) => {
  const amount = shopShareLeft(order);
  if (amount <= 0) return;
  await notifyOrder(db, app.log, {
    to: order.vendorId,
    actor: order.customerId,
    orderId: order._id,
    type: "order.updated",
    forShop: true,
    title: `${rupees(amount)} available`,
    body: early
      ? `Ruxstar released your share of order #${order.orderNo} early. It is in your available balance.`
      : `Your share of order #${order.orderNo} is in your available balance.`,
  });
};

/** Moves the shop's share (less partial refunds) and Ruxstar's to available, once the hold is over and no problem is open. */
export async function releaseShare(app: FastifyInstance, db: Database, order: PodOrderDoc, now = new Date()): Promise<PodOrderDoc> {
  if (!releaseDue(order, now)) return order;
  const released = await release(db, order, now);
  if (!released) return (await db.podOrders.findOne({ _id: order._id })) ?? order;
  await announceRelease(app, db, released, false);
  return released;
}

/** Ruxstar releases a delivered order's share before its hold is over. A reported problem has to be settled first. */
export async function releaseEarly(app: FastifyInstance, db: Database, order: PodOrderDoc, input: { reason: string; staff: Staff }): Promise<PodOrderDoc> {
  if (problemOpen(order)) throw new AppError("ORDER_STATE", "Settle the problem the customer reported first.");
  if (order.status !== "delivered" || !order.releaseAt || order.releasedAt) {
    throw new AppError("ORDER_STATE", "Only a delivered order whose share is still on hold can be released.");
  }
  const released = await release(db, order, new Date(), input);
  if (!released) throw new AppError("ORDER_STATE", "This order changed. Look at it again.");
  await announceRelease(app, db, released, true);
  return released;
}

function refundable(order: PodOrderDoc) {
  if (!order.payment.paidAt || !unreleased(order)) {
    throw new AppError("ORDER_STATE", "This order can't be refunded now: it isn't paid, it's closed, or the shop's share was already paid out.");
  }
}

/**
 * Sends part of an order back to the customer, out of the shop's share, by the shop or by Ruxstar settling a problem.
 * The order goes on as it was. Only one money change at a time: it fails if the order changed since it was read.
 */
export async function refundPart(
  app: FastifyInstance,
  db: Database,
  order: PodOrderDoc,
  input: { amount: number; reason: string; by: "vendor" | "staff"; actor: AuditLogDoc["actor"]; ip: string | null; resolve?: Resolution },
): Promise<PodOrderDoc> {
  refundable(order);
  const left = shopRefundable(order);
  if (input.amount > left) {
    throw new AppError("ORDER_INVALID", `At most ${rupees(left)} can come out of the shop's share.`, [
      { path: "body/amount", message: `At most ${rupees(left)}` },
    ]);
  }
  const now = new Date();
  const before = refundsOf(order);
  const refund: PodRefundDoc = {
    refundId: `rf_${order._id.toHexString()}_${before.length + 1}`,
    amount: input.amount,
    kind: "partial",
    reason: input.reason,
    by: input.by,
    status: "pending",
    at: now,
  };
  const done = await db.transaction(async (session) => {
    const after = await db.podOrders.findOneAndUpdate(
      { _id: order._id, updatedAt: order.updatedAt },
      {
        $set: {
          refunds: [...before, refund],
          updatedAt: now,
          ...(input.resolve ? { "problem.status": "resolved" as const, "problem.resolution": input.resolve } : {}),
        },
      },
      { session, returnDocument: "after" },
    );
    if (!after) return null;
    for (const entry of partialRefundLedger(after, refund)) await db.ledgerEntries.insertOne(entry, { session });
    const credited = await creditOrder(db, "pod_order", after._id, { id: refund.refundId, reason: refund.reason, amount: refund.amount }, session);
    if (credited.length) after.invoices = [...(after.invoices ?? []), ...credited];
    await writeAudit(
      db,
      {
        actor: input.actor,
        scope: { module: "pod", businessId: order.shopId },
        action: input.resolve ? "pod_order.settle" : "pod_order.refund",
        target: { type: "pod_order", id: order._id },
        diff: { refunded: { from: before.reduce((s, r) => s + r.amount, 0), to: before.reduce((s, r) => s + r.amount, 0) + input.amount } },
        ip: input.ip,
      },
      session,
    );
    return after;
  });
  if (!done) throw new AppError("ORDER_STATE");
  if (input.resolve) await expirePhotos(app, done);

  const no = `#${done.orderNo}`;
  const actor = input.actor.id ?? done.customerId;
  await notifyOrder(db, app.log, {
    to: done.customerId,
    actor,
    orderId: done._id,
    type: "order.updated",
    forShop: false,
    title: `${rupees(input.amount)} back for order ${no}`,
    body: input.reason,
  });
  if (input.by === "staff") {
    await notifyOrder(db, app.log, {
      to: done.vendorId,
      actor,
      orderId: done._id,
      type: "order.updated",
      forShop: true,
      title: `Refund on order ${no}`,
      body: `Ruxstar refunded ${rupees(input.amount)} from your share. ${input.reason}`,
    });
  }
  return askForRefund(app, db, done);
}

/** Ruxstar refunds all that is left of an accepted order and ends it as `refunded`. */
export async function refundWhole(
  app: FastifyInstance,
  db: Database,
  order: PodOrderDoc,
  input: { reason: string; staff: Staff; resolve?: Resolution },
): Promise<PodOrderDoc> {
  refundable(order);
  if (order.status === "placed") throw new AppError("ORDER_STATE", "The shop hasn't accepted this order; it is cancelled and refunded if they don't.");
  const now = new Date();
  const before = refundsOf(order);
  const amount = order.price.total - before.reduce((s, r) => s + r.amount, 0);
  const refund: PodRefundDoc = {
    refundId: `rf_${order._id.toHexString()}`,
    amount,
    kind: "full",
    reason: input.reason,
    by: "staff",
    status: "pending",
    at: now,
  };
  const done = await db.transaction(async (session) => {
    const after = await db.podOrders.findOneAndUpdate(
      { _id: order._id, updatedAt: order.updatedAt },
      {
        $set: {
          status: "refunded",
          refunds: amount > 0 ? [...before, refund] : before,
          reason: input.reason,
          updatedAt: now,
          ...(input.resolve ? { "problem.status": "resolved" as const, "problem.resolution": input.resolve } : {}),
          ...tripEnded(order),
        },
        $push: { timeline: { status: "refunded", at: now, by: "staff" } },
      },
      { session, returnDocument: "after" },
    );
    if (!after) return null;
    await stopTrip(db, session, order, "staff", "Ruxstar refunded the order.");
    for (const entry of ledgerFor("refund", after, now)) await db.ledgerEntries.insertOne(entry, { session });
    await giveBack(db, after, session);
    if (amount > 0) {
      const credited = await creditOrder(db, "pod_order", after._id, { id: refund.refundId, reason: refund.reason, amount: null }, session);
      if (credited.length) after.invoices = [...(after.invoices ?? []), ...credited];
    }
    await writeAudit(
      db,
      {
        actor: input.staff.actor,
        scope: { module: "pod", businessId: order.shopId },
        action: input.resolve ? "pod_order.settle" : "pod_order.refund",
        target: { type: "pod_order", id: order._id },
        diff: { status: { from: order.status, to: "refunded" }, refunded: { from: order.price.total - amount, to: order.price.total } },
        ip: input.staff.ip,
      },
      session,
    );
    return after;
  });
  if (!done) throw new AppError("ORDER_STATE");
  await Promise.all([...done.files.map((f) => app.printFiles.expire(f.key)), expirePhotos(app, done)]);

  const no = `#${done.orderNo}`;
  await notifyOrder(db, app.log, {
    to: done.customerId,
    actor: input.staff.userId,
    orderId: done._id,
    type: "order.updated",
    forShop: false,
    title: `Order ${no} refunded`,
    body: `${rupees(amount)} is on its way back to you. ${input.reason}`,
  });
  await notifyOrder(db, app.log, {
    to: done.vendorId,
    actor: input.staff.userId,
    orderId: done._id,
    type: "order.updated",
    forShop: true,
    title: `Order ${no} refunded`,
    body: `Ruxstar refunded the customer in full, so there is no payout for it. ${input.reason}`,
  });
  return askForRefund(app, db, done);
}

/** Ruxstar closes a problem without moving money. The order's timers carry on. */
export async function dismissProblem(app: FastifyInstance, db: Database, order: PodOrderDoc, input: { note: string; staff: Staff }): Promise<PodOrderDoc> {
  const now = new Date();
  const resolution: Resolution = { outcome: "dismissed", amount: 0, note: input.note, by: input.staff.userId, at: now };
  const done = await db.transaction(async (session) => {
    const after = await db.podOrders.findOneAndUpdate(
      { _id: order._id, "problem.status": "open" },
      { $set: { "problem.status": "resolved", "problem.resolution": resolution, updatedAt: now } },
      { session, returnDocument: "after" },
    );
    if (!after) return null;
    await writeAudit(
      db,
      {
        actor: input.staff.actor,
        scope: { module: "pod", businessId: order.shopId },
        action: "pod_order.settle",
        target: { type: "pod_order", id: order._id },
        diff: { problem: { from: "open", to: "dismissed" } },
        ip: input.staff.ip,
      },
      session,
    );
    return after;
  });
  if (!done) throw new AppError("ORDER_STATE", "This problem was already settled.");
  await expirePhotos(app, done);
  const no = `#${done.orderNo}`;
  for (const forShop of [false, true]) {
    await notifyOrder(db, app.log, {
      to: forShop ? done.vendorId : done.customerId,
      actor: input.staff.userId,
      orderId: done._id,
      type: "order.updated",
      forShop,
      title: `Problem on order ${no} closed`,
      body: input.note,
    });
  }
  return done;
}

/** Whether `applyDue` has anything to do, without a database call. */
export const isDue = (order: PodOrderDoc, now = new Date()) =>
  acceptOverdue(order, now) || longLate(order, now) || releaseDue(order, now) || hasPendingRefund(order) || offerExpired(order, now) || designDue(order, now);

/**
 * Runs whatever an order's clock says is due: cancels and refunds it when the shop didn't accept within 6 hours,
 * marks it delivered a week after its ready date, releases the shop's share after the 48-hour hold, and retries
 * refunds. Each step only happens from the state it was read in, so running it twice, or alongside the shop, is safe.
 */
export async function applyDue(app: FastifyInstance, db: Database, order: PodOrderDoc, now = new Date()): Promise<PodOrderDoc> {
  let current = order;
  try {
    if (offerExpired(current, now)) current = await expireOffer(app, db, current, now);
    if (acceptOverdue(current, now)) {
      current = await moveOrder(app, db, current, "cancelled", SYSTEM, { reason: "The shop didn't accept it within 6 hours." });
    } else if (designDue(current, now)) {
      current = await designStep(app, db, current, now);
    } else if (longLate(current, now)) {
      const read = current;
      current = await moveOrder(app, db, current, "delivered", SYSTEM, {
        set: tripEnded(read),
        inside: (session) => stopTrip(db, session, read, "system", "A week past the ready date, the order was marked delivered."),
      });
    }
    current = await releaseShare(app, db, current, now);
    if (hasPendingRefund(current)) current = await askForRefund(app, db, current);
    return current;
  } catch (err) {
    if (err instanceof AppError && err.code === "ORDER_STATE") return (await db.podOrders.findOne({ _id: order._id })) ?? current;
    throw err;
  }
}

/** For reads: brings the orders about to be shown up to date. */
export const dueApplied = (app: FastifyInstance, db: Database, orders: PodOrderDoc[]) =>
  Promise.all(orders.map((o) => (isDue(o) ? applyDue(app, db, o) : o)));

const FILE_BATCH = 100;
/** A closed order can still be paid for late and come back within a day, so its files outlast that. */
const CLOSED_FILES_MS = 2 * DAY_MS;

/**
 * Deletes print files nobody can open any more: 30 days after delivery, 2 days after an order closed, and uploads not ordered
 * within a day. An order with an open problem keeps its files until it is settled.
 */
export async function sweepPrintFiles(app: FastifyInstance, db: Database, now = new Date()) {
  const counts = { abandoned: 0, purged: 0 };
  const before = (ms: number) => new Date(now.getTime() - ms);

  const unused = await db.printFiles.find({ orderId: null, createdAt: { $lt: before(DAY_MS) } }, { projection: { _id: 1 } }).limit(FILE_BATCH).toArray();
  for (const { _id } of unused) {
    // Taken off the list first, so a file being ordered right now is never deleted.
    const file = await db.printFiles.findOneAndDelete({ _id, orderId: null });
    if (!file) continue;
    await app.printFiles.remove(file.key);
    counts.abandoned += 1;
  }

  const gone = {
    filesPurgedAt: { $exists: false },
    "problem.status": { $ne: "open" as const },
    $or: [
      { status: { $in: ["rejected", "cancelled", "refunded"] as PodOrderDoc["status"][] }, updatedAt: { $lt: before(CLOSED_FILES_MS) } },
      { status: "delivered" as const, deliveredAt: { $lt: before(FILES_KEPT_MS) } },
    ],
  };
  const orders = await db.podOrders.find(gone, { projection: { _id: 1 } }).limit(FILE_BATCH).toArray();
  for (const { _id } of orders) {
    // `updatedAt` stays: a late payment is judged by when the order closed.
    const order = await db.podOrders.findOneAndUpdate({ ...gone, _id }, { $set: { filesPurgedAt: now } });
    if (!order) continue;
    await Promise.all(order.files.map((f) => app.printFiles.remove(f.key)));
    counts.purged += 1;
  }
  return counts;
}

const SWEEP_BATCH = 200;

/** Cloud Scheduler runs this every 10 minutes. Reads of orders and balances catch up the orders they show in between. */
export async function sweepOrders(app: FastifyInstance, db: Database, now = new Date()) {
  const due = await db.podOrders
    .find({
      $or: [
        { status: "placed", acceptBy: { $lte: now } },
        {
          status: { $in: IN_HAND },
          readyBy: { $lte: new Date(now.getTime() - LATE_LIMIT_MS) },
          "problem.status": { $ne: "open" },
          "designCheck.state": { $ne: "sent" },
          $or: [{ readyMoved: null }, { "readyMoved.to": { $lte: new Date(now.getTime() - LATE_LIMIT_MS) } }],
        },
        { status: "delivered", releaseAt: { $lte: now }, releasedAt: null, "problem.status": { $ne: "open" } },
        { status: "accepted", "designCheck.state": "sent", "designCheck.nextAt": { $lte: now }, "problem.status": { $ne: "open" } },
        refundsToAsk("refunds"),
      ],
    })
    .limit(SWEEP_BATCH)
    .toArray();
  const counts = { checked: due.length, cancelled: 0, delivered: 0, released: 0, failed: 0 };
  for (const order of due) {
    try {
      const after = await applyDue(app, db, order, now);
      if (order.status === "placed" && after.status === "cancelled") counts.cancelled += 1;
      if (order.status !== "delivered" && after.status === "delivered") counts.delivered += 1;
      if (!order.releasedAt && after.releasedAt) counts.released += 1;
    } catch (err) {
      counts.failed += 1;
      app.log.error({ err: (err as Error).message, order: order._id.toHexString() }, "Order sweep step failed; it is retried on the next run");
    }
  }
  return counts;
}
