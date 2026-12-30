import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import type { AuditLogDoc, Database, DesignCheckDoc, PodOrderDoc, PodOrderStatus } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { toPrivateJpeg } from "../../platform/private-photo.js";
import { notifyOrder } from "../notifications/notify.js";
import { DESIGN_REMINDERS, forfeitLedger, moveOrder, problemPhotoKey } from "./orders.js";

// Showing the customer the design before it is printed. The shop can't print until they approve it.

const DAY_MS = 24 * 60 * 60_000;
const MAX_PICTURES = 20;
type By = { actor: AuditLogDoc["actor"]; ip: string | null };

export const wantedDesign = (): DesignCheckDoc => ({ state: "wanted", pictures: [], changes: null, sentAt: null, nextAt: null, reminded: 0, answeredAt: null });

/** Stops the shop from printing a design its customer hasn't approved. */
export function designFirst(order: Pick<PodOrderDoc, "designCheck">, to: PodOrderStatus) {
  const check = order.designCheck;
  if (!check || check.state === "approved" || to === "accepted" || to === "rejected") return;
  throw new AppError(
    "ORDER_STATE",
    check.state === "sent" ? "The customer hasn't approved the design yet." : "Send the customer a picture of the design first. They asked to see it before printing.",
  );
}

/** The shop's picture of the design. A new one replaces one still waiting, and the customer's time starts again. */
export async function sendDesign(app: FastifyInstance, db: Database, order: PodOrderDoc, data: unknown, by: By): Promise<PodOrderDoc> {
  if (!Buffer.isBuffer(data) || !data.length) throw new AppError("PHOTO_INVALID");
  if (!order.designCheck) throw new AppError("ORDER_STATE", "This customer chose to print without seeing the design first.");
  if (order.status !== "accepted" || order.designCheck.state === "approved") throw new AppError("ORDER_STATE");
  if (order.designCheck.pictures.length >= MAX_PICTURES) throw new AppError("CONFLICT", `Up to ${MAX_PICTURES} pictures for one order.`);
  const jpeg = await toPrivateJpeg(data);
  const id = new ObjectId();
  const key = problemPhotoKey(order._id, id);
  await app.printFiles.save(key, jpeg, "image/jpeg");
  const now = new Date();
  const after = await db.transaction(async (session) => {
    const sent = await db.podOrders.findOneAndUpdate(
      {
        _id: order._id,
        status: "accepted",
        "designCheck.state": { $in: ["wanted", "sent", "changes"] },
        [`designCheck.pictures.${MAX_PICTURES - 1}`]: { $exists: false },
      },
      {
        $set: { "designCheck.state": "sent", "designCheck.sentAt": now, "designCheck.nextAt": new Date(now.getTime() + DAY_MS), "designCheck.reminded": 0, updatedAt: now },
        $push: { "designCheck.pictures": { id, key, at: now } },
      },
      { session, returnDocument: "after" },
    );
    if (!sent) return null;
    await writeAudit(
      db,
      {
        actor: by.actor,
        scope: { module: "pod", businessId: order.shopId },
        action: "pod_order.design_sent",
        target: { type: "pod_order", id: order._id },
        diff: { picture: { from: null, to: id.toHexString() } },
        ip: by.ip,
      },
      session,
    );
    return sent;
  });
  if (!after) {
    await app.printFiles.remove(key);
    throw new AppError("ORDER_STATE");
  }
  await ask(app, db, after, "Check your design", `${after.shopName} sent a picture. Approve it or ask for changes, and then it's printed.`);
  return after;
}

const ask = (app: FastifyInstance, db: Database, order: PodOrderDoc, title: string, body: string) =>
  notifyOrder(db, app.log, { to: order.customerId, actor: order.vendorId, orderId: order._id, type: "order.design", forShop: false, title: `${title}: #${order.orderNo}`, body });

export async function answerDesign(
  app: FastifyInstance,
  db: Database,
  order: PodOrderDoc,
  body: { answer: "approve" | "changes"; pictureId: string; changes?: string },
  by: By,
): Promise<PodOrderDoc> {
  const check = order.designCheck;
  if (order.status !== "accepted" || check?.state !== "sent" || !check.sentAt) throw new AppError("ORDER_STATE");
  const picture = check.pictures.at(-1)!;
  if (picture.id.toHexString() !== body.pictureId) throw new AppError("ORDER_STATE", "The shop sent a newer picture. Look at that one first.");
  const changes = body.changes?.trim() ?? "";
  if (body.answer === "changes") {
    const message = "Tell the shop what to change.";
    if (changes.length < 3) throw new AppError("VALIDATION_FAILED", message, [{ path: "body/changes", message }]);
    if (check.pictures.length >= MAX_PICTURES) throw new AppError("CONFLICT", "This design was changed many times already. Approve it, or contact support.");
  }
  const now = new Date();
  // The days the shop waited for an answer aren't its own, so its ready date moves by them.
  const later = (date: Date) => new Date(date.getTime() + (now.getTime() - check.sentAt!.getTime()));
  const after = await db.transaction(async (session) => {
    const answered = await db.podOrders.findOneAndUpdate(
      { _id: order._id, status: "accepted", "designCheck.state": "sent", "designCheck.sentAt": check.sentAt },
      {
        $set: {
          "designCheck.state": body.answer === "approve" ? "approved" : "changes",
          "designCheck.changes": body.answer === "approve" ? check.changes : changes,
          "designCheck.nextAt": null,
          "designCheck.answeredAt": now,
          ...(order.readyBy ? { readyBy: later(order.readyBy) } : {}),
          ...(order.readyMoved ? { "readyMoved.to": later(order.readyMoved.to) } : {}),
          updatedAt: now,
        },
      },
      { session, returnDocument: "after" },
    );
    if (!answered) return null;
    await writeAudit(
      db,
      {
        actor: by.actor,
        scope: { module: "pod", businessId: order.shopId },
        action: "pod_order.design_answered",
        target: { type: "pod_order", id: order._id },
        diff: { design: { from: "sent", to: answered.designCheck!.state }, picture: { from: null, to: body.pictureId } },
        ip: by.ip,
      },
      session,
    );
    return answered;
  });
  if (!after) throw new AppError("ORDER_STATE");
  await notifyOrder(db, app.log, {
    to: after.vendorId,
    actor: after.customerId,
    orderId: after._id,
    type: "order.updated",
    forShop: true,
    title: body.answer === "approve" ? `Design approved: #${after.orderNo}` : `Design changes: #${after.orderNo}`,
    body: body.answer === "approve" ? "You can print it now." : changes,
  });
  return after;
}

export const designDue = (order: PodOrderDoc, now: Date) =>
  order.status === "accepted" && order.designCheck?.state === "sent" && !!order.designCheck.nextAt && order.designCheck.nextAt <= now && order.problem?.status !== "open";

export const UNANSWERED = "The design wasn't answered in time, so the order was cancelled. As agreed before payment, it isn't refunded.";

/** The next reminder; after the last one, and a full day more, cancels the order and leaves its payment with Ruxstar. Each happens once. */
export async function designStep(app: FastifyInstance, db: Database, order: PodOrderDoc, now: Date): Promise<PodOrderDoc> {
  const check = order.designCheck!;
  const same = { _id: order._id, status: "accepted" as const, "designCheck.state": "sent" as const, "designCheck.sentAt": check.sentAt, "designCheck.reminded": check.reminded };
  if (check.reminded < DESIGN_REMINDERS) {
    const after = await db.podOrders.findOneAndUpdate(
      same,
      { $set: { "designCheck.reminded": check.reminded + 1, "designCheck.nextAt": new Date(now.getTime() + DAY_MS), updatedAt: now } },
      { returnDocument: "after" },
    );
    if (!after) throw new AppError("ORDER_STATE");
    if (after.designCheck!.reminded === DESIGN_REMINDERS) {
      await ask(app, db, after, "Last reminder", "Reply within 24 hours or your order will be cancelled, with no refund.");
    } else {
      await ask(app, db, after, "Your design is waiting", `${after.shopName} can't print until you approve the picture or ask for changes.`);
    }
    return after;
  }
  const after = await moveOrder(
    app,
    db,
    order,
    "cancelled",
    { kind: "system", actor: { id: null, kind: "system" } },
    {
      reason: UNANSWERED,
      news: ["Order cancelled", "You didn't answer about the design in time. As agreed before payment, it isn't refunded."],
      inside: async (session, moved) => {
        // An answer that came in just now wins: the whole move is undone.
        const ended = await db.podOrders.updateOne(
          { _id: order._id, "designCheck.state": "sent", "designCheck.sentAt": check.sentAt, "designCheck.reminded": check.reminded, "problem.status": { $ne: "open" } },
          { $set: { "designCheck.state": "expired", "designCheck.nextAt": null } },
          { session },
        );
        if (!ended.modifiedCount) throw new AppError("ORDER_STATE");
        for (const entry of forfeitLedger(moved, now)) await db.ledgerEntries.insertOne(entry, { session });
      },
    },
  );
  await notifyOrder(db, app.log, {
    to: after.vendorId,
    actor: after.customerId,
    orderId: after._id,
    type: "order.updated",
    forShop: true,
    title: `Order #${after.orderNo} cancelled`,
    body: "The customer never answered about the design. Nothing to print, and there is no payout for it.",
  });
  return (await db.podOrders.findOne({ _id: order._id })) ?? after;
}
