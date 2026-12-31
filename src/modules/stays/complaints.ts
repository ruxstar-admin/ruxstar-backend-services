import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import { stamp, type Database, type StayComplaintDoc, type StayComplaintTopic, type StayReservationDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { notifyStays } from "../notifications/notify.js";
import type { Complaint } from "./contracts.js";
import { placeText, propertyPeople, reservationLink, type By } from "./orders.js";

/** How many a tenant can have waiting for an answer on one stay. */
export const MAX_OPEN_COMPLAINTS = 5;

export async function complaintViews(db: Database, docs: StayComplaintDoc[]): Promise<Complaint[]> {
  const stays = await db.staysReservations.find({ _id: { $in: docs.map((d) => d.reservationId) } }).toArray();
  return docs.flatMap((d) => {
    const r = stays.find((s) => s._id.equals(d.reservationId));
    if (!r) return [];
    return [
      {
        id: d._id.toHexString(),
        reservationId: r._id.toHexString(),
        orderNo: r.orderNo,
        property: { id: r.propertyId.toHexString(), name: r.propertyName },
        tenant: { id: r.customerId.toHexString(), name: r.customerName },
        room: placeText(r),
        topic: d.topic,
        text: d.text,
        status: d.status,
        reply: d.reply,
        at: d.createdAt.toISOString(),
        resolvedAt: d.resolvedAt?.toISOString() ?? null,
      },
    ];
  });
}

/** A tenant living there says something is wrong; the owner and the team who see reservations are told. */
export async function raiseComplaint(app: FastifyInstance, db: Database, r: StayReservationDoc, by: By, topic: StayComplaintTopic, text: string): Promise<StayComplaintDoc> {
  if (r.status !== "moved_in" || (r.until && r.until <= new Date())) throw new AppError("ORDER_STATE", "You can report a problem while you stay here.");
  if ((await db.staysComplaints.countDocuments({ reservationId: r._id, status: "open" })) >= MAX_OPEN_COMPLAINTS) {
    throw new AppError("CONFLICT", "You have " + MAX_OPEN_COMPLAINTS + " problems waiting for an answer. Wait for the property to answer one.");
  }
  const doc: StayComplaintDoc = {
    _id: new ObjectId(),
    reservationId: r._id,
    propertyId: r.propertyId,
    businessId: r.businessId,
    customerId: r.customerId,
    topic,
    text,
    status: "open",
    reply: null,
    resolvedBy: null,
    resolvedAt: null,
    ...stamp(),
  };
  await db.staysComplaints.insertOne(doc);
  await notifyStays(db, app.log, {
    actor: r.customerId,
    type: "stays.updated",
    title: `${r.propertyName}: a tenant reported a problem`,
    body: `${r.customerName}, ${placeText(r)}: "${text}"`,
    to: await propertyPeople(db, r),
  });
  return doc;
}

/** The property says what it did. Only an open one, once. */
export async function resolveComplaint(app: FastifyInstance, db: Database, doc: StayComplaintDoc, by: By, reply: string): Promise<StayComplaintDoc> {
  const now = new Date();
  const done = await db.staysComplaints.findOneAndUpdate(
    { _id: doc._id, status: "open" },
    { $set: { status: "resolved", reply, resolvedBy: by.actor.id, resolvedAt: now, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!done) throw new AppError("ORDER_STATE", "This one is answered already.");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "stays", businessId: doc.businessId },
    action: "stay_complaint.resolve",
    target: { type: "stay_reservation", id: doc.reservationId },
    diff: { status: { from: "open", to: "resolved" }, reply: { from: null, to: reply } },
    ip: by.ip ?? null,
  });
  const r = await db.staysReservations.findOne({ _id: doc.reservationId });
  if (r) {
    await notifyStays(db, app.log, {
      actor: by.actor.id ?? r.vendorId,
      type: "stays.updated",
      title: `${r.propertyName} answered your problem`,
      body: reply,
      to: [{ userId: r.customerId, link: reservationLink(r) }],
    });
  }
  return done;
}
