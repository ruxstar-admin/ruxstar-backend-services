import type { FastifyInstance } from "fastify";
import type { Database, StayReservationDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { writeAudit } from "../../platform/audit.js";
import { addDays, atTime } from "../coaching/rules.js";
import { addMonths, daysBetween } from "../gym/rules.js";
import { notifyStays } from "../notifications/notify.js";
import { dayText, reservationLink, type By } from "./orders.js";
import { startOf, today } from "./rules.js";

/** The tenant is reminded on each of the last days the rent covers, the last one included. */
const REMIND_DAYS = 7;
const REMIND_AT = "09:00";

/** Rent can be marked received at most this many months ahead. */
const MONTHS_AHEAD = 12;

type Rented = Pick<StayReservationDoc, "moveIn" | "units" | "rent">;

/** The last day the rent covers: the months paid on Ruxstar and those the owner has marked received. `more` counts further months. */
export const paidUntil = (r: Rented, more = 0) => addDays(addMonths(r.moveIn, r.units + (r.rent?.months ?? 0) + more), -1);

/** A tenant living there by the month now. */
export const paysRent = (r: Pick<StayReservationDoc, "unit" | "status" | "until">, now = new Date()) =>
  r.unit === "month" && r.status === "moved_in" && (!r.until || r.until > now);

/** When the next daily reminder goes out: 9 am on each of the last days the rent covers. Null once they've passed. */
export function nextRentReminder(r: Rented, now: Date): Date | null {
  const last = paidUntil(r);
  for (let left = REMIND_DAYS - 1; left >= 0; left--) {
    const at = atTime(addDays(last, -left), REMIND_AT);
    if (at > now) return at;
  }
  return null;
}

function remind(app: FastifyInstance, db: Database, r: StayReservationDoc, actor: StayReservationDoc["vendorId"], now: Date) {
  const last = paidUntil(r);
  const left = daysBetween(today(now), last);
  const when = left < 0 ? `was paid until ${dayText(last)}` : `is paid until ${dayText(last)}, ${left === 0 ? "today" : left === 1 ? "tomorrow" : `${left} days from now`}`;
  return notifyStays(db, app.log, {
    actor,
    type: "stays.updated",
    title: `Rent reminder: ${r.propertyName}`,
    body: `Rent ${when}. ${r.rent?.note ? `Owner's note: ${r.rent.note}` : "Please pay the next month to the owner."}`,
    to: [{ userId: r.customerId, link: reservationLink(r) }],
  });
}

/**
 * The daily reminders that are due, each sent once. A stay whose paid months ended before reminders began gets none until the
 * owner marks rent received, and a tenant leaving by the last paid day gets none.
 */
export async function sendRentReminders(app: FastifyInstance, db: Database, now: Date): Promise<number> {
  for (const r of await db.staysReservations.find({ status: "moved_in", unit: "month", rentRemindAt: { $exists: false } }).limit(200).toArray()) {
    await db.staysReservations.updateOne({ _id: r._id, rentRemindAt: { $exists: false } }, { $set: { rentRemindAt: nextRentReminder(r, now) } });
  }
  let sent = 0;
  for (const r of await db.staysReservations.find({ rentRemindAt: { $lte: now } }).limit(200).toArray()) {
    const taken = await db.staysReservations.updateOne({ _id: r._id, rentRemindAt: r.rentRemindAt! }, { $set: { rentRemindAt: nextRentReminder(r, now) } });
    if (!taken.modifiedCount || !paysRent(r, now)) continue;
    const last = paidUntil(r);
    if (today(now) > last || (r.until && r.until <= startOf(addDays(last, 1)))) continue;
    await remind(app, db, r, r.vendorId, now);
    sent++;
  }
  return sent;
}

function assertPaysRent(r: StayReservationDoc, now: Date) {
  if (!paysRent(r, now)) throw new AppError("ORDER_STATE", "Rent is only for tenants living here by the month.");
}

const audit = (db: Database, by: By, r: StayReservationDoc, action: string, diff: Record<string, { from: unknown; to: unknown }>) =>
  writeAudit(db, { actor: by.actor, scope: { module: "stays", businessId: r.businessId }, action, target: { type: "stay_reservation", id: r._id }, diff, ip: by.ip ?? null });

/** The owner's note for the tenant: shown on their stay and added to every reminder. Null removes it. */
export async function setRentNote(db: Database, r: StayReservationDoc, by: By, note: string | null): Promise<StayReservationDoc> {
  assertPaysRent(r, new Date());
  const after = await db.staysReservations.findOneAndUpdate({ _id: r._id }, { $set: { "rent.note": note, updatedAt: new Date() } }, { returnDocument: "after" });
  await audit(db, by, r, "stay_reservation.rent_note", { rentNote: { from: r.rent?.note ?? null, to: note } });
  return after ?? r;
}

/** The owner reminds the tenant now, at most once a day. */
export async function remindRent(app: FastifyInstance, db: Database, r: StayReservationDoc, by: By): Promise<StayReservationDoc> {
  const now = new Date();
  assertPaysRent(r, now);
  const day = today(now);
  const after = await db.staysReservations.findOneAndUpdate(
    { _id: r._id, status: "moved_in", "rent.remindedOn": { $ne: day } },
    { $set: { "rent.remindedOn": day, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!after) throw new AppError("ORDER_STATE", "You've reminded this tenant today. You can send another tomorrow.");
  await audit(db, by, r, "stay_reservation.rent_reminder", { remindedOn: { from: r.rent?.remindedOn ?? null, to: day } });
  await remind(app, db, after, by.actor.id ?? r.vendorId, now);
  return after;
}

/**
 * The owner got the next month's rent: the date moves on a month and reminders start again near it. It only keeps track; no
 * money moves. `from` is the date they saw, so two taps or two people can't move it twice.
 */
export async function receiveRent(app: FastifyInstance, db: Database, r: StayReservationDoc, by: By, from: string): Promise<StayReservationDoc> {
  const now = new Date();
  assertPaysRent(r, now);
  const before = paidUntil(r);
  const moved = new AppError("CONFLICT", "The rent date changed just now. Check it and try again.");
  if (from !== before) throw moved;
  if (paidUntil(r, 1) > addMonths(today(now), MONTHS_AHEAD)) throw new AppError("ORDER_STATE", "Rent can be marked received up to 12 months ahead.");
  const months = r.rent?.months;
  const next = { ...r, rent: { ...r.rent, months: (months ?? 0) + 1 } };
  const after = await db.staysReservations.findOneAndUpdate(
    { _id: r._id, status: "moved_in", "rent.months": months === undefined ? { $exists: false } : months },
    { $set: { "rent.months": next.rent.months, rentRemindAt: nextRentReminder(next, now), updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!after) throw moved;
  await audit(db, by, r, "stay_reservation.rent_received", { paidUntil: { from: before, to: paidUntil(after) } });
  await notifyStays(db, app.log, {
    actor: by.actor.id ?? r.vendorId,
    type: "stays.updated",
    title: `Rent received: ${r.propertyName}`,
    body: `The owner marked your rent received. It's paid until ${dayText(paidUntil(after))}.`,
    to: [{ userId: r.customerId, link: reservationLink(r) }],
  });
  return after;
}
