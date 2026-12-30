import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { GatewayPayment } from "../../adapters/payments.js";
import { MongoServerError, ObjectId, type ClientSession, type WithId } from "mongodb";
import { writeAudit } from "../../platform/audit.js";
import type { AuditLogDoc, Database, GymActor, GymCheckinDoc, GymDoc, GymMembershipDoc, GymTrainerPick, NotificationDoc, UserDoc } from "../../platform/db.js";
import { stamp } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { askRefunds, refundsToAsk } from "../payments/refunds.js";
import { askPayment, catchLatePayment, LATE_REASON, revive } from "../payments/track.js";
import { addDays, dayOf, MAX_ORDER_TOTAL } from "../coaching/rules.js";
import { checkCode, giveBack, redeem } from "../coupons/coupons.js";
import { creditOrder, invoiceGymMembership } from "../invoices/issue.js";
import { notifyGym } from "../notifications/notify.js";
import { rupees } from "../pod/orders.js";
import {
  dateText,
  daysBetween,
  endDateOf,
  endOfDay,
  gymLedger,
  gymSettings,
  nextGymOrderNo,
  nextReminderAt,
  openFreeze,
  PLAN_LABELS,
  planOf,
  reminderSchedule,
  startOfDay,
  trainingText,
  type GymSettings,
} from "./rules.js";
import type { TrainerPick } from "./contracts.js";

export interface By {
  kind: GymActor;
  actor: AuditLogDoc["actor"];
  ip?: string | null;
}
export const SYSTEM: By = { kind: "system", actor: { id: null, kind: "system" } };

type Link = NotificationDoc["link"];
const invalid = (path: string, message: string) => new AppError("ORDER_INVALID", message, [{ path, message }]);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const membershipLink = (m: Pick<GymMembershipDoc, "_id">): Link => ({ screen: "gym_order", id: m._id.toHexString() });
export const deskLink = (gymId: ObjectId): Link => ({ screen: "vendor_gym", id: gymId.toHexString() });
export const gymLink = (gymId: ObjectId): Link => ({ screen: "gym", id: gymId.toHexString() });
export const trialKeyOf = (gymId: ObjectId, customerId: ObjectId) => `${gymId.toHexString()}:${customerId.toHexString()}`;

const CLOCK = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" });
const clockText = (at: Date) => CLOCK.format(at).toLowerCase();

/** The owner, and team members who see members: who hears about the gym's memberships. */
async function gymPeople(db: Database, m: Pick<GymMembershipDoc, "businessId" | "vendorId" | "gymId">) {
  const team = await db.employments.find({ businessId: m.businessId, status: "active", current: true, permissions: "gym.members" }, { projection: { userId: 1 } }).toArray();
  return [m.vendorId, ...team.map((t) => t.userId)].map((userId) => ({ userId, link: deskLink(m.gymId) }));
}

// Trainers.

/** Checks a trainer and training times against the gym's own trainers and hours. */
function trainerPick(gym: Pick<GymDoc, "name" | "trainers" | "hours">, pick: TrainerPick, by: GymTrainerPick["by"], now: Date): GymTrainerPick {
  const trainer = gym.trainers.find((t) => t.id === pick.trainerId);
  if (!trainer) throw invalid("body/trainer/trainerId", `${gym.name} doesn't list this trainer any more. Pick another.`);
  const days = [...pick.days].sort((a, b) => a - b);
  if (pick.every === "day" && days.length) throw invalid("body/trainer/days", "Leave the days out for every day.");
  if (pick.every === "week" && (!days.length || days.some((d) => d > 6))) throw invalid("body/trainer/days", "Pick at least one weekday.");
  if (pick.every === "month" && (days.length !== 1 || days[0]! < 1)) throw invalid("body/trainer/days", "Pick one date, from the 1st to the 28th.");
  const openThen = (day: number) => gym.hours.some((h) => h.day === day && h.open <= pick.time && pick.time < h.close);
  const open = pick.every === "week" ? days.every(openThen) : [0, 1, 2, 3, 4, 5, 6].some(openThen);
  if (!open) throw invalid("body/trainer/time", `${gym.name} isn't open then. Pick a time in its opening hours.`);
  return { id: trainer.id, name: trainer.name, every: pick.every, days, time: pick.time, by, at: now };
}

/** Sets, changes or takes away a member's trainer, and tells the other side. The member and the gym can both do it until the membership ends. */
export async function setTrainer(app: FastifyInstance, db: Database, gym: WithId<GymDoc>, m: GymMembershipDoc, pick: TrainerPick | null, by: By & { kind: "customer" | "vendor" }): Promise<GymMembershipDoc> {
  const now = new Date();
  if (m.status !== "confirmed") throw new AppError("ORDER_STATE", "Only a paid membership can have a trainer.");
  if (m.endDate < dayOf(now)) throw new AppError("ORDER_STATE", "This membership is over.");
  const trainer = pick ? trainerPick(gym, pick, by.kind, now) : null;
  const text = (t: GymTrainerPick | null | undefined) => (t ? `${t.name}, ${trainingText(t)}` : null);
  if (text(m.trainer) === text(trainer)) return m;
  const done = await db.gymMemberships.findOneAndUpdate({ _id: m._id, updatedAt: m.updatedAt, status: "confirmed" }, { $set: { trainer, updatedAt: now } }, { returnDocument: "after" });
  if (!done) throw new AppError("CONFLICT", "This membership just changed. Try again.");
  if (by.kind === "vendor") {
    await writeAudit(db, {
      actor: by.actor,
      scope: { module: "gym", businessId: m.businessId },
      action: "gym.trainer",
      target: { type: "gym_membership", id: m._id },
      diff: { trainer: { from: text(m.trainer), to: text(trainer) } },
      ip: by.ip ?? null,
    });
    await notifyGym(db, app.log, {
      actor: by.actor.id ?? m.vendorId,
      type: "gym.updated",
      title: trainer ? `Your trainer at ${m.gymName}` : `${m.gymName}: trainer removed`,
      body: trainer ? `You train with ${text(trainer)}.` : "You have no trainer now. Pick another on your membership.",
      to: [{ userId: m.customerId, link: membershipLink(m) }],
    });
  } else {
    await notifyGym(db, app.log, {
      actor: m.customerId,
      type: "gym.updated",
      title: `#${m.orderNo}: trainer ${trainer ? "picked" : "removed"}`,
      body: trainer ? `${m.customerName} wants to train with ${text(trainer)}.` : `${m.customerName} doesn't want a trainer now.`,
      to: await gymPeople(db, m),
    });
  }
  return done;
}

// Joining.

/** Today up to the rules' days ahead, in India. */
export function checkStart(startDate: string, rules: Pick<GymSettings, "startAheadDays">, now = new Date(), renews = false): void {
  const today = dayOf(now);
  if (startDate < today) throw invalid("body/startDate", "Pick today or a later day to start.");
  if (startDate > addDays(today, rules.startAheadDays) && !renews) {
    throw invalid("body/startDate", rules.startAheadDays ? `Memberships can start up to ${count(rules.startAheadDays, "day")} ahead. Pick an earlier day.` : "Memberships start today.");
  }
}

/** What a plan costs, with a coupon: who gets what. A free trial carries no platform fee. */
export function priceOf(items: number, settings: Pick<GymSettings, "platformFee" | "commissionBps">, coupon: { fundedBy: "ruxstar" | "vendor" } | null, discount: number) {
  const platformFee = items > 0 ? settings.platformFee : 0;
  const vendorFunded = coupon?.fundedBy === "vendor";
  const charged = vendorFunded ? items - discount : items;
  const total = items - discount + platformFee;
  const commission = Math.round((charged * settings.commissionBps) / 10_000);
  const vendorShare = items - (vendorFunded ? discount : 0) - commission;
  return { platformFee, total, commission, vendorShare, ruxstarShare: total - vendorShare };
}

/**
 * Buys a plan for a start date: checks who can join and when, prices it and saves the membership, waiting for payment while
 * it is held. A free trial is the customer's at once. One trial per customer and gym, kept by a unique key.
 */
export async function joinGym(
  app: FastifyInstance,
  db: Database,
  input: {
    gym: WithId<GymDoc>;
    customer: Pick<UserDoc, "_id" | "phone" | "name" | "gender">;
    body: { plan: GymMembershipDoc["plan"]["kind"]; startDate: string; trainer?: TrainerPick | undefined; coupon?: string | undefined };
  },
): Promise<GymMembershipDoc> {
  const { gym, customer, body } = input;
  const settings = await gymSettings(db);
  const now = new Date();
  if (gym.status !== "live") throw new AppError("NOT_FOUND", "This gym isn't taking members.");
  if (gym.vendorId.equals(customer._id)) throw invalid("body", "You can't join your own gym.");
  if (gym.womenOnly && customer.gender === "male") throw new AppError("FORBIDDEN", "This gym is for women only.");
  const plan = planOf(gym.plans, body.plan);
  if (!plan) throw invalid("body/plan", `${gym.name} doesn't sell this plan right now.`);
  const latest = addDays(dayOf(now), settings.startAheadDays);
  // A renewal may start the day after a membership here ends, however far off, but not after another renewal.
  const renews =
    body.startDate > latest &&
    (await db.gymMemberships.countDocuments(
      { gymId: gym._id, customerId: customer._id, status: "confirmed", endDate: addDays(body.startDate, -1), startDate: { $lte: latest } },
      { limit: 1 },
    )) > 0;
  checkStart(body.startDate, settings, now, renews);
  const endDate = endDateOf(plan, body.startDate);
  const trainer = body.trainer ? trainerPick(gym, body.trainer, "customer", now) : null;

  const refuseOverlap = async (session?: ClientSession) => {
    const overlap = await db.gymMemberships.findOne(
      {
        gymId: gym._id,
        customerId: customer._id,
        startDate: { $lte: endDate },
        endDate: { $gte: body.startDate },
        $or: [{ status: "confirmed" }, { status: "awaiting_payment", holdUntil: { $gt: now } }],
      },
      { session },
    );
    if (!overlap) return;
    throw new AppError(
      "CONFLICT",
      overlap.status === "confirmed"
        ? `Your membership #${overlap.orderNo} here runs until ${dateText(overlap.endDate)}. Start the new one from ${dateText(addDays(overlap.endDate, 1))}.`
        : `You have an unpaid membership here for these days (#${overlap.orderNo}). Pay for it or cancel it first.`,
    );
  };
  await refuseOverlap();
  const trialKey = plan.kind === "trial" ? trialKeyOf(gym._id, customer._id) : undefined;
  if (trialKey) {
    const earlier = await db.gymMemberships.findOne({ trialKey });
    if (earlier?.status === "awaiting_payment") await syncGymPayment(app, db, earlier).catch(() => earlier);
  }

  const items = plan.price;
  let coupon: GymMembershipDoc["price"]["coupon"] = null;
  let discount = 0;
  if (body.coupon) {
    if (items === 0) throw invalid("body/coupon", "This trial is free already.");
    const check = await checkCode(db, body.coupon, { module: "gym", shop: { id: gym.businessId, name: gym.businessName }, customerId: customer._id, items });
    if (check.problem !== null) throw new AppError("COUPON_INVALID", check.problem, [{ path: "body/coupon", message: check.problem }]);
    coupon = { id: check.coupon._id, code: check.coupon.code, fundedBy: check.coupon.fundedBy };
    discount = check.discount;
  }
  const money = priceOf(items, settings, coupon, discount);
  if (money.total > MAX_ORDER_TOTAL) throw invalid("body", "Payments over ₹5,00,000 can't be made online.");
  if (money.total > 0 && money.total < 100) throw invalid("body/coupon", "This comes to under ₹1, which can't be paid online. Leave the coupon out.");
  const free = money.total === 0;

  const id = new ObjectId();
  const m: GymMembershipDoc = {
    _id: id,
    orderNo: 0,
    gymId: gym._id,
    businessId: gym.businessId,
    vendorId: gym.vendorId,
    customerId: customer._id,
    customerName: customer.name?.trim() || "Customer",
    gymName: gym.name,
    businessName: gym.businessName,
    plan: { kind: plan.kind, label: PLAN_LABELS[plan.kind], price: plan.price, freezeDays: plan.freezeDays, days: plan.days },
    startDate: body.startDate,
    endDate,
    startAt: startOfDay(body.startDate),
    endAt: endOfDay(endDate),
    price: { items, platformFee: money.platformFee, total: money.total, commissionBps: settings.commissionBps, commission: money.commission, discount, coupon },
    vendorShare: money.vendorShare,
    ruxstarShare: money.ruxstarShare,
    status: free ? "confirmed" : "awaiting_payment",
    timeline: free ? [{ status: "confirmed", at: now, by: "customer" }] : [{ status: "awaiting_payment", at: now, by: "customer" }],
    payment: free ? null : { gatewayOrderId: `rxt_${id.toHexString()}`, sessionId: "", paymentId: null, paidAt: null },
    holdUntil: free ? null : new Date(now.getTime() + settings.holdMinutes * 60_000),
    refunds: [],
    cancellation: null,
    freezes: [],
    frozenDays: 0,
    visits: 0,
    lastVisitAt: null,
    ...(trainer ? { trainer } : {}),
    ...(trialKey ? { trialKey } : {}),
    reminders: [],
    remindAt: null,
    reason: null,
    releaseAt: null,
    releasedAt: null,
    ...stamp(now),
  };
  try {
    await db.transaction(async (session) => {
      // Joins by one customer at one gym write the same counter, so a second at once conflicts, retries and sees the first.
      await db.counters.updateOne({ _id: `gym-join:${trialKeyOf(gym._id, customer._id)}` }, { $inc: { seq: 1 } }, { upsert: true, session });
      await refuseOverlap(session);
      m.orderNo = await nextGymOrderNo(db, session);
      await db.gymMemberships.insertOne(m, { session });
    });
  } catch (err) {
    if (trialKey && err instanceof MongoServerError && err.code === 11000) {
      const held = await db.gymMemberships.findOne({ trialKey });
      throw new AppError(
        "CONFLICT",
        held?.status === "awaiting_payment" ? `You have an unpaid trial here (#${held.orderNo}). Pay for it or cancel it first.` : "You've had your trial at this gym. Pick a plan instead.",
      );
    }
    throw err;
  }
  if (free) {
    await tellJoined(app, db, m);
    return m;
  }

  try {
    const origin = app.config.apiUrl;
    const { sessionId } = await app.payments.createOrder({
      orderId: m.payment!.gatewayOrderId,
      amount: money.total,
      customer: { id: customer._id.toHexString(), phone: customer.phone.slice(-10), name: customer.name ?? "Customer" },
      note: `${gym.name}: ${m.plan.label} from ${dateText(m.startDate)}`.slice(0, 200),
      returnUrl: origin ? `${origin}/pay/gym/${id.toHexString()}/done` : null,
      notifyUrl: origin ? `${origin}/webhooks/cashfree` : null,
    });
    const saved = await db.gymMemberships.findOneAndUpdate({ _id: id }, { $set: { "payment.sessionId": sessionId } }, { returnDocument: "after" });
    return saved ?? m;
  } catch (err) {
    await cancelGym(app, db, m, SYSTEM, { reason: "The payment couldn't be set up.", gatewayKnown: false, quiet: true });
    throw err;
  }
}

/**
 * A member who paid at the gym: a membership like any other for the pass, check-ins, freezes and reminders, with no money on Ruxstar.
 * It belongs to the account with their phone number, now or once they make one.
 */
export async function addOffline(
  app: FastifyInstance,
  db: Database,
  gym: WithId<GymDoc>,
  body: { name: string; phone: string; plan: GymMembershipDoc["plan"]["kind"]; startDate: string; paid?: number | null | undefined; method?: "cash" | "upi" | "card" | null | undefined },
  by: By,
): Promise<GymMembershipDoc> {
  const settings = await gymSettings(db);
  const now = new Date();
  if (gym.status !== "live") throw new AppError("CONFLICT", "Publish the gym before adding members.");
  const plan = planOf(gym.plans, body.plan);
  if (!plan || plan.kind === "trial") throw invalid("body/plan", "Pick one of the gym's paid plans.");
  if (body.startDate > addDays(dayOf(now), settings.startAheadDays)) checkStart(body.startDate, settings, now);
  const endDate = endDateOf(plan, body.startDate);
  if (endDate < dayOf(now)) throw invalid("body/startDate", "This membership is over already. Pick a later start.");
  const phone = `+91${body.phone}`;
  const user = await db.users.findOne({ phone, status: { $ne: "deleted" } }, { projection: { _id: 1 } });
  if (user && gym.vendorId.equals(user._id)) throw invalid("body/phone", "This is your own number. Use the member's.");
  const m: GymMembershipDoc = {
    _id: new ObjectId(),
    orderNo: 0,
    gymId: gym._id,
    businessId: gym.businessId,
    vendorId: gym.vendorId,
    customerId: user?._id ?? new ObjectId(),
    customerName: body.name.trim(),
    gymName: gym.name,
    businessName: gym.businessName,
    plan: { kind: plan.kind, label: PLAN_LABELS[plan.kind], price: plan.price, freezeDays: plan.freezeDays, days: plan.days },
    startDate: body.startDate,
    endDate,
    startAt: startOfDay(body.startDate),
    endAt: endOfDay(endDate),
    price: { items: 0, platformFee: 0, total: 0, commissionBps: 0, commission: 0, discount: 0, coupon: null },
    vendorShare: 0,
    ruxstarShare: 0,
    status: "confirmed",
    timeline: [{ status: "confirmed", at: now, by: by.kind }],
    payment: null,
    offline: { phone, paid: body.paid ?? null, method: body.method ?? null, addedBy: by.actor.id, linked: Boolean(user) },
    holdUntil: null,
    refunds: [],
    cancellation: null,
    freezes: [],
    frozenDays: 0,
    visits: 0,
    lastVisitAt: null,
    reminders: [],
    remindAt: null,
    reason: null,
    releaseAt: null,
    releasedAt: null,
    ...stamp(now),
  };
  m.remindAt = nextReminderAt(m, settings.reminderDays);
  await db.transaction(async (session) => {
    // The same counter a customer's own join writes, and one for the number: two at once can't both get in.
    if (user) await db.counters.updateOne({ _id: `gym-join:${trialKeyOf(gym._id, user._id)}` }, { $inc: { seq: 1 } }, { upsert: true, session });
    await db.counters.updateOne({ _id: `gym-offline:${gym._id.toHexString()}:${phone}` }, { $inc: { seq: 1 } }, { upsert: true, session });
    const overlap = await db.gymMemberships.findOne(
      {
        gymId: gym._id,
        startDate: { $lte: endDate },
        endDate: { $gte: body.startDate },
        $and: [
          { $or: [{ "offline.phone": phone }, ...(user ? [{ customerId: user._id }] : [])] },
          { $or: [{ status: "confirmed" }, { status: "awaiting_payment", holdUntil: { $gt: now } }] },
        ],
      },
      { session },
    );
    if (overlap) {
      throw new AppError("CONFLICT", `This number has membership #${overlap.orderNo} here until ${dateText(overlap.endDate)}. Start the new one from ${dateText(addDays(overlap.endDate, 1))}.`);
    }
    m.orderNo = await nextGymOrderNo(db, session);
    await db.gymMemberships.insertOne(m, { session });
    await writeAudit(
      db,
      {
        actor: by.actor,
        scope: { module: "gym", businessId: gym.businessId },
        action: "gym_membership.add_offline",
        target: { type: "gym_membership", id: m._id },
        diff: { plan: { from: null, to: m.plan.label }, startDate: { from: null, to: m.startDate }, paid: { from: null, to: body.paid ?? null } },
        ip: by.ip ?? null,
      },
      session,
    );
  });
  if (user) await tellAdded(app, db, m);
  return m;
}

const tellAdded = (app: FastifyInstance, db: Database, m: GymMembershipDoc) =>
  notifyGym(db, app.log, {
    actor: m.vendorId,
    type: "gym.joined",
    title: `${m.gymName} added your membership`,
    body: `${m.plan.label}, ${spanText(m)}. Membership #${m.orderNo}, paid at the gym. Show your pass at the desk.`,
    to: [{ userId: m.customerId, link: membershipLink(m) }],
  });

/** Memberships a gym added under this account's number before the account was there become its own. */
export async function linkOffline(db: Database, userId: ObjectId): Promise<void> {
  const user = await db.users.findOne({ _id: userId }, { projection: { phone: 1 } });
  if (!user?.phone) return;
  await db.gymMemberships.updateMany({ "offline.phone": user.phone, "offline.linked": false }, { $set: { customerId: userId, "offline.linked": true } });
}

const spanText = (m: Pick<GymMembershipDoc, "startDate" | "endDate">) =>
  m.startDate === m.endDate ? dateText(m.startDate) : `${dateText(m.startDate)} to ${dateText(m.endDate)}`;

async function tellJoined(app: FastifyInstance, db: Database, m: GymMembershipDoc) {
  await notifyGym(db, app.log, {
    actor: m.customerId,
    type: "gym.joined",
    title: `You're in: ${m.gymName}`,
    body: `${m.plan.label}, ${spanText(m)}. Membership #${m.orderNo}. Show your pass at the desk.`,
    to: [{ userId: m.customerId, link: membershipLink(m) }],
  });
  await notifyGym(db, app.log, {
    actor: m.customerId,
    type: "gym.joined",
    title: `New member #${m.orderNo}`,
    body: `${m.customerName}: ${m.plan.label}, ${spanText(m)}.${m.trainer ? ` Trainer: ${m.trainer.name}, ${trainingText(m.trainer)}.` : ""}${m.vendorShare > 0 ? ` ${rupees(m.vendorShare)} to you from the start date.` : ""}`,
    to: await gymPeople(db, m),
  });
}

/** The payment went through: the membership is the customer's, and the money waits in pending until the start date. Safe to repeat. */
export async function confirmGym(app: FastifyInstance, db: Database, m: GymMembershipDoc, paymentId: string | null): Promise<GymMembershipDoc> {
  const now = new Date();
  const { reminderDays } = await gymSettings(db);
  const after = await db.transaction(async (session) => {
    const done = await db.gymMemberships.findOneAndUpdate(
      { _id: m._id, status: "awaiting_payment" },
      {
        $set: {
          status: "confirmed",
          "payment.paymentId": paymentId,
          "payment.paidAt": now,
          holdUntil: null,
          releaseAt: m.startAt,
          remindAt: nextReminderAt(m, reminderDays),
          updatedAt: now,
        },
        $push: { timeline: { status: "confirmed", at: now, by: "system" } },
      },
      { session, returnDocument: "after" },
    );
    if (!done) return null;
    for (const entry of gymLedger(done, now, { kind: "payment" })) await db.ledgerEntries.insertOne(entry, { session });
    await redeem(db, done, session);
    const issued = await invoiceGymMembership(db, done, session);
    if (issued.length) done.invoices = [...(done.invoices ?? []), ...issued];
    return done;
  });
  if (!after) return (await db.gymMemberships.findOne({ _id: m._id })) ?? m;
  await tellJoined(app, db, after);
  return after;
}

/** Whether a paid membership can be cancelled now: before its start date, by anyone. Once it starts, the gym's share is its own. */
export function cancellable(m: Pick<GymMembershipDoc, "status" | "startAt" | "releasedAt">, now = new Date()): boolean {
  return m.status === "confirmed" && !m.releasedAt && m.startAt > now;
}

/** What cancelling gives back: the customer loses the platform fee; the gym or Ruxstar cancelling refunds it all. */
export const refundOf = (m: Pick<GymMembershipDoc, "price">, kind: GymActor) => (kind === "customer" ? Math.max(0, m.price.total - m.price.platformFee) : m.price.total);

/**
 * Cancels a membership. Unpaid: its payment is stopped at Cashfree; if it was paid meanwhile, it is confirmed instead. Paid:
 * only before the start date, refunded in full less the platform fee when the customer does it, and in full when the gym or
 * Ruxstar does.
 */
export async function cancelGym(
  app: FastifyInstance,
  db: Database,
  m: GymMembershipDoc,
  by: By,
  opts: { reason: string; gatewayKnown?: boolean; quiet?: boolean },
): Promise<GymMembershipDoc> {
  if (m.status === "cancelled") throw new AppError("ORDER_STATE", "This membership is cancelled already.");
  if (m.status === "awaiting_payment" && m.payment && opts.gatewayKnown !== false) {
    try {
      await app.payments.terminate(m.payment.gatewayOrderId);
    } catch {
      const now = await syncGymPayment(app, db, m, { noExpiry: true });
      if (now.status !== "confirmed") throw new AppError("PAYMENTS_UNAVAILABLE");
      if (by.kind === "customer" || by.kind === "system") return now;
      m = now;
    }
  }
  return m.status === "awaiting_payment" ? dropUnpaid(app, db, m, by, opts) : cancelPaid(app, db, m, by, opts);
}

async function dropUnpaid(app: FastifyInstance, db: Database, m: GymMembershipDoc, by: By, opts: { reason: string; quiet?: boolean }) {
  const now = new Date();
  const after = await db.gymMemberships.findOneAndUpdate(
    { _id: m._id, status: "awaiting_payment" },
    {
      $set: { status: "cancelled", reason: opts.reason, holdUntil: null, updatedAt: now },
      $unset: { trialKey: "" },
      $push: { timeline: { status: "cancelled", at: now, by: by.kind } },
    },
    { returnDocument: "after" },
  );
  if (!after) {
    const current = await db.gymMemberships.findOne({ _id: m._id });
    if (current?.status === "cancelled" || current?.status === "confirmed") return current;
    throw new AppError("ORDER_STATE");
  }
  if (!opts.quiet && by.kind === "system") {
    await notifyGym(db, app.log, {
      actor: m.customerId,
      type: "gym.updated",
      title: "Membership not completed",
      body: `The payment for ${m.gymName} didn't finish in time. Join again any time.`,
      to: [{ userId: m.customerId, link: gymLink(m.gymId) }],
    });
  }
  return after;
}

async function cancelPaid(app: FastifyInstance, db: Database, m: GymMembershipDoc, by: By, opts: { reason: string; quiet?: boolean }): Promise<GymMembershipDoc> {
  const now = new Date();
  const result = await db.transaction(async (session) => {
    const current = await db.gymMemberships.findOne({ _id: m._id }, { session });
    if (!current || current.status !== "confirmed") throw new AppError("ORDER_STATE", "This membership can't be cancelled now.");
    if (!cancellable(current, now)) throw new AppError("ORDER_STATE", "This membership has started, so it can't be cancelled.");
    const full = by.kind !== "customer";
    const refund = refundOf(current, by.kind);
    const vendorBack = current.vendorShare;
    const vendorFunded = current.price.coupon?.fundedBy === "vendor";
    const supply = current.price.items - (vendorFunded ? (current.price.discount ?? 0) : 0);
    const entry = refund > 0 ? { refundId: `rfg_${current._id.toHexString()}`, amount: refund, reason: opts.reason, by: by.kind, status: "pending" as const, at: now } : null;
    const done = await db.gymMemberships.findOneAndUpdate(
      { _id: current._id, updatedAt: current.updatedAt },
      {
        $set: {
          status: "cancelled",
          cancellation: { by: by.kind, actorId: by.actor.id, reason: opts.reason, refund, vendorBack, at: now },
          reason: opts.reason,
          releaseAt: null,
          releasedAt: now,
          remindAt: null,
          updatedAt: now,
        },
        $unset: { trialKey: "" },
        $push: { timeline: { status: "cancelled" as const, at: now, by: by.kind }, ...(entry ? { refunds: entry } : {}) },
      },
      { session, returnDocument: "after" },
    );
    if (!done) throw new AppError("CONFLICT", "This membership just changed. Try again.");
    if (current.payment) {
      if (entry) {
        for (const line of gymLedger(done, now, { kind: "refund", refund, vendorBack })) await db.ledgerEntries.insertOne(line, { session });
        const credited = await creditOrder(db, "gym_membership", done._id, { id: entry.refundId, reason: entry.reason, amount: supply, fee: full ? current.price.platformFee : 0 }, session);
        if (credited.length) done.invoices = [...(done.invoices ?? []), ...credited];
      }
      for (const line of gymLedger(done, now, { kind: "release" })) await db.ledgerEntries.insertOne(line, { session });
    }
    await giveBack(db, done, session);
    if (by.kind !== "system") {
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module: "gym", businessId: current.businessId },
          action: "gym_membership.cancel",
          target: { type: "gym_membership", id: current._id },
          diff: { refund: { from: 0, to: refund }, reason: { from: null, to: opts.reason } },
          ip: by.ip ?? null,
        },
        session,
      );
    }
    return { done, refund };
  });
  const after = result.refund > 0 ? await askGymRefund(app, db, result.done) : result.done;

  if (!opts.quiet) {
    if (by.kind === "customer") {
      await notifyGym(db, app.log, {
        actor: m.customerId,
        type: "gym.updated",
        title: `#${m.orderNo} cancelled`,
        body: `${m.customerName} cancelled their ${m.plan.label} membership from ${dateText(m.startDate)}.`,
        to: await gymPeople(db, m),
      });
    } else {
      await notifyGym(db, app.log, {
        actor: by.actor.id ?? m.vendorId,
        type: "gym.updated",
        title: `${m.gymName}: membership cancelled`,
        body: `${m.plan.label} from ${dateText(m.startDate)}. ${opts.reason}${result.refund > 0 ? ` Your ${rupees(result.refund)} is being refunded.` : ""}`,
        to: [{ userId: m.customerId, link: membershipLink(m) }],
      });
    }
  }
  return after;
}

/** Asks Cashfree for each refund still on its way, or how it's going. Safe to repeat. */
export const askGymRefund = (app: FastifyInstance, db: Database, m: GymMembershipDoc): Promise<GymMembershipDoc> =>
  askRefunds(app, db.gymMemberships, m, `Ruxstar gym #${m.orderNo}`);

/** Paid after it was cancelled or ran out of time: refunded in full, once. */
const lateGym = (app: FastifyInstance, db: Database, m: GymMembershipDoc) =>
  catchLatePayment(app, db, db.gymMemberships, m, {
    confirm: async (answer) => {
      const back = await revive(db, db.gymMemberships, m, answer, async (session, x) => {
        if (x.startDate < dayOf(new Date()) || !(await db.gyms.findOne({ _id: x.gymId, status: "live" }, { session }))) return false;
        // One trial a person: the unique key refuses this if they have started another since.
        if (x.plan.kind === "trial") await db.gymMemberships.updateOne({ _id: x._id }, { $set: { trialKey: trialKeyOf(x.gymId, x.customerId) } }, { session });
        await db.counters.updateOne({ _id: `gym-join:${trialKeyOf(x.gymId, x.customerId)}` }, { $inc: { seq: 1 } }, { upsert: true, session });
        return !(await db.gymMemberships.findOne(
          { _id: { $ne: x._id }, gymId: x.gymId, customerId: x.customerId, startDate: { $lte: x.endDate }, endDate: { $gte: x.startDate }, $or: [{ status: "confirmed" }, { status: "awaiting_payment", holdUntil: { $gt: new Date() } }] },
          { session, projection: { _id: 1 } },
        ));
      });
      return back && confirmGym(app, db, back, answer.paymentId);
    },
    field: "refunds",
    refund: (at) => ({ refundId: `rfg_${m._id.toHexString()}`, amount: m.price.total, reason: LATE_REASON, by: "system", status: "pending", at }),
    ledger: (done, at) => [...gymLedger(done, at, { kind: "payment" }), ...gymLedger(done, at, { kind: "refund", refund: done.price.total, vendorBack: done.vendorShare })],
    tell: (done) => notifyGym(db, app.log, { actor: done.customerId, type: "gym.updated", title: `${done.gymName}: payment refunded`, body: LATE_REASON, to: [{ userId: done.customerId, link: membershipLink(done) }] }),
  });

/** While a membership waits for payment, asks Cashfree whether it was paid; once the hold is up, an unpaid one is dropped. */
export async function syncGymPayment(app: FastifyInstance, db: Database, m: GymMembershipDoc, { noExpiry = false }: { noExpiry?: boolean } = {}): Promise<GymMembershipDoc> {
  if (m.status !== "awaiting_payment" || !m.payment) return askGymRefund(app, db, await lateGym(app, db, m));
  let answer: GatewayPayment;
  try {
    ({ answer, doc: m } = await askPayment(app, db.gymMemberships, m, m.payment));
  } catch {
    return m;
  }
  if (answer.status === "paid") return confirmGym(app, db, m, answer.paymentId);
  if (noExpiry) return m;
  if (answer.status === "expired" || answer.status === "terminated") {
    return cancelGym(app, db, m, SYSTEM, { reason: "The payment didn't go through.", gatewayKnown: false });
  }
  if (m.holdUntil && m.holdUntil.getTime() <= Date.now()) {
    return cancelGym(app, db, m, SYSTEM, { reason: "The payment didn't finish in time." });
  }
  return m;
}

/** On a membership's start date, what the gym keeps of it moves to its available balance, and Ruxstar's share to Ruxstar's. */
export async function releaseGymShares(app: FastifyInstance, db: Database, filter: { vendorId?: ObjectId; _id?: ObjectId }, now = new Date()): Promise<number> {
  const due = await db.gymMemberships.find({ ...filter, releaseAt: { $lte: now } }).limit(100).toArray();
  let released = 0;
  for (const m of due) {
    released += await db
      .transaction(async (session) => {
        const current = await db.gymMemberships.findOne({ _id: m._id }, { session });
        if (!current || current.releasedAt || !current.releaseAt || current.releaseAt > now) return 0;
        for (const entry of gymLedger(current, now, { kind: "release" })) await db.ledgerEntries.insertOne(entry, { session });
        const res = await db.gymMemberships.updateOne({ _id: current._id, updatedAt: current.updatedAt }, { $set: { releasedAt: now, releaseAt: null, updatedAt: now } }, { session });
        if (!res.modifiedCount) throw new AppError("CONFLICT");
        return 1;
      })
      .catch((err: unknown) => {
        app.log.warn({ err: (err as Error).message, membership: m._id.toHexString() }, "Gym share not released; the next sweep retries it");
        return 0;
      });
  }
  return released;
}

// Freezes.

/** Days of the plan's freeze allowance not used yet. */
export const freezeLeft = (m: Pick<GymMembershipDoc, "plan" | "frozenDays">) => Math.max(0, m.plan.freezeDays - m.frozenDays);

/** Whether the member can freeze now: paid, not over, days left, and no freeze running or planned. */
export function canFreeze(m: Pick<GymMembershipDoc, "status" | "plan" | "frozenDays" | "freezes" | "endDate">, now = new Date()): boolean {
  const today = dayOf(now);
  return m.status === "confirmed" && freezeLeft(m) > 0 && m.endDate >= today && !openFreeze(m, today);
}

/**
 * Freezes a membership for days in a row from a day at least the rules' lead days ahead (and not before it starts). The end
 * moves back by as many days. One freeze at a time; all together up to the plan's freeze days.
 */
export async function freezeMembership(db: Database, m: GymMembershipDoc, input: { from: string; days: number }, settings: GymSettings): Promise<GymMembershipDoc> {
  const now = new Date();
  const today = dayOf(now);
  if (m.status !== "confirmed") throw new AppError("ORDER_STATE", "Only paid memberships can be frozen.");
  if (m.endDate < today) throw new AppError("ORDER_STATE", "This membership is over.");
  if (!m.plan.freezeDays) throw new AppError("ORDER_STATE", "This plan can't be frozen.");
  const open = openFreeze(m, today);
  if (open) throw new AppError("ORDER_STATE", `Your membership is frozen from ${dateText(open.from)} to ${dateText(open.to)}. Unfreeze it before planning another.`);
  const left = freezeLeft(m);
  if (!left) throw new AppError("ORDER_STATE", "You've used all the freeze days on this plan.");
  if (input.days > left) throw invalid("body/days", `You have ${count(left, "freeze day")} left.`);
  const lead = addDays(today, settings.freezeLeadDays);
  const earliest = lead > m.startDate ? lead : m.startDate;
  if (input.from < earliest) throw invalid("body/from", `Freezes can start from ${dateText(earliest)}.`);
  if (input.from > m.endDate) throw invalid("body/from", `Your membership ends on ${dateText(m.endDate)}. Pick a day before then.`);
  const endDate = addDays(m.endDate, input.days);
  const next = { ...m, endDate };
  const done = await db.gymMemberships.findOneAndUpdate(
    { _id: m._id, updatedAt: m.updatedAt, status: "confirmed" },
    {
      $set: { endDate, endAt: endOfDay(endDate), remindAt: nextReminderAt(next, settings.reminderDays), updatedAt: now },
      $push: { freezes: { id: randomUUID(), from: input.from, to: addDays(input.from, input.days - 1), days: input.days, at: now, endedAt: null } },
      $inc: { frozenDays: input.days },
    },
    { returnDocument: "after" },
  );
  if (!done) throw new AppError("CONFLICT", "This membership just changed. Try again.");
  return done;
}

/** Ends the running or planned freeze: from today the member can come again, and the days not used go back to the plan. */
export async function unfreezeMembership(db: Database, m: GymMembershipDoc, settings: GymSettings): Promise<GymMembershipDoc> {
  const now = new Date();
  const today = dayOf(now);
  const open = m.status === "confirmed" ? openFreeze(m, today) : null;
  if (!open) throw new AppError("ORDER_STATE", "Nothing is frozen.");
  const used = Math.max(0, daysBetween(open.from, today));
  const back = open.days - used;
  const endDate = addDays(m.endDate, -back);
  const next = { ...m, endDate };
  const done = await db.gymMemberships.findOneAndUpdate(
    { _id: m._id, updatedAt: m.updatedAt, status: "confirmed" },
    {
      $set: {
        "freezes.$[f].to": used ? addDays(today, -1) : open.from,
        "freezes.$[f].days": used,
        "freezes.$[f].endedAt": now,
        endDate,
        endAt: endOfDay(endDate),
        remindAt: nextReminderAt(next, settings.reminderDays),
        updatedAt: now,
      },
      $inc: { frozenDays: -back },
    },
    { arrayFilters: [{ "f.id": open.id }], returnDocument: "after" },
  );
  if (!done) throw new AppError("CONFLICT", "This membership just changed. Try again.");
  return done;
}

// Check-ins.

export type CheckinResult = "checked_in" | "already" | "invalid" | "stale" | "other_gym" | "not_paid" | "cancelled" | "not_started" | "expired" | "frozen";
export interface CheckinOutcome {
  result: CheckinResult;
  message: string;
  membership: GymMembershipDoc | null;
  checkedInAt: Date | null;
}

/** Why a membership doesn't let its member in on `day`, or null when it does. */
export function refusalOf(m: GymMembershipDoc, day: string): { result: CheckinResult; message: string } | null {
  if (m.status === "awaiting_payment") return { result: "not_paid", message: "This membership isn't paid for." };
  if (m.status === "cancelled") return { result: "cancelled", message: "This membership was cancelled." };
  if (day < m.startDate) return { result: "not_started", message: `This membership starts on ${dateText(m.startDate)}.` };
  if (day > m.endDate) return { result: "expired", message: `This membership ended on ${dateText(m.endDate)}.` };
  const freeze = m.freezes.find((f) => f.days > 0 && f.from <= day && day <= f.to);
  if (freeze) return { result: "frozen", message: `This membership is frozen until ${dateText(freeze.to)}.` };
  return null;
}

export const outcome = (result: CheckinResult, message: string): CheckinOutcome => ({ result, message, membership: null, checkedInAt: null });

/**
 * Lets a member in for the day: one check-in per member, gym and day, kept by a unique key, so a second scan says they're in
 * already. By hand (`desk`) it is audited.
 */
export async function checkIn(db: Database, m: GymMembershipDoc, method: GymCheckinDoc["method"], by: By): Promise<CheckinOutcome> {
  const now = new Date();
  const day = dayOf(now);
  const refusal = refusalOf(m, day);
  if (refusal) return { ...refusal, membership: m, checkedInAt: null };
  const doc: GymCheckinDoc = {
    _id: new ObjectId(),
    gymId: m.gymId,
    businessId: m.businessId,
    membershipId: m._id,
    customerId: m.customerId,
    customerName: m.customerName,
    orderNo: m.orderNo,
    planLabel: m.plan.label,
    day,
    at: now,
    method,
    by: by.actor.id,
  };
  try {
    const after = await db.transaction(async (session) => {
      await db.gymCheckins.insertOne(doc, { session });
      const done = await db.gymMemberships.findOneAndUpdate({ _id: m._id }, { $inc: { visits: 1 }, $set: { lastVisitAt: now } }, { session, returnDocument: "after" });
      if (method === "desk") {
        await writeAudit(
          db,
          {
            actor: by.actor,
            scope: { module: "gym", businessId: m.businessId },
            action: "gym_membership.checkin",
            target: { type: "gym_membership", id: m._id },
            diff: { day: { from: null, to: day } },
            ip: by.ip ?? null,
          },
          session,
        );
      }
      return done ?? m;
    });
    return { result: "checked_in", message: `${m.customerName} is in: ${m.plan.label}, until ${dateText(after.endDate)}.`, membership: after, checkedInAt: now };
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    const earlier = await db.gymCheckins.findOne({ gymId: m.gymId, customerId: m.customerId, day });
    const at = earlier?.at ?? now;
    return { result: "already", message: `${m.customerName} checked in already today, at ${clockText(at)}.`, membership: m, checkedInAt: at };
  }
}

// Renewal reminders.

/** Month plans' reminders that are due: only the latest is sent, and none once the member has renewed. */
async function sendReminders(app: FastifyInstance, db: Database, now: Date): Promise<number> {
  const { reminderDays } = await gymSettings(db);
  let sent = 0;
  for (const m of await db.gymMemberships.find({ remindAt: { $lte: now }, status: "confirmed" }).limit(100).toArray()) {
    const schedule = reminderSchedule(m, reminderDays).filter((r) => !m.reminders.includes(r.key));
    const due = schedule.filter((r) => r.at <= now);
    const next = schedule.find((r) => r.at > now)?.at ?? null;
    const res = await db.gymMemberships.updateOne(
      { _id: m._id, remindAt: m.remindAt, endDate: m.endDate },
      { $addToSet: { reminders: { $each: due.map((r) => r.key) } }, $set: { remindAt: next } },
    );
    const latest = due.at(-1);
    if (!res.modifiedCount || !latest) continue;
    const renewed = await db.gymMemberships.findOne({ gymId: m.gymId, customerId: m.customerId, status: "confirmed", endDate: { $gt: m.endDate } }, { projection: { _id: 1 } });
    if (renewed) continue;
    await notifyGym(db, app.log, {
      actor: m.vendorId,
      type: "gym.reminder",
      title: latest.days ? `${m.gymName}: ${latest.days === 1 ? "last day tomorrow" : `${latest.days} days left`}` : `${m.gymName}: membership over`,
      body: latest.days
        ? `Your ${m.plan.label} membership ends on ${dateText(m.endDate)}. Renew it to keep going without a break.`
        : `Your ${m.plan.label} membership ended on ${dateText(m.endDate)}. Renew it any time.`,
      to: [{ userId: m.customerId, link: gymLink(m.gymId) }],
    });
    sent++;
  }
  return sent;
}

// Gyms.

/** Every membership not started yet at a gym: unpaid ones are dropped, paid ones refunded in full. */
export async function cancelUpcoming(app: FastifyInstance, db: Database, gymId: ObjectId, by: By, reason: string): Promise<number> {
  const now = new Date();
  let refunded = 0;
  const docs = await db.gymMemberships.find({ gymId, $or: [{ status: "awaiting_payment" }, { status: "confirmed", startAt: { $gt: now } }] }).toArray();
  for (const m of docs) {
    if (m.status === "confirmed" && !cancellable(m, now)) continue;
    try {
      const done = await cancelGym(app, db, m, by, { reason });
      if (m.status === "confirmed" && done.refunds.length > m.refunds.length) refunded++;
    } catch (err) {
      app.log.error({ err: (err as Error).message, membership: m._id.toHexString() }, "Gym membership not cancelled with its gym");
    }
  }
  return refunded;
}

/**
 * Ruxstar suspends a gym: it leaves the listings, nobody can join, and memberships not started yet are refunded in full.
 * Running memberships carry on; the gym's share of them is paid out already.
 */
export async function suspendGym(app: FastifyInstance, db: Database, gym: WithId<GymDoc>, by: By & { kind: "staff" }, reason: string) {
  if (gym.status === "suspended") throw new AppError("CONFLICT", "This gym is suspended already.");
  const now = new Date();
  const res = await db.gyms.updateOne({ _id: gym._id, status: gym.status }, { $set: { status: "suspended", suspension: { actorId: by.actor.id!, reason, at: now }, updatedAt: now } });
  if (!res.modifiedCount) throw new AppError("CONFLICT");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "gym", businessId: gym.businessId },
    action: "gym.suspend",
    target: { type: "gym", id: gym._id },
    diff: { status: { from: gym.status, to: "suspended" }, reason: { from: null, to: reason } },
    ip: by.ip ?? null,
  });
  const refunded = await cancelUpcoming(app, db, gym._id, by, `Ruxstar suspended ${gym.name}: ${reason}`);
  await notifyGym(db, app.log, {
    actor: by.actor.id ?? gym.vendorId,
    type: "gym.updated",
    title: `Ruxstar suspended ${gym.name}`,
    body: `${reason} ${count(refunded, "membership")} not started yet refunded. Contact support if you think this is wrong.`,
    to: [{ userId: gym.vendorId, link: deskLink(gym._id) }],
  });
  return refunded;
}

/** Lifts a suspension: a gym that was published goes back on the listings; one that wasn't is a draft again. */
export async function reinstateGym(app: FastifyInstance, db: Database, gym: WithId<GymDoc>, by: By & { kind: "staff" }) {
  if (gym.status !== "suspended") throw new AppError("CONFLICT", "This gym isn't suspended.");
  const now = new Date();
  const status = gym.publishedAt ? ("live" as const) : ("draft" as const);
  const done = await db.gyms.findOneAndUpdate({ _id: gym._id, status: "suspended" }, { $set: { status, suspension: null, updatedAt: now } }, { returnDocument: "after" });
  if (!done) throw new AppError("CONFLICT");
  await writeAudit(db, {
    actor: by.actor,
    scope: { module: "gym", businessId: gym.businessId },
    action: "gym.reinstate",
    target: { type: "gym", id: gym._id },
    diff: { status: { from: "suspended", to: status } },
    ip: by.ip ?? null,
  });
  await notifyGym(db, app.log, {
    actor: by.actor.id ?? gym.vendorId,
    type: "gym.updated",
    title: `${gym.name} is back`,
    body: status === "live" ? "Ruxstar lifted the suspension. Customers can join again." : "Ruxstar lifted the suspension. Publish it when it's ready.",
    to: [{ userId: gym.vendorId, link: deskLink(gym._id) }],
  });
  return done;
}

/** The gym timers: unpaid holds past their time, shares due on start dates, refunds to retry and renewal reminders. */
export async function sweepGym(app: FastifyInstance, db: Database) {
  const now = new Date();
  let holds = 0;
  for (const m of await db.gymMemberships.find({ status: "awaiting_payment", holdUntil: { $lte: now } }).limit(100).toArray()) {
    const after = await syncGymPayment(app, db, m).catch(() => m);
    if (after.status !== "awaiting_payment") holds++;
  }
  const releases = await releaseGymShares(app, db, {}, now);
  let refunds = 0;
  for (const m of await db.gymMemberships.find(refundsToAsk("refunds")).limit(100).toArray()) {
    const after = await askGymRefund(app, db, m);
    refunds += after.refunds.filter((r) => r.status === "done").length - m.refunds.filter((r) => r.status === "done").length;
  }
  const reminders = await sendReminders(app, db, now);
  return { gymHolds: holds, gymReleases: releases, gymRefunds: refunds, gymReminders: reminders };
}

/** Reads catch a membership up themselves, so a missed sweep doesn't leave a hold or a share waiting. */
export async function freshGym(app: FastifyInstance, db: Database, docs: GymMembershipDoc[]): Promise<GymMembershipDoc[]> {
  const now = new Date();
  const out: GymMembershipDoc[] = [];
  for (const m of docs) {
    let current = m;
    if (current.status === "awaiting_payment" && current.holdUntil && current.holdUntil <= now) current = await syncGymPayment(app, db, current).catch(() => current);
    if (current.releaseAt && current.releaseAt <= now) {
      await releaseGymShares(app, db, { _id: current._id }, now);
      current = (await db.gymMemberships.findOne({ _id: current._id })) ?? current;
    }
    out.push(current);
  }
  return out;
}