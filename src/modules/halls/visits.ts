import type { FastifyInstance } from "fastify";
import { MongoServerError, ObjectId, type WithId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import type { Database, HallVenueDoc, HallVisitDoc } from "../../platform/db.js";
import { stamp } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { addDays, dayOf } from "../coaching/rules.js";
import { notifyHalls } from "../notifications/notify.js";
import { spanText } from "../turf/slots.js";
import { permissionOf, venueLink, venuePeople, type By } from "./orders.js";
import { dayText, minutesOf, momentOf } from "./sessions.js";
import { visitEnd } from "./views.js";

/** Visits are asked for up to this far ahead. */
export const VISIT_AHEAD_DAYS = 90;

const invalid = (path: string, message: string) => new AppError("ORDER_INVALID", message, [{ path, message }]);
const whenOf = (v: Pick<HallVisitDoc, "day" | "from" | "to">) => `${dayText(v.day)}, ${spanText(v.from, v.to)}`;

/** A visit's date and time window, checked: still to come, in order, not too far ahead. */
function windowOf(day: string, from: string, to: string, now: Date) {
  if (minutesOf(to) <= minutesOf(from)) throw invalid("body/to", "End the time window after it starts.");
  if (momentOf(day, from) <= now) throw invalid("body/date", "This time has passed. Pick a later one.");
  if (day > addDays(dayOf(now), VISIT_AHEAD_DAYS)) throw invalid("body/date", `Visits can be asked for up to ${VISIT_AHEAD_DAYS} days ahead.`);
  return { day, from, to };
}

/** A customer asks to see a venue: free, one open request per venue, and the venue's people with `halls.visits` are told. */
export async function requestVisit(
  app: FastifyInstance,
  db: Database,
  venue: WithId<HallVenueDoc>,
  customer: { id: ObjectId; phone: string; name: string | null },
  body: { date: string; from: string; to: string; phone?: string | undefined; message?: string | null | undefined },
): Promise<WithId<HallVisitDoc>> {
  if (venue.status !== "live") throw new AppError("NOT_FOUND", "This venue isn't taking visits.");
  if (venue.vendorId.equals(customer.id)) throw invalid("body", "This is your own venue.");
  const now = new Date();
  const asked = windowOf(body.date, body.from, body.to, now);
  // A visit whose time is over no longer counts as open.
  const open = await db.hallVisits.findOne({ venueId: venue._id, customerId: customer.id, open: true });
  if (open && visitEnd(open) <= now) await db.hallVisits.updateOne({ _id: open._id, open: true }, { $unset: { open: "" }, $set: { updatedAt: now } });
  const doc: WithId<HallVisitDoc> = {
    _id: new ObjectId(),
    venueId: venue._id,
    businessId: venue.businessId,
    vendorId: venue.vendorId,
    customerId: customer.id,
    customerName: customer.name ?? "Customer",
    venueName: venue.name,
    phone: body.phone ?? customer.phone.slice(-10),
    message: body.message?.trim() || null,
    asked,
    ...asked,
    status: "requested",
    open: true,
    note: null,
    decidedBy: null,
    decidedAt: null,
    ...stamp(now),
  };
  try {
    await db.hallVisits.insertOne(doc);
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) {
      throw new AppError("CONFLICT", "You've asked to visit this venue already. Cancel that request to ask for another time.");
    }
    throw err;
  }
  await notifyHalls(db, app.log, {
    actor: customer.id,
    type: "hall.visit",
    title: `Site visit request: ${venue.name}`,
    body: `${doc.customerName} would like to visit ${whenOf(doc)}. Call ${doc.phone}, or accept or decline it.`,
    to: await venuePeople(db, { ...venue, venueId: venue._id }, permissionOf("visits")),
  });
  return doc;
}

export async function cancelVisit(app: FastifyInstance, db: Database, visit: WithId<HallVisitDoc>): Promise<WithId<HallVisitDoc>> {
  const now = new Date();
  if (!visit.open || visitEnd(visit) <= now) throw new AppError("ORDER_STATE", "This visit can't be cancelled now.");
  const done = await db.hallVisits.findOneAndUpdate(
    { _id: visit._id, open: true },
    { $set: { status: "cancelled", updatedAt: now }, $unset: { open: "" } },
    { returnDocument: "after" },
  );
  if (!done) throw new AppError("CONFLICT", "This visit just changed. Try again.");
  await notifyHalls(db, app.log, {
    actor: visit.customerId,
    type: "hall.visit",
    title: `Site visit cancelled: ${visit.venueName}`,
    body: `${visit.customerName} cancelled their visit ${whenOf(visit)}.`,
    to: await venuePeople(db, visit, permissionOf("visits")),
  });
  return done;
}

/** The venue accepts a requested visit, at the time asked or another, with an optional note. */
export async function acceptVisit(
  app: FastifyInstance,
  db: Database,
  visit: WithId<HallVisitDoc>,
  body: { date?: string | undefined; from?: string | undefined; to?: string | undefined; note?: string | undefined },
  by: By,
): Promise<WithId<HallVisitDoc>> {
  const now = new Date();
  if (visit.status !== "requested" || !visit.open) throw new AppError("ORDER_STATE", visit.status === "accepted" ? "This visit is accepted already." : "This visit isn't waiting for an answer.");
  const time = windowOf(body.date ?? visit.day, body.from ?? visit.from, body.to ?? visit.to, now);
  const note = body.note?.trim() || null;
  const done = await db.hallVisits.findOneAndUpdate(
    { _id: visit._id, status: "requested", open: true },
    { $set: { status: "accepted", ...time, note, decidedBy: by.actor.id, decidedAt: now, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!done) throw new AppError("CONFLICT", "This visit just changed. Try again.");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "halls", businessId: visit.businessId },
    action: "hall_visit.accept",
    target: { type: "hall_visit", id: visit._id },
    diff: { status: { from: "requested", to: "accepted" }, ...(time.day !== visit.day || time.from !== visit.from ? { when: { from: whenOf(visit), to: whenOf(time) } } : {}) },
    ip: by.ip ?? null,
  });
  const moved = time.day !== visit.day || time.from !== visit.from || time.to !== visit.to;
  await notifyHalls(db, app.log, {
    actor: by.actor.id ?? visit.vendorId,
    type: "hall.visit",
    title: `Site visit accepted: ${visit.venueName}`,
    body: `${moved ? `See you at another time: ${whenOf(time)}.` : `See you ${whenOf(time)}.`}${note ? ` ${note}` : ""}`,
    to: [{ userId: visit.customerId, link: venueLink(visit.venueId) }],
  });
  return done;
}

/** The venue declines a visit, requested or accepted, with a note for the customer. */
export async function declineVisit(app: FastifyInstance, db: Database, visit: WithId<HallVisitDoc>, note: string, by: By): Promise<WithId<HallVisitDoc>> {
  const now = new Date();
  if (!visit.open || visitEnd(visit) <= now) throw new AppError("ORDER_STATE", "This visit isn't open.");
  const done = await db.hallVisits.findOneAndUpdate(
    { _id: visit._id, open: true },
    { $set: { status: "declined", note, decidedBy: by.actor.id, decidedAt: now, updatedAt: now }, $unset: { open: "" } },
    { returnDocument: "after" },
  );
  if (!done) throw new AppError("CONFLICT", "This visit just changed. Try again.");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "halls", businessId: visit.businessId },
    action: "hall_visit.decline",
    target: { type: "hall_visit", id: visit._id },
    diff: { status: { from: visit.status, to: "declined" }, note: { from: null, to: note } },
    ip: by.ip ?? null,
  });
  await notifyHalls(db, app.log, {
    actor: by.actor.id ?? visit.vendorId,
    type: "hall.visit",
    title: `Site visit declined: ${visit.venueName}`,
    body: `${whenOf(visit)}. ${note}`,
    to: [{ userId: visit.customerId, link: venueLink(visit.venueId) }],
  });
  return done;
}
