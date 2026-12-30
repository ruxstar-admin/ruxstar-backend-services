import type { FastifyInstance } from "fastify";
import type { GatewayPayment } from "../../adapters/payments.js";
import { MongoServerError, ObjectId, type ClientSession, type WithId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import type {
  AuditLogDoc,
  Database,
  HallActor,
  HallBookingDoc,
  HallDoc,
  HallHalf,
  HallPaymentDoc,
  HallService,
  HallSession,
  HallSlotDoc,
  HallVenueDoc,
  NotificationDoc,
  TeamPermission,
} from "../../platform/db.js";
import { stamp } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { askRefunds, refundsToAsk } from "../payments/refunds.js";
import { askPayment, assertNotPending, revive } from "../payments/track.js";
import { addDays, DAY_MS, dayOf, MAX_ORDER_TOTAL } from "../coaching/rules.js";
import { checkCode, giveBack, redeem } from "../coupons/coupons.js";
import { creditOrder, invoiceHallBooking } from "../invoices/issue.js";
import { notifyHalls } from "../notifications/notify.js";
import { rupees } from "../pod/orders.js";
import {
  chargesOf,
  DEPOSIT_HOURS,
  depositLedger,
  hallLedger,
  hallsSettings,
  invoicedOf,
  nextHallOrderNo,
  refundPercent,
  refundRuleOf,
  REMIND_DAYS,
  saleOf,
  termsOf,
  type HallsSettings,
} from "./rules.js";
import { bookingWhen, HALVES, priceOn, SESSION_NAMES, sessionOf, timesOf, whenText } from "./sessions.js";

export interface By {
  kind: HallActor;
  actor: AuditLogDoc["actor"];
  ip?: string | null;
}
export const SYSTEM: By = { kind: "system", actor: { id: null, kind: "system" } };

type Link = NotificationDoc["link"];
const invalid = (path: string, message: string) => new AppError("ORDER_INVALID", message, [{ path, message }]);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const bookingLink = (b: Pick<HallBookingDoc, "_id">): Link => ({ screen: "hall_order", id: b._id.toHexString() });
export const deskLink = (venueId: ObjectId): Link => ({ screen: "vendor_halls", id: venueId.toHexString() });
export const venueLink = (venueId: ObjectId): Link => ({ screen: "halls", id: venueId.toHexString() });
export const permissionOf = (what: "bookings" | "block" | "cancel" | "visits") => `halls.${what}` as TeamPermission;
/** The checkout for a balance is open this long. */
export const BALANCE_LINK_MS = 60 * 60_000;

/** The owner, and team members with `permission`: who hears about the venue's bookings or visits. */
export async function venuePeople(db: Database, v: { businessId: ObjectId; vendorId: ObjectId; venueId: ObjectId }, permission: TeamPermission = permissionOf("bookings")) {
  const team = await db.employments.find({ businessId: v.businessId, status: "active", current: true, permissions: permission }, { projection: { userId: 1 } }).toArray();
  return [v.vendorId, ...team.map((t) => t.userId)].map((userId) => ({ userId, link: deskLink(v.venueId) }));
}
const peopleOf = (db: Database, b: Pick<HallBookingDoc, "businessId" | "vendorId" | "venueId">) => venuePeople(db, b);

// Money on a booking.

export const paidPayments = (b: Pick<HallBookingDoc, "payments">) => b.payments.filter((p) => p.paidAt);
export const balancePaid = (b: Pick<HallBookingDoc, "payments">) => b.payments.some((p) => p.kind === "balance" && p.paidAt);
/** What is still to pay on a paid booking: the balance, and the deposit with it, until it's in. */
export const dueOf = (b: Pick<HallBookingDoc, "status" | "balance" | "payments" | "deposit">) =>
  b.status === "confirmed" && b.balance > 0 && !balancePaid(b) ? b.balance + (b.deposit?.state === "due" ? b.deposit.amount : 0) : 0;
/** The balance wasn't paid in time: the venue may cancel it. */
export const overdue = (b: Pick<HallBookingDoc, "status" | "balance" | "payments" | "deposit" | "balanceDueAt" | "endAt">, now = new Date()) =>
  dueOf(b) > 0 && !!b.balanceDueAt && b.balanceDueAt <= now && b.endAt > now;

/**
 * Splits a booking into what is paid now and what later: the platform fee and the venue's share of the rest now, the rest
 * `balanceDueDays` before the event. Everything now when the event is that near, or the venue asks for it all.
 */
export function termsFor(
  input: { items: number; discount: number; platformFee: number; vendorShare: number; startAt: Date },
  terms: { advancePercent: number; balanceDueDays: number },
  now: Date,
) {
  const supply = input.items - input.discount;
  const total = supply + input.platformFee;
  const dueAt = new Date(input.startAt.getTime() - terms.balanceDueDays * DAY_MS);
  const later = terms.advancePercent < 100 && now < dueAt ? supply - Math.round((supply * terms.advancePercent) / 100) : 0;
  if (later <= 0) return { advance: total, balance: 0, balanceDueAt: null, kind: "full" as const, vendorPart: input.vendorShare };
  const advance = total - later;
  return {
    advance,
    balance: later,
    balanceDueAt: dueAt,
    kind: "advance" as const,
    vendorPart: Math.round((input.vendorShare * (advance - input.platformFee)) / supply),
  };
}

// Picking.

export interface HallPick {
  date: string;
  session: HallSession;
  packageId?: string | null | undefined;
  guests?: number | null | undefined;
  addOnIds?: string[] | undefined;
  services?: { id: string; by: "venue" | "outside" }[] | undefined;
}

/** The same service, however it's typed. */
export const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

/** Checks a pick against the venue and hall and prices it. */
export function quote(venue: WithId<HallVenueDoc>, hall: WithId<HallDoc>, settings: HallsSettings, body: HallPick, now: Date) {
  if (venue.status !== "live" || hall.status === "removed" || !hall.venueId.equals(venue._id)) throw new AppError("NOT_FOUND", "This hall isn't taking bookings.");
  if (hall.status !== "live") throw new AppError("CONFLICT", `${hall.name} isn't taking bookings right now.`);
  const offered = sessionOf(hall, body.session);
  if (!offered) throw invalid("body/session", `${hall.name} isn't booked for the ${SESSION_NAMES[body.session].toLowerCase()}. Pick another session.`);
  const { startAt, endAt } = timesOf(offered, body.date);
  if (startAt <= now) throw new AppError("CONFLICT", "This session has started. Pick a later date.");
  if (body.date > addDays(dayOf(now), settings.bookAheadDays)) throw invalid("body/date", `Bookings open ${count(settings.bookAheadDays, "day")} ahead. Pick an earlier date.`);

  const guests = body.guests ?? null;
  if (guests !== null && guests > hall.floating) throw invalid("body/guests", `${hall.name} takes up to ${count(hall.floating, "guest")}. Pick a bigger hall or fewer guests.`);
  let pkg: HallBookingDoc["package"] = null;
  let catering = 0;
  let offeredServices: HallService[] = [];
  if (body.packageId) {
    const found = venue.packages.find((p) => p.id.toHexString() === body.packageId);
    if (!found) throw invalid("body/packageId", "This package isn't offered any more.");
    if (found.status !== "live") throw invalid("body/packageId", `${found.name} isn't taking bookings right now.`);
    offeredServices = found.services ?? [];
    let plates = 0;
    if (found.kind === "catering") {
      if (guests === null) throw invalid("body/guests", "Say how many guests are coming: catering is priced by the plate.");
      plates = Math.max(guests, found.minPlates ?? 0);
      catering = plates * (found.platePrice ?? 0);
    }
    pkg = { id: found.id, kind: found.kind, name: found.name, food: found.food, platePrice: found.platePrice, plates, menu: found.menu };
  }
  const addOns = (body.addOnIds ?? []).map((id, i) => {
    const found = venue.addOns.find((a) => a.id.toHexString() === id);
    if (!found) throw invalid(`body/addOnIds/${i}`, "This add-on isn't offered any more.");
    if (found.status !== "live") throw invalid(`body/addOnIds/${i}`, `${found.name} isn't taking bookings right now.`);
    return { id: found.id, name: found.name, price: found.price };
  });
  const services = (body.services ?? []).map((s, i) => {
    const path = `body/services/${i}`;
    const found = offeredServices.find((x) => x.id.toHexString() === s.id);
    if (!found) throw invalid(path, "This service isn't part of the package any more.");
    if (found.status !== "live") throw invalid(path, `${found.name} isn't offered right now.`);
    if (body.services!.findIndex((x) => x.id === s.id) !== i) throw invalid(path, `Pick ${found.name} once: the venue's own, or yours.`);
    // The venue's own and someone brought in are never both charged, even when the venue sells it as an add-on.
    if (addOns.some((a) => sameName(a.name, found.name))) throw invalid(path, `${found.name} is already one of your add-ons. Keep one of them.`);
    if (s.by === "venue") {
      if (found.price === null) throw invalid(path, `The venue doesn't offer ${found.name} itself.`);
      return { id: found.id, name: found.name, by: s.by, price: found.price, basis: null };
    }
    if (found.outside === "not_allowed") throw invalid(path, `This venue doesn't allow someone from outside for ${found.name}.`);
    return { id: found.id, name: found.name, by: s.by, price: found.outside === "royalty" ? (found.royalty ?? 0) : 0, basis: found.outside === "royalty" ? found.basis : null };
  });
  const servicesTotal = services.reduce((s, x) => s + x.price, 0);
  const hallPrice = priceOn(offered, body.date).price;
  const addOnsTotal = addOns.reduce((s, a) => s + a.price, 0);
  const charges = chargesOf(venue);
  const chargesTotal = charges.reduce((s, c) => s + c.price, 0);
  const items = hallPrice + catering + addOnsTotal + servicesTotal + chargesTotal;
  return { offered, startAt, endAt, guests, pkg, addOns, hall: hallPrice, catering, addOnsTotal, services, servicesTotal, charges, chargesTotal, items };
}

/** Held halves whose checkout is over: their bookings are checked with Cashfree and, unpaid, give them back. */
async function freeLapsedHolds(app: FastifyInstance, db: Database, hallId: ObjectId, day: string, halves: HallHalf[], now: Date) {
  const lapsed = await db.hallSlots.find({ hallId, day, half: { $in: halves }, status: "held", holdUntil: { $lte: now } }, { projection: { bookingId: 1 } }).toArray();
  const ids = [...new Set(lapsed.flatMap((s) => (s.bookingId ? [s.bookingId.toHexString()] : [])))];
  for (const id of ids) {
    const booking = await db.hallBookings.findOne({ _id: new ObjectId(id) });
    if (booking) await syncHallPayment(app, db, booking).catch(() => booking);
    else await db.hallSlots.deleteMany({ bookingId: new ObjectId(id), status: "held" });
  }
}

const slotDocs = (
  hall: Pick<HallDoc, "_id" | "venueId" | "businessId">,
  day: string,
  session: HallSession,
  fields: Pick<HallSlotDoc, "status" | "bookingId" | "holdUntil" | "note" | "by">,
  now: Date,
): HallSlotDoc[] => HALVES[session].map((half) => ({ _id: new ObjectId(), hallId: hall._id, venueId: hall.venueId, businessId: hall.businessId, day, half, session, ...fields, createdAt: now }));

/** One at a time: the driver's bulk writes pass the client's timeoutMS on to themselves, refused inside a transaction. */
async function insertSlots(db: Database, docs: HallSlotDoc[], session: ClientSession) {
  for (const doc of docs) await db.hallSlots.insertOne(doc, { session });
}

/**
 * Books a hall for a date and session: checks the pick, holds the halves of the day it takes for the checkout of the
 * advance and saves the booking. The unique hall, day and half is what stops two bookings overlapping.
 */
export async function placeBooking(
  app: FastifyInstance,
  db: Database,
  input: {
    venue: WithId<HallVenueDoc>;
    hall: WithId<HallDoc>;
    customer: { id: ObjectId; phone: string; name: string | null };
    body: HallPick & { note?: string | null | undefined; coupon?: string | undefined };
  },
): Promise<HallBookingDoc> {
  const { venue, hall, customer, body } = input;
  const settings = await hallsSettings(db);
  const now = new Date();
  if (venue.vendorId.equals(customer.id)) throw invalid("body", "You can't book your own hall. Block the date on your calendar instead.");
  const q = quote(venue, hall, settings, body, now);

  let coupon: HallBookingDoc["price"]["coupon"] = null;
  let discount = 0;
  if (body.coupon) {
    const check = await checkCode(db, body.coupon, { module: "halls", shop: { id: venue.businessId, name: venue.businessName }, customerId: customer.id, items: q.items });
    if (check.problem !== null) throw new AppError("COUPON_INVALID", check.problem, [{ path: "body/coupon", message: check.problem }]);
    coupon = { id: check.coupon._id, code: check.coupon.code, fundedBy: check.coupon.fundedBy };
    discount = check.discount;
  }
  const platformFee = settings.platformFee;
  const vendorFunded = coupon?.fundedBy === "vendor";
  const charged = vendorFunded ? q.items - discount : q.items;
  const total = q.items - discount + platformFee;
  const commission = Math.round((charged * settings.commissionBps) / 10_000);
  const vendorShare = q.items - (vendorFunded ? discount : 0) - commission;
  const terms = termsFor({ items: q.items, discount, platformFee, vendorShare, startAt: q.startAt }, termsOf(venue, settings), now);
  // The deposit goes with the last payment: the balance, or everything at once.
  const deposit = venue.deposit ?? 0;
  const depositNow = terms.balance ? 0 : deposit;
  if (terms.advance + depositNow > MAX_ORDER_TOTAL || terms.balance + deposit > MAX_ORDER_TOTAL) throw invalid("body", "Payments over ₹5,00,000 can't be made online. Pick fewer plates or add-ons.");

  const id = new ObjectId();
  const holdUntil = new Date(now.getTime() + settings.holdMinutes * 60_000);
  const booking: HallBookingDoc = {
    _id: id,
    orderNo: 0,
    venueId: venue._id,
    hallId: hall._id,
    businessId: venue.businessId,
    vendorId: venue.vendorId,
    customerId: customer.id,
    customerName: customer.name ?? "Customer",
    venueName: venue.name,
    hallName: hall.name,
    businessName: venue.businessName,
    day: body.date,
    session: body.session,
    halves: HALVES[body.session],
    startAt: q.startAt,
    endAt: q.endAt,
    guests: q.guests,
    package: q.pkg,
    addOns: q.addOns,
    services: q.services,
    ...(q.charges.length ? { charges: q.charges } : {}),
    ...(deposit ? { deposit: { amount: deposit, state: "due" as const, gatewayOrderId: null, paidAt: null, returnAt: null, claim: null, kept: 0, note: null, settledAt: null } } : {}),
    note: body.note?.trim() || null,
    price: { hall: q.hall, catering: q.catering, addOns: q.addOnsTotal, services: q.servicesTotal, ...(q.chargesTotal ? { charges: q.chargesTotal } : {}), items: q.items, platformFee, total, commissionBps: settings.commissionBps, commission, discount, coupon },
    vendorShare,
    ruxstarShare: total - vendorShare,
    advance: terms.advance,
    balance: terms.balance,
    balanceDueAt: terms.balanceDueAt,
    refundRule: refundRuleOf(venue.refunds, settings),
    status: "awaiting_payment",
    timeline: [{ status: "awaiting_payment", at: now, by: "customer" }],
    payments: [
      { kind: terms.kind, gatewayOrderId: `rxh_${id.toHexString()}`, sessionId: "", amount: terms.advance + depositNow, vendorPart: terms.vendorPart, ...(depositNow ? { deposit: depositNow } : {}), paymentId: null, paidAt: null, createdAt: now },
    ],
    paid: 0,
    vendorPaid: 0,
    holdUntil,
    reminders: [],
    refunds: [],
    cancellation: null,
    reason: null,
    releaseAt: null,
    releasedAt: null,
    ...stamp(now),
  };

  await freeLapsedHolds(app, db, hall._id, body.date, booking.halves, now);
  try {
    await db.transaction(async (session) => {
      await insertSlots(db, slotDocs(hall, body.date, body.session, { status: "held", bookingId: id, holdUntil, note: null, by: null }, now), session);
      booking.orderNo = await nextHallOrderNo(db, session);
      await db.hallBookings.insertOne(booking, { session });
    });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) {
      throw new AppError("CONFLICT", `${hall.name} is taken on ${whenText(body.date, body.session, q.offered.start, q.offered.end)}. Pick another date or session.`);
    }
    throw err;
  }

  try {
    const sessionId = await openCheckout(app, booking, booking.payments[0]!, customer);
    const saved = await db.hallBookings.findOneAndUpdate({ _id: id }, { $set: { "payments.0.sessionId": sessionId } }, { returnDocument: "after" });
    return saved ?? booking;
  } catch (err) {
    await cancelHall(app, db, booking, SYSTEM, { reason: "The payment couldn't be set up.", gatewayKnown: false, quiet: true });
    throw err;
  }
}

async function openCheckout(app: FastifyInstance, b: HallBookingDoc, payment: HallPaymentDoc, customer: { id: ObjectId; phone: string; name: string | null }) {
  const origin = app.config.apiUrl;
  const { sessionId } = await app.payments.createOrder({
    orderId: payment.gatewayOrderId,
    amount: payment.amount,
    customer: { id: customer.id.toHexString(), phone: customer.phone.slice(-10), name: customer.name ?? "Customer" },
    note: `${b.venueName}, ${b.hallName}: ${payment.kind === "balance" ? "balance" : payment.kind === "advance" ? "advance" : "booking"} #${b.orderNo}`.slice(0, 200),
    returnUrl: origin ? `${origin}/pay/hall/${b._id.toHexString()}/done` : null,
    notifyUrl: origin ? `${origin}/webhooks/cashfree` : null,
  });
  return sessionId;
}

const whatText = (b: Pick<HallBookingDoc, "hallName" | "venueName">) => `${b.hallName} at ${b.venueName}`;

async function tellBooked(app: FastifyInstance, db: Database, b: HallBookingDoc) {
  const when = bookingWhen(b);
  const later = b.balance > 0 && b.balanceDueAt ? ` ${rupees(dueOf(b))} more is due online by ${dayOf(b.balanceDueAt)}.` : "";
  await notifyHalls(db, app.log, {
    actor: b.customerId,
    type: "hall.booked",
    title: `Booked: ${b.venueName}`,
    body: `${b.hallName}, ${when}. Booking #${b.orderNo}.${later}`,
    to: [{ userId: b.customerId, link: bookingLink(b) }],
  });
  const guests = b.guests ? `, ${count(b.guests, "guest")}` : "";
  await notifyHalls(db, app.log, {
    actor: b.customerId,
    type: "hall.booked",
    title: `New booking #${b.orderNo}`,
    body: `${b.customerName}: ${b.hallName}, ${when}${guests}. ${rupees(b.paid)} paid${b.balance > 0 ? `, ${rupees(b.balance)} due before the event` : ""}.`,
    to: await peopleOf(db, b),
  });
}

/** The deposit came in with a payment: held until two days after the event. */
const depositHeld = (b: HallBookingDoc, payment: HallPaymentDoc, now: Date) =>
  payment.deposit
    ? {
        "deposit.state": "held" as const,
        "deposit.gatewayOrderId": payment.gatewayOrderId,
        "deposit.paidAt": now,
        "deposit.returnAt": new Date(b.endAt.getTime() + DEPOSIT_HOURS * 60 * 60_000),
      }
    : {};
const depositRefund = (b: HallBookingDoc, amount: number, reason: string, by: HallActor, now: Date): HallBookingDoc["refunds"][number] => ({
  refundId: `rfh_${b._id.toHexString()}_dep`,
  gatewayOrderId: b.deposit!.gatewayOrderId!,
  amount,
  reason,
  by,
  status: "pending",
  at: now,
});

/** The advance went through: the date is the customer's, and the money waits in pending until the event ends. Safe to repeat. */
export async function confirmHall(app: FastifyInstance, db: Database, booking: HallBookingDoc, paymentId: string | null): Promise<HallBookingDoc> {
  const now = new Date();
  const first = booking.payments[0]!;
  const after = await db.transaction(async (session) => {
    const done = await db.hallBookings.findOneAndUpdate(
      { _id: booking._id, status: "awaiting_payment" },
      {
        $set: {
          status: "confirmed",
          "payments.0.paymentId": paymentId,
          "payments.0.paidAt": now,
          paid: saleOf(first),
          vendorPaid: first.vendorPart,
          ...depositHeld(booking, first, now),
          holdUntil: null,
          releaseAt: booking.endAt,
          updatedAt: now,
        },
        $push: { timeline: { status: "confirmed", at: now, by: "system" } },
      },
      { session, returnDocument: "after" },
    );
    if (!done) return null;
    await db.hallSlots.updateMany({ bookingId: booking._id, status: "held" }, { $set: { status: "booked", holdUntil: null } }, { session });
    for (const entry of hallLedger(done, now, { kind: "payment", payment: done.payments[0]! })) await db.ledgerEntries.insertOne(entry, { session });
    if (first.deposit) for (const entry of depositLedger(done, now, first.deposit, "in")) await db.ledgerEntries.insertOne(entry, { session });
    await redeem(db, done, session);
    const issued = await invoiceHallBooking(db, done, done.payments[0]!, session);
    if (issued.length) done.invoices = [...(done.invoices ?? []), ...issued];
    return done;
  });
  if (!after) return (await db.hallBookings.findOne({ _id: booking._id })) ?? booking;
  await tellBooked(app, db, after);
  return after;
}

/**
 * Starts (or reopens) the checkout for a booking's balance: one payment entry per Cashfree order, a new one only once the
 * last has expired or stopped.
 */
export async function payBalance(app: FastifyInstance, db: Database, booking: HallBookingDoc, customer: { id: ObjectId; phone: string; name: string | null }): Promise<HallBookingDoc> {
  booking = await syncHallPayment(app, db, booking);
  if (booking.status !== "confirmed") throw new AppError("ORDER_STATE", "Only a booking with its advance paid has a balance.");
  if (!dueOf(booking)) throw new AppError("ORDER_STATE", "Nothing is left to pay on this booking.");
  if (booking.startAt <= new Date()) throw new AppError("ORDER_STATE", "The event has started. Pay the venue directly.");
  for (const p of booking.payments) assertNotPending(p);
  const at = booking.payments.findIndex((p) => p.kind === "balance" && !p.paidAt);
  if (at >= 0) {
    const status = await app.payments.status(booking.payments[at]!.gatewayOrderId).catch(() => null);
    if (status?.status === "active") {
      const sessionId = await openCheckout(app, booking, booking.payments[at]!, customer);
      const saved = await db.hallBookings.findOneAndUpdate({ _id: booking._id }, { $set: { [`payments.${at}.sessionId`]: sessionId, updatedAt: new Date() } }, { returnDocument: "after" });
      return saved ?? booking;
    }
  }
  const n = booking.payments.filter((p) => p.kind === "balance").length + 1;
  const now = new Date();
  const payment: HallPaymentDoc = {
    kind: "balance",
    gatewayOrderId: `rxh_${booking._id.toHexString()}_b${n}`,
    sessionId: "",
    amount: dueOf(booking),
    vendorPart: booking.vendorShare - booking.payments[0]!.vendorPart,
    ...(booking.deposit?.state === "due" ? { deposit: booking.deposit.amount } : {}),
    paymentId: null,
    paidAt: null,
    createdAt: now,
  };
  payment.sessionId = await openCheckout(app, booking, payment, customer);
  const saved = await db.hallBookings.findOneAndUpdate(
    { _id: booking._id, status: "confirmed", updatedAt: booking.updatedAt },
    { $push: { payments: payment }, $set: { updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!saved) throw new AppError("CONFLICT", "This booking just changed. Try again.");
  return saved;
}

/** The balance went through: it joins the money waiting for the event, with its own invoice. Safe to repeat. */
export async function recordBalance(app: FastifyInstance, db: Database, booking: HallBookingDoc, gatewayOrderId: string, paymentId: string | null): Promise<HallBookingDoc> {
  const now = new Date();
  const after = await db.transaction(async (session) => {
    const current = await db.hallBookings.findOne({ _id: booking._id }, { session });
    const at = current ? current.payments.findIndex((p) => p.gatewayOrderId === gatewayOrderId) : -1;
    if (!current || at < 0 || current.payments[at]!.paidAt || balancePaid(current)) return null;
    const payment = { ...current.payments[at]!, paymentId, paidAt: now };
    const done = await db.hallBookings.findOneAndUpdate(
      { _id: current._id, updatedAt: current.updatedAt },
      {
        $set: { [`payments.${at}.paymentId`]: paymentId, [`payments.${at}.paidAt`]: now, ...depositHeld(current, payment, now), updatedAt: now },
        $inc: { paid: saleOf(payment), vendorPaid: payment.vendorPart },
        $push: { timeline: { status: "balance_paid" as const, at: now, by: "system" as const } },
      },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("CONFLICT");
    for (const entry of hallLedger(done, now, { kind: "payment", payment })) await db.ledgerEntries.insertOne(entry, { session });
    if (payment.deposit) for (const entry of depositLedger(done, now, payment.deposit, "in")) await db.ledgerEntries.insertOne(entry, { session });
    const issued = await invoiceHallBooking(db, done, payment, session);
    if (issued.length) done.invoices = [...(done.invoices ?? []), ...issued];
    return { done, payment };
  });
  if (!after) return (await db.hallBookings.findOne({ _id: booking._id })) ?? booking;
  const b = after.done;
  await notifyHalls(db, app.log, {
    actor: b.customerId,
    type: "hall.updated",
    title: `Paid in full: ${b.venueName}`,
    body: `${rupees(after.payment.amount)} received for ${b.hallName}, ${bookingWhen(b)}. Booking #${b.orderNo}.`,
    to: [{ userId: b.customerId, link: bookingLink(b) }],
  });
  await notifyHalls(db, app.log, {
    actor: b.customerId,
    type: "hall.updated",
    title: `#${b.orderNo} paid in full`,
    body: `${b.customerName} paid the ${rupees(after.payment.amount)} balance for ${b.hallName}, ${bookingWhen(b)}.`,
    to: await peopleOf(db, b),
  });
  return b;
}

/** An advance or balance that went through after its booking was cancelled comes in and goes straight back, all of it. Safe to repeat. */
async function reviveHall(app: FastifyInstance, db: Database, booking: HallBookingDoc, answer: GatewayPayment): Promise<HallBookingDoc | null> {
  const take = async (session: ClientSession, b: HallBookingDoc) => {
    if (b.startAt <= new Date()) return false;
    if (!(await db.halls.findOne({ _id: b.hallId, status: "live" }, { session })) || !(await db.hallVenues.findOne({ _id: b.venueId, status: "live" }, { session }))) return false;
    const hall = { _id: b.hallId, venueId: b.venueId, businessId: b.businessId };
    await insertSlots(db, slotDocs(hall, b.day, b.session, { status: "held", bookingId: b._id, holdUntil: b.holdUntil, note: null, by: null }, new Date()), session);
    return true;
  };
  const back = await revive(db, db.hallBookings, booking, answer, take, { path: "payments.0" });
  return back && confirmHall(app, db, back, answer.paymentId);
}

async function refundLatePayment(app: FastifyInstance, db: Database, booking: HallBookingDoc, gatewayOrderId: string, { paymentId, method }: GatewayPayment): Promise<HallBookingDoc> {
  const now = new Date();
  const id = booking._id.toHexString();
  const after = await db.transaction(async (session) => {
    const current = await db.hallBookings.findOne({ _id: booking._id }, { session });
    const at = current ? current.payments.findIndex((p) => p.gatewayOrderId === gatewayOrderId) : -1;
    if (!current || current.status !== "cancelled" || at < 0 || current.payments[at]!.paidAt) return null;
    const payment = { ...current.payments[at]!, paymentId, paidAt: now };
    const refund = {
      refundId: `rfh_${id}_late${at}`,
      gatewayOrderId,
      amount: payment.amount,
      reason: "Paid after the booking was cancelled.",
      by: "system" as const,
      status: "pending" as const,
      at: now,
    };
    const done = await db.hallBookings.findOneAndUpdate(
      { _id: current._id, updatedAt: current.updatedAt },
      { $set: { [`payments.${at}.paymentId`]: paymentId, [`payments.${at}.paidAt`]: now, [`payments.${at}.method`]: method, [`payments.${at}.pendingAt`]: null, updatedAt: now }, $push: { refunds: refund } },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("CONFLICT");
    const back = { kind: "refund" as const, refund: saleOf(payment), vendorBack: payment.vendorPart, txnId: `refund:${id}:late${at}` };
    const deposit = payment.deposit ? [...depositLedger(done, now, payment.deposit, "in", `:late${at}`), ...depositLedger(done, now, payment.deposit, { kept: 0 }, `:late${at}`)] : [];
    for (const entry of [...hallLedger(done, now, { kind: "payment", payment }), ...hallLedger(done, now, back), ...deposit]) await db.ledgerEntries.insertOne(entry, { session });
    return { done, amount: payment.amount };
  });
  if (!after) return (await db.hallBookings.findOne({ _id: booking._id })) ?? booking;
  await notifyHalls(db, app.log, {
    actor: booking.customerId,
    type: "hall.updated",
    title: `#${booking.orderNo}: payment refunded`,
    body: `${rupees(after.amount)} came in for ${booking.hallName} after the booking was cancelled, so all of it is being refunded.`,
    to: [{ userId: booking.customerId, link: bookingLink(booking) }],
  });
  return askHallRefund(app, db, after.done);
}

/** Whether a paid booking can be cancelled now: for the customer, before it starts; for the venue, before it ends. */
export function cancellable(b: Pick<HallBookingDoc, "status" | "startAt" | "endAt" | "releasedAt">, kind: HallActor, now = new Date()): boolean {
  return b.status === "confirmed" && !b.releasedAt && (kind === "customer" ? b.startAt > now : b.endAt > now);
}

/** Stops balance checkouts still open, so nothing is paid on a booking being cancelled; one paid meanwhile is recorded first. */
async function closeBalance(app: FastifyInstance, db: Database, booking: HallBookingDoc): Promise<HallBookingDoc> {
  for (const p of booking.payments.filter((x) => x.kind === "balance" && !x.paidAt)) {
    try {
      await app.payments.terminate(p.gatewayOrderId);
    } catch {
      const answer = await app.payments.status(p.gatewayOrderId).catch(() => null);
      if (answer?.status === "paid") booking = await recordBalance(app, db, booking, p.gatewayOrderId, answer.paymentId);
      else if (answer?.status !== "expired" && answer?.status !== "terminated") throw new AppError("PAYMENTS_UNAVAILABLE");
    }
  }
  return booking;
}

/**
 * Cancels a booking. Unpaid: its payment is stopped at Cashfree and the date goes back; if it was paid meanwhile, it is
 * confirmed instead. Paid: what was paid is refunded by the booking's tiers when the customer cancels, or doesn't pay the
 * balance and the venue cancels; in full when the venue or Ruxstar cancels.
 */
export async function cancelHall(
  app: FastifyInstance,
  db: Database,
  booking: HallBookingDoc,
  by: By,
  opts: { reason: string; gatewayKnown?: boolean; quiet?: boolean; unpaidBalance?: boolean },
): Promise<HallBookingDoc> {
  if (booking.status === "cancelled") throw new AppError("ORDER_STATE", "This booking is cancelled already.");
  if (booking.status === "awaiting_payment" && opts.gatewayKnown !== false) {
    try {
      await app.payments.terminate(booking.payments[0]!.gatewayOrderId);
    } catch {
      const now = await syncHallPayment(app, db, booking, { noExpiry: true });
      if (now.status !== "confirmed") throw new AppError("PAYMENTS_UNAVAILABLE");
      if (by.kind === "customer" || by.kind === "system") return now;
      booking = now;
    }
  }
  if (booking.status === "awaiting_payment") return dropUnpaid(app, db, booking, by, opts);
  return cancelPaid(app, db, await closeBalance(app, db, booking), by, opts);
}

async function dropUnpaid(app: FastifyInstance, db: Database, booking: HallBookingDoc, by: By, opts: { reason: string; quiet?: boolean }) {
  const now = new Date();
  const after = await db.transaction(async (session) => {
    const done = await db.hallBookings.findOneAndUpdate(
      { _id: booking._id, status: "awaiting_payment" },
      { $set: { status: "cancelled", reason: opts.reason, holdUntil: null, updatedAt: now }, $push: { timeline: { status: "cancelled", at: now, by: by.kind } } },
      { session, returnDocument: "after" },
    );
    if (!done) return null;
    await db.hallSlots.deleteMany({ bookingId: booking._id }, { session });
    return done;
  });
  if (!after) {
    const current = await db.hallBookings.findOne({ _id: booking._id });
    if (current?.status === "cancelled" || current?.status === "confirmed") return current;
    throw new AppError("ORDER_STATE");
  }
  if (!opts.quiet && by.kind === "system") {
    await notifyHalls(db, app.log, {
      actor: booking.customerId,
      type: "hall.updated",
      title: "Booking not completed",
      body: `The payment for ${whatText(booking)} didn't finish in time, so the date went back. Book again any time.`,
      to: [{ userId: booking.customerId, link: venueLink(booking.venueId) }],
    });
  }
  return after;
}

/**
 * A refund out of each payment in turn, the latest first: Cashfree refunds against the order that took the money, and an
 * older payment is the one nearer the end of its refund window.
 */
function refundEntries(b: HallBookingDoc, refund: number, reason: string, by: HallActor, now: Date): HallBookingDoc["refunds"] {
  let left = refund;
  const out: HallBookingDoc["refunds"] = [];
  for (const p of [...paidPayments(b)].reverse()) {
    const amount = Math.min(left, saleOf(p));
    if (amount <= 0) break;
    left -= amount;
    const refundId = `rfh_${b._id.toHexString()}${out.length ? `_${out.length + 1}` : ""}`;
    out.push({ refundId, gatewayOrderId: p.gatewayOrderId, amount, reason, by, status: "pending", at: now });
  }
  return out;
}

async function cancelPaid(app: FastifyInstance, db: Database, booking: HallBookingDoc, by: By, opts: { reason: string; quiet?: boolean; unpaidBalance?: boolean }): Promise<HallBookingDoc> {
  const now = new Date();
  const unpaidBalance = Boolean(opts.unpaidBalance);
  const result = await db.transaction(async (session) => {
    const current = await db.hallBookings.findOne({ _id: booking._id }, { session });
    if (!current || current.status !== "confirmed") throw new AppError("ORDER_STATE", "This booking can't be cancelled now.");
    if (!cancellable(current, by.kind, now)) {
      throw new AppError("ORDER_STATE", by.kind === "customer" ? "This event has started, so it can't be cancelled." : "This event is over, so it can't be cancelled.");
    }
    if (unpaidBalance && !overdue(current, now)) throw new AppError("ORDER_STATE", balancePaid(current) ? "The balance is paid." : "The balance isn't overdue yet.");
    const percent = by.kind === "customer" || unpaidBalance ? refundPercent(current.refundRule, current.startAt, now) : 100;
    const refund = Math.round((current.paid * percent) / 100);
    const vendorBack = Math.round((current.vendorPaid * percent) / 100);
    const supply = Math.round((invoicedOf(current) * percent) / 100);
    const fee = Math.round((current.price.platformFee * percent) / 100);
    // The deposit was never the venue's: all of it goes back, whoever cancels and whenever.
    const deposit = current.deposit?.state === "held" ? current.deposit.amount : 0;
    const entries = refundEntries(current, refund, opts.reason, by.kind, now);
    if (deposit) entries.push(depositRefund(current, deposit, "Your deposit, in full.", by.kind, now));
    const done = await db.hallBookings.findOneAndUpdate(
      { _id: current._id, updatedAt: current.updatedAt },
      {
        $set: {
          status: "cancelled",
          cancellation: { by: by.kind, actorId: by.actor.id, reason: opts.reason, percent, refund, vendorBack, unpaidBalance, at: now },
          reason: opts.reason,
          releaseAt: percent === 100 ? null : current.endAt,
          releasedAt: percent === 100 ? now : null,
          ...(deposit ? { "deposit.state": "returned" as const, "deposit.returnAt": null, "deposit.settledAt": now } : {}),
          updatedAt: now,
        },
        $push: { timeline: { status: "cancelled" as const, at: now, by: by.kind }, ...(entries.length ? { refunds: { $each: entries } } : {}) },
      },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("CONFLICT", "This booking just changed. Try again.");
    await db.hallSlots.deleteMany({ bookingId: current._id }, { session });
    if (refund > 0) {
      for (const line of hallLedger(done, now, { kind: "refund", refund, vendorBack })) await db.ledgerEntries.insertOne(line, { session });
      const credited = await creditOrder(db, "hall_booking", done._id, { id: entries[0]!.refundId, reason: opts.reason, amount: supply, fee }, session);
      if (credited.length) done.invoices = [...(done.invoices ?? []), ...credited];
    }
    if (deposit) for (const line of depositLedger(done, now, deposit, { kept: 0 })) await db.ledgerEntries.insertOne(line, { session });
    if (percent === 100) await giveBack(db, done, session);
    if (by.kind !== "system") {
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module: "halls", businessId: current.businessId },
          action: unpaidBalance ? "hall_booking.cancel_unpaid" : "hall_booking.cancel",
          target: { type: "hall_booking", id: current._id },
          diff: { refund: { from: 0, to: refund }, reason: { from: null, to: opts.reason } },
          ip: by.ip ?? null,
        },
        session,
      );
    }
    return { done, refund, deposit };
  });
  const after = result.refund + result.deposit > 0 ? await askHallRefund(app, db, result.done) : result.done;

  if (!opts.quiet) {
    const when = bookingWhen(booking);
    const back =
      (result.refund > 0 ? ` Your ${rupees(result.refund)} is being refunded.` : " Nothing is refunded under the venue's refund rule.") +
      (result.deposit ? ` Your ${rupees(result.deposit)} deposit comes back in full.` : "");
    if (by.kind === "customer") {
      await notifyHalls(db, app.log, {
        actor: booking.customerId,
        type: "hall.updated",
        title: `#${booking.orderNo} cancelled`,
        body: `${booking.customerName} cancelled ${booking.hallName}, ${when}. The date is free again.`,
        to: await peopleOf(db, booking),
      });
    } else {
      await notifyHalls(db, app.log, {
        actor: by.actor.id ?? booking.vendorId,
        type: "hall.updated",
        title: `${booking.venueName}: booking cancelled`,
        body: unpaidBalance ? `${when}. The balance wasn't paid by its due date. ${opts.reason}${back}` : `${when}. ${opts.reason}${back}`,
        to: [{ userId: booking.customerId, link: bookingLink(booking) }],
      });
    }
  }
  return after;
}

/** Asks Cashfree for each refund still on its way, or how it's going. Safe to repeat. */
export const askHallRefund = (app: FastifyInstance, db: Database, booking: HallBookingDoc): Promise<HallBookingDoc> =>
  askRefunds(app, db.hallBookings, booking, `Ruxstar halls #${booking.orderNo}`);

/**
 * Asks Cashfree about a booking's open payments: while the advance waits, whether it was paid (once the hold is up, an
 * unpaid one gives its date back); once confirmed, whether a balance checkout was paid.
 */
export async function syncHallPayment(app: FastifyInstance, db: Database, booking: HallBookingDoc, { noExpiry = false }: { noExpiry?: boolean } = {}): Promise<HallBookingDoc> {
  if (booking.status === "confirmed") {
    for (const [at, p] of booking.payments.entries()) {
      if (p.kind !== "balance" || p.paidAt) continue;
      const now = await askPayment(app, db.hallBookings, booking, p, `payments.${at}`).catch(() => null);
      if (now) booking = now.doc;
      if (now?.answer.status === "paid") return recordBalance(app, db, booking, p.gatewayOrderId, now.answer.paymentId);
    }
    return askHallRefund(app, db, booking);
  }
  if (booking.status === "cancelled") {
    for (const p of booking.payments.filter((x) => !x.paidAt)) {
      const answer = await app.payments.status(p.gatewayOrderId).catch(() => null);
      if (answer?.status !== "paid") continue;
      // The advance of a booking that only ran out of time keeps the date if it is still free.
      const back = p.gatewayOrderId === booking.payments[0]!.gatewayOrderId ? await reviveHall(app, db, booking, answer) : null;
      if (back) return back;
      booking = await refundLatePayment(app, db, booking, p.gatewayOrderId, answer);
    }
  }
  if (booking.status !== "awaiting_payment") return askHallRefund(app, db, booking);
  let answer: GatewayPayment;
  try {
    ({ answer, doc: booking } = await askPayment(app, db.hallBookings, booking, booking.payments[0]!, "payments.0"));
  } catch {
    return booking;
  }
  if (answer.status === "paid") return confirmHall(app, db, booking, answer.paymentId);
  if (noExpiry) return booking;
  if (answer.status === "expired" || answer.status === "terminated") {
    return cancelHall(app, db, booking, SYSTEM, { reason: "The payment didn't go through.", gatewayKnown: false });
  }
  if (booking.holdUntil && booking.holdUntil.getTime() <= Date.now()) {
    return cancelHall(app, db, booking, SYSTEM, { reason: "The payment didn't finish in time." });
  }
  return booking;
}

/** Once an event ends, what the venue keeps of it moves to its available balance, and Ruxstar's share to Ruxstar's. */
export async function releaseHallShares(app: FastifyInstance, db: Database, filter: { vendorId?: ObjectId; _id?: ObjectId }, now = new Date()): Promise<number> {
  const due = await db.hallBookings.find({ ...filter, releaseAt: { $lte: now } }).limit(100).toArray();
  let released = 0;
  for (const booking of due) {
    released += await db
      .transaction(async (session) => {
        const current = await db.hallBookings.findOne({ _id: booking._id }, { session });
        if (!current || current.releasedAt || !current.releaseAt || current.releaseAt > now) return 0;
        for (const entry of hallLedger(current, now, { kind: "release" })) await db.ledgerEntries.insertOne(entry, { session });
        const res = await db.hallBookings.updateOne(
          { _id: current._id, updatedAt: current.updatedAt },
          { $set: { releasedAt: now, releaseAt: null, updatedAt: now } },
          { session },
        );
        if (!res.modifiedCount) throw new AppError("CONFLICT");
        return 1;
      })
      .catch((err: unknown) => {
        app.log.warn({ err: (err as Error).message, booking: booking._id.toHexString() }, "Hall share not released; the next sweep retries it");
        return 0;
      });
  }
  return released;
}

// The deposit.

/**
 * Settles a deposit once: `kept` of it goes to the venue, the rest back to the customer. Only from the state it was read in, so a sweep
 * and a decision, or two decisions, can't both move the money.
 */
async function settleDeposit(app: FastifyInstance, db: Database, booking: HallBookingDoc, kept: number, by: By, note: string | null): Promise<HallBookingDoc> {
  const now = new Date();
  const from = by.kind === "staff" ? ("claimed" as const) : ("held" as const);
  const after = await db.transaction(async (session) => {
    const current = await db.hallBookings.findOne({ _id: booking._id }, { session });
    if (!current?.deposit || current.deposit.state !== from || current.status !== "confirmed") throw new AppError("ORDER_STATE", "This deposit is settled already.");
    if (from === "held" && (!current.deposit.returnAt || current.deposit.returnAt > now)) throw new AppError("ORDER_STATE", "This deposit isn't due back yet.");
    const { amount } = current.deposit;
    const back = amount - kept;
    const done = await db.hallBookings.findOneAndUpdate(
      { _id: current._id, updatedAt: current.updatedAt, "deposit.state": from },
      {
        $set: { "deposit.state": "returned", "deposit.returnAt": null, "deposit.kept": kept, "deposit.note": note, "deposit.settledAt": now, updatedAt: now },
        ...(back ? { $push: { refunds: depositRefund(current, back, kept ? "Your deposit, less the damage Ruxstar agreed." : "Your deposit, in full.", by.kind, now) } } : {}),
      },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("CONFLICT", "This booking just changed. Try again.");
    for (const line of depositLedger(done, now, amount, { kept })) await db.ledgerEntries.insertOne(line, { session });
    if (by.kind === "staff") {
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module: "halls", businessId: current.businessId },
          action: "hall_booking.deposit_decide",
          target: { type: "hall_booking", id: current._id },
          diff: { kept: { from: 0, to: kept }, note: { from: null, to: note } },
          ip: by.ip ?? null,
        },
        session,
      );
    }
    return done;
  });
  const back = after.deposit!.amount - kept;
  await notifyHalls(db, app.log, {
    actor: by.actor.id ?? after.vendorId,
    type: "hall.updated",
    title: `#${after.orderNo}: ${kept ? "deposit settled" : "deposit on its way back"}`,
    body: kept
      ? `Ruxstar checked the damage at ${after.venueName}. The venue keeps ${rupees(kept)}${back ? ` and ${rupees(back)} is being refunded` : ""}.${note ? ` ${note}` : ""}`
      : `Your ${rupees(back)} deposit for ${after.hallName} is being refunded.${note ? ` ${note}` : ""}`,
    to: [{ userId: after.customerId, link: bookingLink(after) }],
  });
  if (by.kind === "staff") {
    await notifyHalls(db, app.log, {
      actor: by.actor.id ?? after.customerId,
      type: "hall.updated",
      title: `#${after.orderNo}: deposit decided`,
      body: `${kept ? `You keep ${rupees(kept)} for the damage. It's in your available balance.` : "The deposit goes back to the customer in full."}${note ? ` ${note}` : ""}`,
      to: await peopleOf(db, after),
    });
  }
  return back ? askHallRefund(app, db, after) : after;
}

/** Deposits whose two days are up with no damage reported go back in full. */
export async function returnDeposits(app: FastifyInstance, db: Database, filter: { _id?: ObjectId } = {}, now = new Date()): Promise<number> {
  let returned = 0;
  for (const booking of await db.hallBookings.find({ ...filter, status: "confirmed", "deposit.returnAt": { $lte: now } }).limit(100).toArray()) {
    try {
      await settleDeposit(app, db, booking, 0, SYSTEM, null);
      returned++;
    } catch (err) {
      app.log.warn({ err: (err as Error).message, booking: booking._id.toHexString() }, "Deposit not returned; the next sweep retries it");
    }
  }
  return returned;
}

/** Whether the venue can still report damage: from the end of the event until the deposit goes back. */
export const claimable = (b: Pick<HallBookingDoc, "status" | "endAt" | "deposit">, now = new Date()) =>
  b.status === "confirmed" && b.deposit?.state === "held" && b.endAt <= now && !!b.deposit.returnAt && b.deposit.returnAt > now;

/** The venue reports damage: the deposit waits for Ruxstar's decision. */
export async function claimDeposit(app: FastifyInstance, db: Database, booking: HallBookingDoc, input: { amount: number; reason: string }, by: By): Promise<HallBookingDoc> {
  const now = new Date();
  if (!booking.deposit) throw new AppError("ORDER_STATE", "This booking has no deposit.");
  if (!claimable(booking, now)) {
    throw new AppError("ORDER_STATE", booking.endAt > now ? "Report damage once the event is over." : `Damage can be reported for ${DEPOSIT_HOURS} hours after the event, once.`);
  }
  checkKept(input.amount, booking.deposit.amount, "body/amount");
  const claim = { amount: input.amount, reason: input.reason, actorId: by.actor.id, at: now };
  const done = await db.hallBookings.findOneAndUpdate(
    { _id: booking._id, status: "confirmed", "deposit.state": "held", "deposit.returnAt": { $gt: now } },
    { $set: { "deposit.state": "claimed", "deposit.returnAt": null, "deposit.claim": claim, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!done) throw new AppError("CONFLICT", "This booking just changed. Try again.");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "halls", businessId: done.businessId },
    action: "hall_booking.deposit_claim",
    target: { type: "hall_booking", id: done._id },
    diff: { amount: { from: null, to: claim.amount }, reason: { from: null, to: claim.reason } },
    ip: by.ip ?? null,
  });
  await notifyHalls(db, app.log, {
    actor: by.actor.id ?? done.vendorId,
    type: "hall.updated",
    title: `#${done.orderNo}: the venue reported damage`,
    body: `${done.venueName} asks to keep ${rupees(claim.amount)} of your ${rupees(done.deposit!.amount)} deposit: ${claim.reason} Ruxstar will check and decide. Contact support to give your side.`,
    to: [{ userId: done.customerId, link: bookingLink(done) }],
  });
  return done;
}

/** Ruxstar's decision on reported damage: the venue keeps up to what it asked for, the rest goes back. */
export async function decideDeposit(app: FastifyInstance, db: Database, booking: HallBookingDoc, input: { keep: number; note: string }, by: By & { kind: "staff" }): Promise<HallBookingDoc> {
  if (booking.deposit?.state !== "claimed") throw new AppError("ORDER_STATE", "This deposit isn't waiting for a decision.");
  if (input.keep > booking.deposit.claim!.amount) throw invalid("body/keep", `The venue asked for ${rupees(booking.deposit.claim!.amount)}. It can't keep more.`);
  if (input.keep) checkKept(input.keep, booking.deposit.amount, "body/keep");
  return settleDeposit(app, db, booking, input.keep, by, input.note);
}

function checkKept(kept: number, deposit: number, path: string) {
  if (kept > deposit) throw invalid(path, `The deposit is ${rupees(deposit)}. Ask for that or less.`);
  if (deposit - kept > 0 && deposit - kept < 100) throw invalid(path, "Leave at least ₹1 to refund, or keep the whole deposit.");
}

/** Reminds customers of a balance 3 days before it's due and on the day, each once. */
export async function remindBalances(app: FastifyInstance, db: Database, now = new Date()): Promise<number> {
  const soon = new Date(now.getTime() + REMIND_DAYS * DAY_MS);
  const due = await db.hallBookings.find({ status: "confirmed", balanceDueAt: { $lte: soon }, startAt: { $gt: now } }).limit(200).toArray();
  let sent = 0;
  for (const b of due) {
    if (!dueOf(b) || !b.balanceDueAt) continue;
    const kind = dayOf(now) >= dayOf(b.balanceDueAt) ? ("due" as const) : ("due_soon" as const);
    if (b.reminders.some((r) => r.kind === kind)) continue;
    const res = await db.hallBookings.updateOne({ _id: b._id, "reminders.kind": { $ne: kind } }, { $push: { reminders: { kind, at: now } } });
    if (!res.modifiedCount) continue;
    sent++;
    const late = b.balanceDueAt <= now;
    await notifyHalls(db, app.log, {
      actor: b.vendorId,
      type: "hall.updated",
      title: kind === "due" ? `Balance due: ${b.venueName}` : `Balance due soon: ${b.venueName}`,
      body: `Pay the ${rupees(dueOf(b))} balance${b.deposit?.state === "due" ? " and deposit" : ""} for ${b.hallName}, ${bookingWhen(b)} ${late ? "now" : `by ${dayOf(b.balanceDueAt)}`}. Unpaid, the venue may cancel the booking.`,
      to: [{ userId: b.customerId, link: bookingLink(b) }],
    });
  }
  return sent;
}

// Blocks.

/** The day and session to block, checked: the hall offers it, and it hasn't ended. */
function blockable(hall: WithId<HallDoc>, day: string, session: HallSession, now: Date) {
  const offered = sessionOf(hall, session);
  if (!offered) throw invalid("body/session", `${hall.name} isn't booked for the ${SESSION_NAMES[session].toLowerCase()}.`);
  if (timesOf(offered, day).endAt <= now) throw invalid("body/date", "This session is over.");
  return offered;
}

/** Blocks a hall's free date and session so nobody can book it, with a note. Both halves of a full day or neither. */
export async function blockSession(
  app: FastifyInstance,
  db: Database,
  hall: WithId<HallDoc>,
  input: { date: string; session: HallSession; note: string | null },
  by: By,
): Promise<number> {
  const now = new Date();
  const offered = blockable(hall, input.date, input.session, now);
  const halves = HALVES[input.session];
  await freeLapsedHolds(app, db, hall._id, input.date, halves, now);
  try {
    await db.transaction(async (session) => {
      await insertSlots(db, slotDocs(hall, input.date, input.session, { status: "blocked", bookingId: null, holdUntil: null, note: input.note, by: by.actor.id }, now), session);
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module: "halls", businessId: hall.businessId },
          action: "hall_date.block",
          target: { type: "hall", id: hall._id },
          diff: { day: { from: null, to: input.date }, session: { from: null, to: input.session }, ...(input.note ? { note: { from: null, to: input.note } } : {}) },
          ip: by.ip ?? null,
        },
        session,
      );
    });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) {
      const taken = await db.hallSlots.findOne({ hallId: hall._id, day: input.date, half: { $in: halves } });
      const when = whenText(input.date, input.session, offered.start, offered.end);
      throw new AppError("CONFLICT", taken?.status === "blocked" ? `${when} is blocked already.` : `${when} is booked. Leave it out.`);
    }
    throw err;
  }
  return halves.length;
}

/** Unblocks a date and session: the halves it takes that are blocked. */
export async function unblockSession(db: Database, hall: WithId<HallDoc>, input: { date: string; session: HallSession }, by: By): Promise<number> {
  const res = await db.hallSlots.deleteMany({ hallId: hall._id, day: input.date, half: { $in: HALVES[input.session] }, status: "blocked" });
  if (res.deletedCount) {
    await writeAudit(db, {
      actor: by.actor,
      scope: { module: "halls", businessId: hall.businessId },
      action: "hall_date.unblock",
      target: { type: "hall", id: hall._id },
      diff: { day: { from: null, to: input.date }, session: { from: null, to: input.session } },
      ip: by.ip ?? null,
    });
  }
  return res.deletedCount;
}

// Venues.

/** A venue's listing fields follow its live halls: the largest floating capacity and the lowest session price. */
export async function refreshVenue(db: Database, venueId: ObjectId): Promise<void> {
  const halls = await db.halls.find({ venueId, status: "live" }, { projection: { floating: 1, sessions: 1 } }).toArray();
  const prices = halls.flatMap((h) => h.sessions.flatMap((s) => [s.price, ...(s.weekendPrice !== null ? [s.weekendPrice] : [])]));
  await db.hallVenues.updateOne(
    { _id: venueId },
    { $set: { capacity: halls.length ? Math.max(...halls.map((h) => h.floating)) : 0, priceFrom: prices.length ? Math.min(...prices) : null } },
  );
}

/** Every booking still to come at a venue or in a hall: unpaid ones are dropped, paid ones refunded in full. */
export async function cancelUpcoming(app: FastifyInstance, db: Database, filter: { venueId?: ObjectId; hallId?: ObjectId }, by: By, reason: string): Promise<number> {
  const now = new Date();
  let refunded = 0;
  for (const booking of await db.hallBookings.find({ ...filter, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: now } }).toArray()) {
    if (booking.status === "confirmed" && !cancellable(booking, by.kind, now)) continue;
    try {
      const done = await cancelHall(app, db, booking, by, { reason });
      if (booking.status === "confirmed" && done.refunds.length > booking.refunds.length) refunded++;
    } catch (err) {
      app.log.error({ err: (err as Error).message, booking: booking._id.toHexString() }, "Hall booking not cancelled with its venue");
    }
  }
  return refunded;
}

/** Ruxstar takes a venue down: it leaves the listings, and every booking still to come is cancelled and refunded in full. */
export async function takeDownVenue(app: FastifyInstance, db: Database, venue: WithId<HallVenueDoc>, by: By & { kind: "staff" }, reason: string) {
  if (venue.status === "removed") throw new AppError("CONFLICT", "This venue is taken down already.");
  const now = new Date();
  const res = await db.hallVenues.updateOne({ _id: venue._id, status: venue.status }, { $set: { status: "removed", removal: { actorId: by.actor.id!, reason, at: now }, updatedAt: now } });
  if (!res.modifiedCount) throw new AppError("CONFLICT");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "halls", businessId: venue.businessId },
    action: "hall_venue.take_down",
    target: { type: "hall_venue", id: venue._id },
    diff: { status: { from: venue.status, to: "removed" }, reason: { from: null, to: reason } },
    ip: by.ip ?? null,
  });
  const refunded = await cancelUpcoming(app, db, { venueId: venue._id }, by, `Ruxstar took down ${venue.name}: ${reason}`);
  await db.hallSlots.deleteMany({ venueId: venue._id, status: "blocked", day: { $gte: dayOf(now) } });
  await db.hallVisits.updateMany({ venueId: venue._id, status: { $in: ["requested", "accepted"] } }, { $set: { status: "cancelled", note: "The venue was taken down.", updatedAt: now }, $unset: { open: "" } });
  await notifyHalls(db, app.log, {
    actor: by.actor.id ?? venue.vendorId,
    type: "hall.updated",
    title: `Ruxstar took down ${venue.name}`,
    body: `${reason} ${count(refunded, "booking")} refunded. Contact support if you think this is wrong.`,
    to: [{ userId: venue.vendorId, link: deskLink(venue._id) }],
  });
  return refunded;
}

/** The halls timers: unpaid holds past their time, balance reminders, shares due, refunds to retry. */
export async function sweepHalls(app: FastifyInstance, db: Database) {
  const now = new Date();
  let holds = 0;
  for (const booking of await db.hallBookings.find({ status: "awaiting_payment", holdUntil: { $lte: now } }).limit(100).toArray()) {
    const after = await syncHallPayment(app, db, booking).catch(() => booking);
    if (after.status !== "awaiting_payment") holds++;
  }
  const reminders = await remindBalances(app, db, now);
  const releases = await releaseHallShares(app, db, {}, now);
  const deposits = await returnDeposits(app, db, {}, now);
  let refunds = 0;
  for (const booking of await db.hallBookings.find(refundsToAsk("refunds")).limit(100).toArray()) {
    const after = await askHallRefund(app, db, booking);
    refunds += after.refunds.filter((r) => r.status === "done").length - booking.refunds.filter((r) => r.status === "done").length;
  }
  return { hallHolds: holds, hallReminders: reminders, hallReleases: releases, hallDeposits: deposits, hallRefunds: refunds };
}

/** Reads catch a booking up themselves, so a missed sweep doesn't leave a hold or a share waiting. */
export async function freshHalls(app: FastifyInstance, db: Database, bookings: HallBookingDoc[]): Promise<HallBookingDoc[]> {
  const now = new Date();
  const out: HallBookingDoc[] = [];
  for (const b of bookings) {
    let current = b;
    if (current.status === "awaiting_payment" && current.holdUntil && current.holdUntil <= now) current = await syncHallPayment(app, db, current).catch(() => current);
    if (current.releaseAt && current.releaseAt <= now) {
      await releaseHallShares(app, db, { _id: current._id }, now);
      current = (await db.hallBookings.findOne({ _id: current._id })) ?? current;
    }
    if (current.status === "confirmed" && current.deposit?.returnAt && current.deposit.returnAt <= now) {
      await returnDeposits(app, db, { _id: current._id }, now);
      current = (await db.hallBookings.findOne({ _id: current._id })) ?? current;
    }
    out.push(current);
  }
  return out;
}
