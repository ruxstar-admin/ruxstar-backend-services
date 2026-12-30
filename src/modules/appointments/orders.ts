import type { FastifyInstance } from "fastify";
import type { GatewayPayment } from "../../adapters/payments.js";
import { MongoServerError, ObjectId, type ClientSession, type WithId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import type {
  ApptActor,
  ApptBookingDoc,
  ApptModule,
  ApptPatient,
  ApptPlaceDoc,
  ApptServiceDoc,
  ApptSlotDoc,
  ApptStaffDoc,
  AuditLogDoc,
  Database,
  NotificationDoc,
  TeamPermission,
} from "../../platform/db.js";
import { stamp } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { askRefunds, refundsToAsk } from "../payments/refunds.js";
import { askPayment, catchLatePayment, LATE_REASON, revive } from "../payments/track.js";
import { DAY_MS, dayOf, MAX_ORDER_TOTAL } from "../coaching/rules.js";
import { checkCode, giveBack, redeem } from "../coupons/coupons.js";
import { creditOrder, invoiceApptBooking } from "../invoices/issue.js";
import { notifyAppointment } from "../notifications/notify.js";
import { rupees } from "../pod/orders.js";
import { changeOf, apptLedger, apptSettings, nextApptOrderNo, refundPercent, refundRuleOf, sourceTypeOf, WORDS, type ApptSettings } from "./rules.js";
import { minuteOf, onStep, seatsOf, takenBySeat, ticksOf, whenText, windowOf } from "./times.js";

export interface By {
  kind: ApptActor;
  actor: AuditLogDoc["actor"];
  ip?: string | null;
}
export const SYSTEM: By = { kind: "system", actor: { id: null, kind: "system" } };

type Link = NotificationDoc["link"];
const invalid = (path: string, message: string) => new AppError("ORDER_INVALID", message, [{ path, message }]);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const bookingLink = (b: Pick<ApptBookingDoc, "_id" | "module">): Link => ({ screen: b.module === "salon" ? "salon_order" : "clinic_order", id: b._id.toHexString() });
export const boardLink = (module: ApptModule, placeId: ObjectId): Link => ({ screen: module === "salon" ? "vendor_salon" : "vendor_clinic", id: placeId.toHexString() });
export const placeLink = (module: ApptModule, placeId: ObjectId): Link => ({ screen: module, id: placeId.toHexString() });
export const permissionOf = (module: ApptModule, what: "bookings" | "block" | "cancel" | "arrivals") => `${module}.${what}` as TeamPermission;
/** Arrivals can be marked from this long before the start. */
export const ARRIVE_EARLY_MS = 30 * 60_000;
/** And until this long after the end. */
export const MARK_LATE_MS = DAY_MS;

/** The owner, and team members who see bookings: who hears about the place's appointments. */
async function placePeople(db: Database, b: Pick<ApptBookingDoc, "businessId" | "vendorId" | "placeId" | "module">) {
  const team = await db.employments
    .find({ businessId: b.businessId, status: "active", current: true, permissions: permissionOf(b.module, "bookings") }, { projection: { userId: 1 } })
    .toArray();
  return [b.vendorId, ...team.map((t) => t.userId)].map((userId) => ({ userId, link: boardLink(b.module, b.placeId) }));
}

// Picking.

/** The services asked for, live and of the place, within how many fit in one appointment. */
export function pickServices(all: WithId<ApptServiceDoc>[], ids: string[], rules: Pick<ApptSettings, "maxServicesPerBooking">): WithId<ApptServiceDoc>[] {
  if (ids.length > rules.maxServicesPerBooking) throw invalid("body/serviceIds", `Book up to ${count(rules.maxServicesPerBooking, "service")} at a time.`);
  return ids.map((id, i) => {
    const service = all.find((s) => s._id.toHexString() === id);
    if (!service || service.status === "removed") throw invalid(`body/serviceIds/${i}`, "This service isn't offered any more.");
    if (service.status !== "live") throw invalid(`body/serviceIds/${i}`, `${service.name} isn't taking bookings right now.`);
    return service;
  });
}

/** Staff who can do every one of the services, in the place's order. */
export function ableStaff(staff: WithId<ApptStaffDoc>[], services: Pick<ApptServiceDoc, "staffIds">[]): WithId<ApptStaffDoc>[] {
  return staff.filter((p) => p.status === "live" && services.every((s) => !s.staffIds.length || s.staffIds.some((id) => id.equals(p._id))));
}

/** Whether `startAt` can be booked for `minutes` with this person: on a quarter hour, inside their working window that day. */
export function fitsWindow(place: Pick<ApptPlaceDoc, "hours">, staff: Pick<ApptStaffDoc, "hours">, startAt: Date, minutes: number): boolean {
  if (!onStep(startAt)) return false;
  const day = dayOf(startAt);
  const window = windowOf(place.hours, staff.hours, day);
  if (!window) return false;
  const start = minuteOf(day, startAt);
  return start >= window.open && start + minutes <= window.close;
}

function patientOf(module: ApptModule, input: { name: string; age: number; gender: ApptPatient["gender"]; forSelf: boolean; reason?: string | null | undefined } | undefined): ApptPatient | null {
  if (module === "salon") {
    if (input) throw invalid("body/patient", "Salons don't take patient details.");
    return null;
  }
  if (!input) throw invalid("body/patient", "Say who the appointment is for: their name, age and gender.");
  return { name: input.name.trim(), age: input.age, gender: input.gender, forSelf: input.forSelf, reason: input.reason?.trim() || null };
}

/** Held time whose checkout is over: its bookings are checked with Cashfree and, unpaid, give it back. */
async function freeLapsedHolds(app: FastifyInstance, db: Database, staffId: ObjectId, ticks: Date[], now: Date) {
  const lapsed = await db.apptSlots.find({ staffId, startAt: { $in: ticks }, status: "held", holdUntil: { $lte: now } }, { projection: { bookingId: 1 } }).toArray();
  const ids = [...new Set(lapsed.flatMap((s) => (s.bookingId ? [s.bookingId.toHexString()] : [])))];
  for (const id of ids) {
    const booking = await db.apptBookings.findOne({ _id: new ObjectId(id) });
    if (booking) await syncApptPayment(app, db, booking).catch(() => booking);
    else await db.apptSlots.deleteMany({ bookingId: new ObjectId(id), status: "held" });
  }
}

const slotDocs = (staff: WithId<ApptStaffDoc>, ticks: Date[], fields: Pick<ApptSlotDoc, "status" | "bookingId" | "holdUntil" | "note" | "by">, now: Date, seat = 0): ApptSlotDoc[] =>
  ticks.map((t) => ({
    _id: new ObjectId(),
    staffId: staff._id,
    placeId: staff.placeId,
    businessId: staff.businessId,
    startAt: t,
    endAt: new Date(t.getTime() + 15 * 60_000),
    ...fields,
    ...(seat ? { seat } : {}),
    createdAt: now,
  }));
const seatNumbers = (staff: Pick<ApptStaffDoc, "seats">) => Array.from({ length: seatsOf(staff) }, (_, i) => i);

/** One at a time: the driver's bulk writes pass the client's timeoutMS on to themselves, refused inside a transaction. */
async function insertSlots(db: Database, docs: ApptSlotDoc[], session: ClientSession) {
  for (const doc of docs) await db.apptSlots.insertOne(doc, { session });
}

/**
 * Books services back to back with one staff member, or whoever able is free first: checks the pick, holds their time
 * (the appointment and the place's buffer) for the checkout and saves the booking. The unique staff member, seat and quarter
 * hour of each held piece of time is what stops two appointments overlapping.
 */
export async function placeBooking(
  app: FastifyInstance,
  db: Database,
  input: {
    place: WithId<ApptPlaceDoc>;
    customer: { id: ObjectId; phone: string; name: string | null };
    body: {
      serviceIds: string[];
      staffId?: string | null | undefined;
      startAt: string;
      note?: string | null | undefined;
      patient?: { name: string; age: number; gender: ApptPatient["gender"]; forSelf: boolean; reason?: string | null | undefined } | undefined;
      coupon?: string | undefined;
    };
  },
): Promise<ApptBookingDoc> {
  const { place, customer, body } = input;
  const module = place.module;
  const words = WORDS[module];
  const settings = await apptSettings(db, module);
  const now = new Date();
  if (place.status !== "live") throw new AppError("NOT_FOUND", `This ${words.place} isn't taking bookings.`);
  if (place.vendorId.equals(customer.id)) throw invalid("body", `You can't book at your own ${words.place}. Block the time on your board instead.`);
  const patient = patientOf(module, body.patient);

  const [allServices, allStaff] = await Promise.all([
    db.apptServices.find({ placeId: place._id }).toArray(),
    db.apptStaff.find({ placeId: place._id, status: "live" }).sort({ order: 1, _id: 1 }).toArray(),
  ]);
  const services = pickServices(allServices, body.serviceIds, settings);
  const minutes = services.reduce((s, x) => s + x.minutes, 0);
  const items = services.reduce((s, x) => s + x.price, 0);
  const able = ableStaff(allStaff, services);
  if (body.staffId && !able.some((p) => p._id.toHexString() === body.staffId)) {
    throw invalid("body/staffId", able.length ? `Pick a ${words.staff} who does every one of these.` : `No one ${words.staff} does all of these. Book them separately.`);
  }
  if (!able.length) throw invalid("body/serviceIds", `No one ${words.staff} does all of these. Book them separately.`);

  const startAt = new Date(body.startAt);
  if (!onStep(startAt)) throw invalid("body/startAt", "Pick a start time on the quarter hour.");
  if (startAt.getTime() < now.getTime() + settings.leadMinutes * 60_000) {
    throw new AppError("CONFLICT", settings.leadMinutes ? `Appointments start at least ${count(settings.leadMinutes, "minute")} from now. Pick a later time.` : "This time has passed. Pick a later one.");
  }
  if (startAt.getTime() > now.getTime() + settings.bookAheadDays * DAY_MS) {
    throw invalid("body/startAt", `Appointments open ${count(settings.bookAheadDays, "day")} ahead. Pick an earlier date.`);
  }
  const candidates = (body.staffId ? able.filter((p) => p._id.toHexString() === body.staffId) : able).filter((p) => fitsWindow(place, p, startAt, minutes));
  if (!candidates.length) {
    throw new AppError("CONFLICT", body.staffId ? `${able.find((p) => p._id.toHexString() === body.staffId)!.name} isn't working then. Pick another time.` : `Nobody is working then. Pick another time.`);
  }

  let coupon: ApptBookingDoc["price"]["coupon"] = null;
  let discount = 0;
  if (body.coupon) {
    const check = await checkCode(db, body.coupon, { module, shop: { id: place.businessId, name: place.businessName }, customerId: customer.id, items });
    if (check.problem !== null) throw new AppError("COUPON_INVALID", check.problem, [{ path: "body/coupon", message: check.problem }]);
    coupon = { id: check.coupon._id, code: check.coupon.code, fundedBy: check.coupon.fundedBy };
    discount = check.discount;
  }
  const platformFee = settings.platformFee;
  const vendorFunded = coupon?.fundedBy === "vendor";
  const charged = vendorFunded ? items - discount : items;
  const total = items - discount + platformFee;
  if (total > MAX_ORDER_TOTAL) throw invalid("body", "Payments over ₹5,00,000 can't be made online. Book fewer services.");
  const commission = Math.round((charged * settings.commissionBps) / 10_000);
  const vendorShare = items - (vendorFunded ? discount : 0) - commission;

  const id = new ObjectId();
  const holdUntil = new Date(now.getTime() + settings.holdMinutes * 60_000);
  const endAt = new Date(startAt.getTime() + minutes * 60_000);
  const heldUntil = new Date(endAt.getTime() + place.bufferMinutes * 60_000);
  const ticks = ticksOf(startAt, minutes + place.bufferMinutes);
  const base: Omit<ApptBookingDoc, "staffId" | "staffName"> = {
    _id: id,
    orderNo: 0,
    module,
    placeId: place._id,
    businessId: place.businessId,
    vendorId: place.vendorId,
    customerId: customer.id,
    customerName: customer.name ?? "Customer",
    placeName: place.name,
    businessName: place.businessName,
    anyStaff: !body.staffId,
    services: services.map((s) => ({ id: s._id, name: s.name, category: s.category, minutes: s.minutes, price: s.price })),
    minutes,
    startAt,
    endAt,
    heldUntil,
    note: body.note?.trim() || null,
    patient,
    price: { items, platformFee, total, commissionBps: settings.commissionBps, commission, discount, coupon },
    vendorShare,
    ruxstarShare: total - vendorShare,
    refundRule: refundRuleOf(place.refunds, settings),
    changeHours: place.changeHours ?? null,
    status: "awaiting_payment",
    timeline: [{ status: "awaiting_payment", at: now, by: "customer" }],
    payment: { gatewayOrderId: `rxt_${id.toHexString()}`, sessionId: "", paymentId: null, paidAt: null },
    holdUntil,
    refunds: [],
    cancellation: null,
    arrival: null,
    reason: null,
    releaseAt: null,
    releasedAt: null,
    ...stamp(now),
  };

  let booking: ApptBookingDoc | null = null;
  pick: for (const staff of candidates) {
    await freeLapsedHolds(app, db, staff._id, ticks, now);
    for (const seat of seatNumbers(staff)) {
      const attempt: ApptBookingDoc = { ...base, staffId: staff._id, staffName: staff.name, ...(seat ? { seat } : {}) };
      try {
        await db.transaction(async (session) => {
          await insertSlots(db, slotDocs(staff, ticks, { status: "held", bookingId: id, holdUntil, note: null, by: null }, now, seat), session);
          attempt.orderNo = await nextApptOrderNo(db, module, session);
          await db.apptBookings.insertOne(attempt, { session });
        });
        booking = attempt;
        break pick;
      } catch (err) {
        if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
      }
    }
  }
  if (!booking) {
    throw new AppError(
      "CONFLICT",
      body.staffId
        ? `${candidates[0]!.name} is booked at ${whenText(startAt, endAt)}. Pick another time.`
        : `Everyone is booked at ${whenText(startAt, endAt)}. Pick another time.`,
    );
  }

  try {
    const origin = app.config.apiUrl;
    const { sessionId } = await app.payments.createOrder({
      orderId: booking.payment!.gatewayOrderId,
      amount: total,
      customer: { id: customer.id.toHexString(), phone: customer.phone.slice(-10), name: customer.name ?? "Customer" },
      note: `${place.name}: ${services.map((s) => s.name).join(", ")}`.slice(0, 200),
      returnUrl: origin ? `${origin}/pay/appointment/${id.toHexString()}/done` : null,
      notifyUrl: origin ? `${origin}/webhooks/cashfree` : null,
    });
    const saved = await db.apptBookings.findOneAndUpdate({ _id: id }, { $set: { "payment.sessionId": sessionId } }, { returnDocument: "after" });
    return saved ?? booking;
  } catch (err) {
    await cancelAppt(app, db, booking, SYSTEM, { reason: "The payment couldn't be set up.", gatewayKnown: false, quiet: true });
    throw err;
  }
}

const servicesText = (b: Pick<ApptBookingDoc, "services">) => b.services.map((s) => s.name).join(", ");

async function tellBooked(app: FastifyInstance, db: Database, b: ApptBookingDoc) {
  const when = whenText(b.startAt, b.endAt);
  await notifyAppointment(db, app.log, {
    actor: b.customerId,
    type: "appointment.booked",
    title: `Booked: ${b.placeName}`,
    body: `${servicesText(b)} with ${b.staffName}, ${when}. Booking #${b.orderNo}.`,
    to: [{ userId: b.customerId, link: bookingLink(b) }],
  });
  const who = b.patient && !b.patient.forSelf ? `${b.customerName} for ${b.patient.name}` : b.customerName;
  await notifyAppointment(db, app.log, {
    actor: b.customerId,
    type: "appointment.booked",
    title: `New appointment #${b.orderNo}`,
    body: `${who}: ${servicesText(b)} with ${b.staffName}, ${when}.${b.vendorShare > 0 ? ` ${rupees(b.vendorShare)} to you after it.` : ""}`,
    to: await placePeople(db, b),
  });
}

/** The payment went through: the time is the customer's, and the money waits in pending until the appointment ends. Safe to repeat. */
export async function confirmAppt(app: FastifyInstance, db: Database, booking: ApptBookingDoc, paymentId: string | null): Promise<ApptBookingDoc> {
  const now = new Date();
  const after = await db.transaction(async (session) => {
    const done = await db.apptBookings.findOneAndUpdate(
      { _id: booking._id, status: "awaiting_payment" },
      {
        $set: { status: "confirmed", "payment.paymentId": paymentId, "payment.paidAt": now, holdUntil: null, releaseAt: booking.endAt, updatedAt: now },
        $push: { timeline: { status: "confirmed", at: now, by: "system" } },
      },
      { session, returnDocument: "after" },
    );
    if (!done) return null;
    await db.apptSlots.updateMany({ bookingId: booking._id, status: "held" }, { $set: { status: "booked", holdUntil: null } }, { session });
    for (const entry of apptLedger(done, now, { kind: "payment" })) await db.ledgerEntries.insertOne(entry, { session });
    await redeem(db, done, session);
    const issued = await invoiceApptBooking(db, done, session);
    if (issued.length) done.invoices = [...(done.invoices ?? []), ...issued];
    return done;
  });
  if (!after) return (await db.apptBookings.findOne({ _id: booking._id })) ?? booking;
  await tellBooked(app, db, after);
  return after;
}

/** Whether a paid appointment can be cancelled now: for the customer, before it starts; for the place, before it ends. */
export function cancellable(b: Pick<ApptBookingDoc, "status" | "startAt" | "endAt" | "releasedAt">, kind: ApptActor, now = new Date()): boolean {
  return b.status === "confirmed" && !b.releasedAt && (kind === "customer" ? b.startAt > now : b.endAt > now);
}

/**
 * Cancels an appointment. Unpaid: its payment is stopped at Cashfree and the time goes back; if it was paid meanwhile, it is
 * confirmed instead. Paid: refunded by the booking's tiers when the customer does it and in full, platform fee included, when
 * the place or Ruxstar does.
 */
export async function cancelAppt(
  app: FastifyInstance,
  db: Database,
  booking: ApptBookingDoc,
  by: By,
  opts: { reason: string; gatewayKnown?: boolean; quiet?: boolean },
): Promise<ApptBookingDoc> {
  if (booking.status === "cancelled") throw new AppError("ORDER_STATE", "This appointment is cancelled already.");
  if (booking.status === "awaiting_payment" && booking.payment && opts.gatewayKnown !== false) {
    try {
      await app.payments.terminate(booking.payment.gatewayOrderId);
    } catch {
      const now = await syncApptPayment(app, db, booking, { noExpiry: true });
      if (now.status !== "confirmed") throw new AppError("PAYMENTS_UNAVAILABLE");
      if (by.kind === "customer" || by.kind === "system") return now;
      booking = now;
    }
  }
  return booking.status === "awaiting_payment" ? dropUnpaid(app, db, booking, by, opts) : cancelPaid(app, db, booking, by, opts);
}

async function dropUnpaid(app: FastifyInstance, db: Database, booking: ApptBookingDoc, by: By, opts: { reason: string; quiet?: boolean }) {
  const now = new Date();
  const after = await db.transaction(async (session) => {
    const done = await db.apptBookings.findOneAndUpdate(
      { _id: booking._id, status: "awaiting_payment" },
      { $set: { status: "cancelled", reason: opts.reason, holdUntil: null, updatedAt: now }, $push: { timeline: { status: "cancelled", at: now, by: by.kind } } },
      { session, returnDocument: "after" },
    );
    if (!done) return null;
    await db.apptSlots.deleteMany({ bookingId: booking._id }, { session });
    return done;
  });
  if (!after) {
    const current = await db.apptBookings.findOne({ _id: booking._id });
    if (current?.status === "cancelled" || current?.status === "confirmed") return current;
    throw new AppError("ORDER_STATE");
  }
  if (!opts.quiet && by.kind === "system") {
    await notifyAppointment(db, app.log, {
      actor: booking.customerId,
      type: "appointment.updated",
      title: "Appointment not completed",
      body: `The payment for ${booking.placeName} didn't finish in time, so the time went back. Book again any time.`,
      to: [{ userId: booking.customerId, link: placeLink(booking.module, booking.placeId) }],
    });
  }
  return after;
}

async function cancelPaid(app: FastifyInstance, db: Database, booking: ApptBookingDoc, by: By, opts: { reason: string; quiet?: boolean }): Promise<ApptBookingDoc> {
  const now = new Date();
  const result = await db.transaction(async (session) => {
    const current = await db.apptBookings.findOne({ _id: booking._id }, { session });
    if (!current || current.status !== "confirmed") throw new AppError("ORDER_STATE", "This appointment can't be cancelled now.");
    if (!cancellable(current, by.kind, now)) {
      throw new AppError("ORDER_STATE", by.kind === "customer" ? "This appointment has started, so it can't be cancelled." : "This appointment is over, so it can't be cancelled.");
    }
    const percent = by.kind === "customer" ? refundPercent(current.refundRule, current.startAt, now) : 100;
    const vendorFunded = current.price.coupon?.fundedBy === "vendor";
    const refund = Math.round((current.price.total * percent) / 100);
    const vendorBack = Math.round((current.vendorShare * percent) / 100);
    const supply = Math.round(((current.price.items - (vendorFunded ? (current.price.discount ?? 0) : 0)) * percent) / 100);
    const fee = Math.round((current.price.platformFee * percent) / 100);
    const entry = refund > 0 ? { refundId: `rfa_${current._id.toHexString()}`, amount: refund, reason: opts.reason, by: by.kind, status: "pending" as const, at: now } : null;
    const done = await db.apptBookings.findOneAndUpdate(
      { _id: current._id, updatedAt: current.updatedAt },
      {
        $set: {
          status: "cancelled",
          cancellation: { by: by.kind, actorId: by.actor.id, reason: opts.reason, percent, refund, vendorBack, at: now },
          reason: opts.reason,
          releaseAt: percent === 100 ? null : current.endAt,
          releasedAt: percent === 100 ? now : null,
          updatedAt: now,
        },
        $push: { timeline: { status: "cancelled" as const, at: now, by: by.kind }, ...(entry ? { refunds: entry } : {}) },
      },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("CONFLICT", "This appointment just changed. Try again.");
    await db.apptSlots.deleteMany({ bookingId: current._id }, { session });
    if (entry) {
      for (const line of apptLedger(done, now, { kind: "refund", refund, vendorBack })) await db.ledgerEntries.insertOne(line, { session });
      const credited = await creditOrder(db, sourceTypeOf(done.module), done._id, { id: entry.refundId, reason: entry.reason, amount: supply, fee }, session);
      if (credited.length) done.invoices = [...(done.invoices ?? []), ...credited];
    }
    if (percent === 100) await giveBack(db, done, session);
    if (by.kind !== "system") {
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module: done.module, businessId: current.businessId },
          action: "appt_booking.cancel",
          target: { type: "appt_booking", id: current._id },
          diff: { refund: { from: 0, to: refund }, reason: { from: null, to: opts.reason } },
          ip: by.ip ?? null,
        },
        session,
      );
    }
    return { done, refund };
  });
  const after = result.refund > 0 ? await askApptRefund(app, db, result.done) : result.done;

  if (!opts.quiet) {
    const when = whenText(booking.startAt, booking.endAt);
    if (by.kind === "customer") {
      await notifyAppointment(db, app.log, {
        actor: booking.customerId,
        type: "appointment.updated",
        title: `#${booking.orderNo} cancelled`,
        body: `${booking.customerName} cancelled ${servicesText(booking)} with ${booking.staffName}, ${when}. The time is free again.`,
        to: await placePeople(db, booking),
      });
    } else {
      await notifyAppointment(db, app.log, {
        actor: by.actor.id ?? booking.vendorId,
        type: "appointment.updated",
        title: `${booking.placeName}: appointment cancelled`,
        body: `${when}. ${opts.reason}${result.refund > 0 ? ` Your ${rupees(result.refund)} is being refunded.` : ""}`,
        to: [{ userId: booking.customerId, link: bookingLink(booking) }],
      });
    }
  }
  return after;
}

/** Asks Cashfree for each refund still on its way, or how it's going. Safe to repeat. */
export const askApptRefund = (app: FastifyInstance, db: Database, booking: ApptBookingDoc): Promise<ApptBookingDoc> =>
  askRefunds(app, db.apptBookings, booking, `Ruxstar ${booking.module} #${booking.orderNo}`);

/** Paid after it was cancelled or ran out of time: refunded in full, once. */
const lateAppt = (app: FastifyInstance, db: Database, booking: ApptBookingDoc) =>
  catchLatePayment(app, db, db.apptBookings, booking, {
    confirm: async (answer) => {
      const back = await revive(db, db.apptBookings, booking, answer, async (session, b) => {
        const place = await db.apptPlaces.findOne({ _id: b.placeId, status: "live" }, { session });
        const staff = await db.apptStaff.findOne({ _id: b.staffId, status: "live" }, { session });
        if (!place || !staff || b.startAt <= new Date()) return false;
        const ticks = ticksOf(b.startAt, (b.endAt.getTime() - b.startAt.getTime()) / 60_000 + place.bufferMinutes);
        const taken = takenBySeat(await db.apptSlots.find({ staffId: staff._id, startAt: { $in: ticks } }, { session }).toArray(), seatsOf(staff));
        const seat = taken.findIndex((t) => !t.size);
        if (seat < 0) return false;
        await insertSlots(db, slotDocs(staff, ticks, { status: "held", bookingId: b._id, holdUntil: b.holdUntil, note: null, by: null }, new Date(), seat), session);
        await db.apptBookings.updateOne({ _id: b._id }, seat ? { $set: { seat } } : { $unset: { seat: "" } }, { session });
        return true;
      });
      return back && confirmAppt(app, db, back, answer.paymentId);
    },
    field: "refunds",
    refund: (at) => ({ refundId: `rfa_${booking._id.toHexString()}_late`, amount: booking.price.total, reason: LATE_REASON, by: "system", status: "pending", at }),
    ledger: (done, at) => [...apptLedger(done, at, { kind: "payment" }), ...apptLedger(done, at, { kind: "refund", refund: done.price.total, vendorBack: done.vendorShare })],
    tell: (done) => notifyAppointment(db, app.log, { actor: done.customerId, type: "appointment.updated", title: `#${done.orderNo}: payment refunded`, body: LATE_REASON, to: [{ userId: done.customerId, link: bookingLink(done) }] }),
  });

/** While an appointment waits for payment, asks Cashfree whether it was paid; once the hold is up, an unpaid one gives its time back. */
export async function syncApptPayment(app: FastifyInstance, db: Database, booking: ApptBookingDoc, { noExpiry = false }: { noExpiry?: boolean } = {}): Promise<ApptBookingDoc> {
  if (booking.status !== "awaiting_payment" || !booking.payment) return askApptRefund(app, db, await lateAppt(app, db, booking));
  let answer: GatewayPayment;
  try {
    ({ answer, doc: booking } = await askPayment(app, db.apptBookings, booking, booking.payment));
  } catch {
    return booking;
  }
  if (answer.status === "paid") return confirmAppt(app, db, booking, answer.paymentId);
  if (noExpiry) return booking;
  if (answer.status === "expired" || answer.status === "terminated") {
    return cancelAppt(app, db, booking, SYSTEM, { reason: "The payment didn't go through.", gatewayKnown: false });
  }
  if (booking.holdUntil && booking.holdUntil.getTime() <= Date.now()) {
    return cancelAppt(app, db, booking, SYSTEM, { reason: "The payment didn't finish in time." });
  }
  return booking;
}

/** Once an appointment ends, what the place keeps of it moves to its available balance, and Ruxstar's share to Ruxstar's. */
export async function releaseApptShares(app: FastifyInstance, db: Database, filter: { vendorId?: ObjectId; _id?: ObjectId }, now = new Date()): Promise<number> {
  const due = await db.apptBookings.find({ ...filter, releaseAt: { $lte: now } }).limit(100).toArray();
  let released = 0;
  for (const booking of due) {
    released += await db
      .transaction(async (session) => {
        const current = await db.apptBookings.findOne({ _id: booking._id }, { session });
        if (!current || current.releasedAt || !current.releaseAt || current.releaseAt > now) return 0;
        for (const entry of apptLedger(current, now, { kind: "release" })) await db.ledgerEntries.insertOne(entry, { session });
        const res = await db.apptBookings.updateOne(
          { _id: current._id, updatedAt: current.updatedAt },
          { $set: { releasedAt: now, releaseAt: null, updatedAt: now } },
          { session },
        );
        if (!res.modifiedCount) throw new AppError("CONFLICT");
        return 1;
      })
      .catch((err: unknown) => {
        app.log.warn({ err: (err as Error).message, booking: booking._id.toHexString() }, "Appointment share not released; the next sweep retries it");
        return 0;
      });
  }
  return released;
}

/** Marks whether the customer came: arrived from 30 minutes before the start, no-show from the start, until a day after the end. */
export async function markArrival(db: Database, booking: ApptBookingDoc, status: "arrived" | "no_show", by: By): Promise<ApptBookingDoc> {
  if (booking.status !== "confirmed") throw new AppError("ORDER_STATE", "Only paid appointments that aren't cancelled can be marked.");
  const now = Date.now();
  const from = status === "arrived" ? booking.startAt.getTime() - ARRIVE_EARLY_MS : booking.startAt.getTime();
  if (now < from) throw new AppError("ORDER_STATE", status === "arrived" ? "Mark arrivals from 30 minutes before the appointment." : "Mark a no-show once the appointment has started.");
  if (now > booking.endAt.getTime() + MARK_LATE_MS) throw new AppError("ORDER_STATE", "Arrivals can be marked until a day after the appointment.");
  const at = new Date(now);
  return db.transaction(async (session) => {
    const done = await db.apptBookings.findOneAndUpdate(
      { _id: booking._id, status: "confirmed" },
      { $set: { arrival: { status, by: by.actor.id!, at }, updatedAt: at } },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("ORDER_STATE");
    await writeAudit(
      db,
      {
        actor: by.actor,
        scope: { module: booking.module, businessId: booking.businessId },
        action: "appt_booking.arrival",
        target: { type: "appt_booking", id: booking._id },
        diff: { arrival: { from: booking.arrival?.status ?? null, to: status } },
        ip: by.ip ?? null,
      },
      session,
    );
    return done;
  });
}

// Blocks.

/** The quarter hours from `startAt` up to `endAt`, checked: on the quarter hour, in order, not over, at most a day. */
function rangeOf(startAt: string, endAt: string, now: Date): Date[] {
  const start = new Date(startAt);
  const end = new Date(endAt);
  if (!onStep(start)) throw invalid("body/startAt", "Start on the quarter hour.");
  if (!onStep(end)) throw invalid("body/endAt", "End on the quarter hour.");
  if (end <= start) throw invalid("body/endAt", "End after the start.");
  if (end.getTime() - start.getTime() > DAY_MS) throw invalid("body/endAt", "Block up to a day at a time.");
  if (end <= now) throw invalid("body/endAt", "This time is over.");
  return ticksOf(start, (end.getTime() - start.getTime()) / 60_000);
}

/** Blocks a staff member's free time so nobody can book it, with a note. All or none: one taken quarter hour stops the lot. */
export async function blockTime(app: FastifyInstance, db: Database, staff: WithId<ApptStaffDoc>, input: { startAt: string; endAt: string; note: string | null }, by: By, module: ApptModule): Promise<number> {
  const now = new Date();
  const ticks = rangeOf(input.startAt, input.endAt, now);
  await freeLapsedHolds(app, db, staff._id, ticks, now);
  try {
    await db.transaction(async (session) => {
      for (const seat of seatNumbers(staff)) {
        await insertSlots(db, slotDocs(staff, ticks, { status: "blocked", bookingId: null, holdUntil: null, note: input.note, by: by.actor.id }, now, seat), session);
      }
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module, businessId: staff.businessId },
          action: "appt_time.block",
          target: { type: "appt_staff", id: staff._id },
          diff: { minutes: { from: 0, to: ticks.length * 15 }, ...(input.note ? { note: { from: null, to: input.note } } : {}) },
          ip: by.ip ?? null,
        },
        session,
      );
    });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) {
      const taken = await db.apptSlots.find({ staffId: staff._id, startAt: { $in: ticks } }).sort({ startAt: 1 }).limit(1).toArray();
      const t = taken[0];
      throw new AppError("CONFLICT", t ? `${whenText(t.startAt, t.endAt)} is ${t.status === "blocked" ? "blocked already" : "booked"}. Leave it out.` : "Some of this time was just taken.");
    }
    throw err;
  }
  return ticks.length;
}

export async function unblockTime(db: Database, staff: WithId<ApptStaffDoc>, input: { startAt: string; endAt: string }, by: By, module: ApptModule): Promise<number> {
  const ticks = rangeOf(input.startAt, input.endAt, new Date(0));
  const blocked = { staffId: staff._id, startAt: { $in: ticks }, status: "blocked" as const };
  const res = await db.apptSlots.deleteMany({ ...blocked, seat: { $exists: false } });
  await db.apptSlots.deleteMany(blocked);
  if (res.deletedCount) {
    await writeAudit(db, {
      actor: by.actor,
      scope: { module, businessId: staff.businessId },
      action: "appt_time.unblock",
      target: { type: "appt_staff", id: staff._id },
      diff: { minutes: { from: 0, to: res.deletedCount * 15 } },
      ip: by.ip ?? null,
    });
  }
  return res.deletedCount;
}

/**
 * Saves changes to a staff member. More seats: their blocked time covers the new ones too. Fewer: only once nobody still to
 * come has a seat being taken away.
 */
export async function changeStaff(db: Database, staff: WithId<ApptStaffDoc>, shaped: Partial<ApptStaffDoc>): Promise<void> {
  const now = new Date();
  const before = seatsOf(staff);
  const after = shaped.seats ?? before;
  await db.transaction(async (session) => {
    await db.apptStaff.updateOne({ _id: staff._id }, { $set: { ...shaped, updatedAt: now } }, { session });
    if (after < before) {
      const extra = { staffId: staff._id, seat: { $gte: after } };
      const taken = await db.apptSlots.find({ ...extra, status: { $ne: "blocked" }, endAt: { $gt: now } }, { session }).sort({ startAt: 1 }).limit(1).toArray();
      if (taken[0]) throw new AppError("CONFLICT", `${staff.name} has more than ${count(after, "customer")} booked around ${whenText(taken[0].startAt, taken[0].endAt)}. Lower it after that.`);
      await db.apptSlots.deleteMany({ ...extra, status: "blocked" }, { session });
    } else if (after > before) {
      const blocks = await db.apptSlots.find({ staffId: staff._id, status: "blocked", seat: { $exists: false }, endAt: { $gt: now } }, { session }).toArray();
      for (let seat = before; seat < after; seat++) await insertSlots(db, blocks.map((d) => ({ ...d, _id: new ObjectId(), seat })), session);
    }
  });
}

// Changing the time.

/**
 * The customer's one change of time: the same person, services and price. The new time is taken and the old one given back
 * together, so a time someone else has leaves the appointment, and the change, as they were. No money moves.
 */
export async function moveBooking(app: FastifyInstance, db: Database, place: WithId<ApptPlaceDoc>, booking: ApptBookingDoc, input: string): Promise<ApptBookingDoc> {
  const now = new Date();
  const words = WORDS[booking.module];
  const settings = await apptSettings(db, booking.module);
  const allowed = changeOf(booking, now);
  if (!allowed.allowed) throw new AppError("ORDER_STATE", allowed.note);
  const staff = await db.apptStaff.findOne({ _id: booking.staffId, status: "live" });
  if (!staff) throw new AppError("CONFLICT", `${booking.staffName} isn't taking bookings now, so the time can't be changed.`);
  const startAt = new Date(input);
  if (!onStep(startAt)) throw invalid("body/startAt", "Pick a start time on the quarter hour.");
  if (startAt.getTime() === booking.startAt.getTime()) throw invalid("body/startAt", "That's the time you have now. Pick another.");
  if (startAt.getTime() < now.getTime() + settings.leadMinutes * 60_000) throw new AppError("CONFLICT", "This time is too soon. Pick a later time.");
  if (startAt.getTime() > now.getTime() + settings.bookAheadDays * DAY_MS) throw invalid("body/startAt", `Appointments open ${count(settings.bookAheadDays, "day")} ahead. Pick an earlier date.`);
  if (!fitsWindow(place, staff, startAt, booking.minutes)) throw new AppError("CONFLICT", `${staff.name} isn't working then. Pick another time.`);
  const endAt = new Date(startAt.getTime() + booking.minutes * 60_000);
  const ticks = ticksOf(startAt, booking.minutes + place.bufferMinutes);
  await freeLapsedHolds(app, db, staff._id, ticks, now);

  let after: ApptBookingDoc | null = null;
  for (const seat of seatNumbers(staff)) {
    try {
      after = await db.transaction(async (session) => {
        const at = new Date();
        const current = await db.apptBookings.findOne({ _id: booking._id }, { session });
        const still = current && changeOf(current, at);
        if (!still?.allowed) throw new AppError("ORDER_STATE", still?.note);
        const done = await db.apptBookings.findOneAndUpdate(
          { _id: booking._id, updatedAt: current!.updatedAt },
          {
            $set: { startAt, endAt, heldUntil: new Date(endAt.getTime() + place.bufferMinutes * 60_000), releaseAt: endAt, moved: { from: current!.startAt, to: startAt, at }, updatedAt: at, ...(seat ? { seat } : {}) },
            ...(seat ? {} : { $unset: { seat: "" as const } }),
          },
          { session, returnDocument: "after" },
        );
        if (!done) throw new AppError("CONFLICT", "This appointment just changed. Try again.");
        await db.apptSlots.deleteMany({ bookingId: booking._id }, { session });
        await insertSlots(db, slotDocs(staff, ticks, { status: "booked", bookingId: booking._id, holdUntil: null, note: null, by: null }, at, seat), session);
        return done;
      });
      break;
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    }
  }
  if (!after) throw new AppError("CONFLICT", `${staff.name} is booked at ${whenText(startAt, endAt)}. Your appointment is unchanged. Pick another time.`);

  const was = whenText(booking.startAt, booking.endAt);
  const is = whenText(startAt, endAt);
  await notifyAppointment(db, app.log, {
    actor: booking.customerId,
    type: "appointment.updated",
    title: `Time changed: ${booking.placeName}`,
    body: `Your appointment with ${after.staffName} is now ${is}. It was ${was}.`,
    to: [{ userId: booking.customerId, link: bookingLink(after) }],
  });
  await notifyAppointment(db, app.log, {
    actor: booking.customerId,
    type: "appointment.updated",
    title: `#${booking.orderNo}: time changed`,
    body: `${booking.customerName} moved ${servicesText(booking)} with ${after.staffName} at your ${words.place} to ${is}. It was ${was}.`,
    to: await placePeople(db, after),
  });
  return after;
}

// Places.

/** A place's listing fields follow its live services: the categories offered and the lowest price. */
export async function refreshPlace(db: Database, placeId: ObjectId): Promise<void> {
  const services = await db.apptServices.find({ placeId, status: "live" }, { projection: { category: 1, price: 1 } }).toArray();
  const categories = [...new Set(services.map((s) => s.category))];
  const priceFrom = services.length ? Math.min(...services.map((s) => s.price)) : null;
  await db.apptPlaces.updateOne({ _id: placeId }, { $set: { categories, priceFrom } });
}

/** Every appointment still to come at a place or with a staff member: unpaid ones are dropped, paid ones refunded in full. */
export async function cancelUpcoming(app: FastifyInstance, db: Database, filter: { placeId?: ObjectId; staffId?: ObjectId }, by: By, reason: string): Promise<number> {
  const now = new Date();
  let refunded = 0;
  for (const booking of await db.apptBookings.find({ ...filter, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: now } }).toArray()) {
    if (booking.status === "confirmed" && !cancellable(booking, by.kind, now)) continue;
    try {
      const done = await cancelAppt(app, db, booking, by, { reason });
      if (booking.status === "confirmed" && done.refunds.length > booking.refunds.length) refunded++;
    } catch (err) {
      app.log.error({ err: (err as Error).message, booking: booking._id.toHexString() }, "Appointment not cancelled with its place");
    }
  }
  return refunded;
}

/** Ruxstar takes a place down: it leaves the listings, and every appointment still to come is cancelled and refunded in full. */
export async function takeDownPlace(app: FastifyInstance, db: Database, place: WithId<ApptPlaceDoc>, by: By & { kind: "staff" }, reason: string) {
  if (place.status === "removed") throw new AppError("CONFLICT", `This ${WORDS[place.module].place} is taken down already.`);
  const now = new Date();
  const res = await db.apptPlaces.updateOne({ _id: place._id, status: place.status }, { $set: { status: "removed", removal: { actorId: by.actor.id!, reason, at: now }, updatedAt: now } });
  if (!res.modifiedCount) throw new AppError("CONFLICT");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: place.module, businessId: place.businessId },
    action: "appt_place.take_down",
    target: { type: "appt_place", id: place._id },
    diff: { status: { from: place.status, to: "removed" }, reason: { from: null, to: reason } },
    ip: by.ip ?? null,
  });
  const refunded = await cancelUpcoming(app, db, { placeId: place._id }, by, `Ruxstar took down ${place.name}: ${reason}`);
  await db.apptSlots.deleteMany({ placeId: place._id, status: "blocked", endAt: { $gt: now } });
  await notifyAppointment(db, app.log, {
    actor: by.actor.id ?? place.vendorId,
    type: "appointment.updated",
    title: `Ruxstar took down ${place.name}`,
    body: `${reason} ${count(refunded, "appointment")} refunded. Contact support if you think this is wrong.`,
    to: [{ userId: place.vendorId, link: boardLink(place.module, place._id) }],
  });
  return refunded;
}

/** The appointment timers: unpaid holds past their time, shares due, refunds to retry. Both modules at once. */
export async function sweepAppointments(app: FastifyInstance, db: Database) {
  const now = new Date();
  let holds = 0;
  for (const booking of await db.apptBookings.find({ status: "awaiting_payment", holdUntil: { $lte: now } }).limit(100).toArray()) {
    const after = await syncApptPayment(app, db, booking).catch(() => booking);
    if (after.status !== "awaiting_payment") holds++;
  }
  const releases = await releaseApptShares(app, db, {}, now);
  let refunds = 0;
  for (const booking of await db.apptBookings.find(refundsToAsk("refunds")).limit(100).toArray()) {
    const after = await askApptRefund(app, db, booking);
    refunds += after.refunds.filter((r) => r.status === "done").length - booking.refunds.filter((r) => r.status === "done").length;
  }
  return { apptHolds: holds, apptReleases: releases, apptRefunds: refunds };
}

/** Reads catch an appointment up themselves, so a missed sweep doesn't leave a hold or a share waiting. */
export async function freshAppts(app: FastifyInstance, db: Database, bookings: ApptBookingDoc[]): Promise<ApptBookingDoc[]> {
  const now = new Date();
  const out: ApptBookingDoc[] = [];
  for (const b of bookings) {
    let current = b;
    if (current.status === "awaiting_payment" && current.holdUntil && current.holdUntil <= now) current = await syncApptPayment(app, db, current).catch(() => current);
    if (current.releaseAt && current.releaseAt <= now) {
      await releaseApptShares(app, db, { _id: current._id }, now);
      current = (await db.apptBookings.findOne({ _id: current._id })) ?? current;
    }
    out.push(current);
  }
  return out;
}
