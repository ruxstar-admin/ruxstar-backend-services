import type { WithId } from "mongodb";
import type { BusinessPhoto, Database, GymCheckinDoc, GymDoc, GymMembershipDoc, GymPlan } from "../../platform/db.js";
import { dayOf } from "../coaching/rules.js";
import { appliedView } from "../coupons/coupons.js";
import { invoiceRefs } from "../invoices/views.js";
import { REVIEW_DAYS } from "../reviews/contracts.js";
import { eligibility, openUntil, type Reviewable } from "../reviews/reviews.js";
import type { DeskMembership, GymCard, GymDetail, Membership, PlanView, VendorGym } from "./contracts.js";
import { canFreeze, cancellable, freezeLeft, refundOf } from "./orders.js";
import { facilitiesOf, isMonthly, keptOf, monthsOf, PLAN_KINDS, PLAN_LABELS, trainingText, type GymSettings } from "./rules.js";
import { paymentPending } from "../payments/track.js";

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;
export const photoView = (p: BusinessPhoto) => ({ id: p.id, url: p.url, width: p.width, height: p.height });

const inOrder = (plans: GymPlan[]) => [...plans].sort((a, b) => PLAN_KINDS.indexOf(a.kind) - PLAN_KINDS.indexOf(b.kind));

export const planView = (p: GymPlan): PlanView => ({
  kind: p.kind,
  label: PLAN_LABELS[p.kind],
  price: p.price,
  enabled: p.enabled,
  freezeDays: p.freezeDays,
  days: p.days,
  perMonth: isMonthly(p.kind) ? Math.round(p.price / monthsOf(p.kind)) : null,
});

export function gymCard(gym: WithId<GymDoc>, distanceKm: number | null = null): GymCard {
  const onSale = gym.plans.filter((p) => p.enabled);
  const monthly = onSale.filter((p) => isMonthly(p.kind)).map((p) => Math.round(p.price / monthsOf(p.kind)));
  const dayPass = onSale.find((p) => p.kind === "day_pass");
  const trial = onSale.find((p) => p.kind === "trial");
  return {
    id: gym._id.toHexString(),
    name: gym.name,
    business: { id: gym.businessId.toHexString(), name: gym.businessName },
    city: gym.venue.city,
    address: gym.venue.address,
    photo: gym.photos[0] ? photoView(gym.photos[0]) : null,
    facilities: facilitiesOf(gym.facilities),
    womenOnly: gym.womenOnly,
    monthlyFrom: monthly.length ? Math.min(...monthly) : null,
    dayPass: dayPass?.price ?? null,
    trial: trial ? { price: trial.price, days: trial.days } : null,
    distanceKm: distanceKm === null ? null : Math.round(distanceKm * 10) / 10,
  };
}

/** A gym's page. Customers see the plans on sale; the owner, every plan. */
export function gymDetail(gym: WithId<GymDoc>, settings: GymSettings, opts: { allPlans?: boolean; canJoin: boolean; whyNot: string | null }): GymDetail {
  return {
    ...gymCard(gym),
    description: gym.description,
    venue: gym.venue,
    photos: gym.photos.map(photoView),
    hours: gym.hours,
    trainers: gym.trainers,
    plans: inOrder(opts.allPlans ? gym.plans : gym.plans.filter((p) => p.enabled)).map(planView),
    platformFee: settings.platformFee,
    startAheadDays: settings.startAheadDays,
    status: gym.status,
    canJoin: opts.canJoin,
    whyNot: opts.whyNot,
  };
}

/** What a gym still needs before it can be published. */
export function missingOf(gym: GymDoc, businessLive: boolean): string[] {
  const missing: string[] = [];
  if (!businessLive) missing.push("Publish the business first");
  if (!gym.photos.length) missing.push("Add at least one photo");
  if (!gym.hours.length) missing.push("Set opening hours");
  if (!gym.plans.some((p) => p.enabled)) missing.push("Put a plan on sale");
  return missing;
}

export async function vendorGymView(db: Database, gym: WithId<GymDoc>, settings: GymSettings): Promise<VendorGym> {
  const now = new Date();
  const [business, active, upcoming] = await Promise.all([
    db.businesses.findOne({ _id: gym.businessId }, { projection: { status: 1 } }),
    db.gymMemberships.countDocuments({ gymId: gym._id, status: "confirmed", startAt: { $lte: now }, endAt: { $gt: now } }),
    db.gymMemberships.countDocuments({ gymId: gym._id, status: "confirmed", startAt: { $gt: now } }),
  ]);
  return {
    ...gymDetail(gym, settings, {
      allPlans: true,
      canJoin: false,
      whyNot: gym.status === "live" ? "This is your gym." : gym.status === "suspended" ? "Ruxstar suspended this gym." : "This is your draft. Publish it to take members.",
    }),
    publishedAt: iso(gym.publishedAt),
    suspension: gym.suspension ? { reason: gym.suspension.reason, at: gym.suspension.at.toISOString() } : null,
    missing: gym.status === "draft" ? missingOf(gym, business?.status === "live") : [],
    members: { active, upcoming },
  };
}

/**
 * A membership opens for a review once the member has checked in at least once, and stays open until 30 days after it
 * ends. Paid or free memberships that weren't cancelled only.
 */
export function gymReviewable(m: GymMembershipDoc, now = Date.now()): Reviewable {
  // A gym adds its offline members itself, so their word on it wouldn't be a customer's.
  const open = m.status === "confirmed" && m.visits > 0 && !m.offline;
  return {
    module: "gym",
    orderType: "gym_membership",
    orderId: m._id,
    orderNo: m.orderNo,
    businessId: m.businessId,
    businessName: m.businessName,
    vendorId: m.vendorId,
    customerId: m.customerId,
    label: `${m.plan.label} at ${m.gymName}`,
    listing: { type: "gym", id: m.gymId },
    until: open ? openUntil(m.endAt, now) : null,
    closed: m.offline
      ? "Only memberships bought on Ruxstar can be reviewed."
      : m.status !== "confirmed"
        ? "Only memberships that weren't cancelled can be reviewed."
        : open
          ? `Reviews close ${REVIEW_DAYS} days after your membership ends.`
          : "You can review it once you've checked in at the gym.",
  };
}

export const checkinView = (c: GymCheckinDoc) => ({
  id: c._id.toHexString(),
  day: c.day,
  at: c.at.toISOString(),
  method: c.method,
  membershipId: c.membershipId.toHexString(),
  orderNo: c.orderNo,
  customerName: c.customerName,
  plan: c.planLabel,
});

/** Where a membership stands today. */
export function stateOf(m: GymMembershipDoc, now = new Date()): Membership["state"] {
  if (m.status === "awaiting_payment") return "awaiting_payment";
  if (m.status === "cancelled") return (m.cancellation?.refund ?? 0) > 0 ? "refunded" : "cancelled";
  const today = dayOf(now);
  if (today < m.startDate) return "upcoming";
  if (today > m.endDate) return "expired";
  return m.freezes.some((f) => f.days > 0 && f.from <= today && today <= f.to) ? "frozen" : "active";
}

type Gym = Pick<GymDoc, "_id" | "name" | "venue" | "photos" | "status" | "trainers">;

function membershipFields(m: GymMembershipDoc, gym: Gym | undefined, now: Date) {
  const by = m.cancellation?.by;
  return {
    id: m._id.toHexString(),
    orderNo: m.orderNo,
    status: m.status,
    state: stateOf(m, now),
    gym: {
      id: m.gymId.toHexString(),
      name: gym?.name ?? m.gymName,
      address: gym?.venue.address ?? "",
      city: gym?.venue.city ?? "",
      point: gym?.venue.point ?? null,
      photo: gym?.photos[0] ? photoView(gym.photos[0]) : null,
      suspended: gym?.status === "suspended",
    },
    business: { id: m.businessId.toHexString(), name: m.businessName },
    offline: m.offline ? { paid: m.offline.paid, method: m.offline.method } : null,
    plan: m.plan,
    startDate: m.startDate,
    endDate: m.endDate,
    startAt: m.startAt.toISOString(),
    endAt: m.endAt.toISOString(),
    price: { items: m.price.items, discount: m.price.discount ?? 0, platformFee: m.price.platformFee, total: m.price.total },
    coupon: appliedView(m.price.coupon),
    freezes: m.freezes.map((f) => ({ from: f.from, to: f.to, days: f.days, endedEarly: f.endedAt !== null })),
    freezeDaysLeft: m.status === "cancelled" ? 0 : freezeLeft(m),
    visits: m.visits,
    lastVisitAt: iso(m.lastVisitAt),
    trainer: m.trainer
      ? { id: m.trainer.id, name: m.trainer.name, every: m.trainer.every, days: m.trainer.days, time: m.trainer.time, when: trainingText(m.trainer), by: m.trainer.by === "vendor" ? ("gym" as const) : ("customer" as const) }
      : null,
    canSetTrainer: m.status === "confirmed" && m.endDate >= dayOf(now) && Boolean(gym?.trainers.length || m.trainer),
    refund: m.cancellation ? { amount: m.cancellation.refund } : null,
    cancelledBy: by ? (by === "customer" ? ("customer" as const) : by === "staff" ? ("ruxstar" as const) : ("gym" as const)) : null,
    refunds: m.refunds.map((r) => ({ amount: r.amount, status: r.status, reason: r.reason, at: r.at.toISOString() })),
    reason: m.reason,
    payBy: m.status === "awaiting_payment" ? iso(m.holdUntil) : null,
    paymentPending: m.status === "awaiting_payment" && paymentPending(m.payment),
    createdAt: m.createdAt.toISOString(),
  };
}

const gymsOf = (db: Database, docs: GymMembershipDoc[]) =>
  db.gyms.find({ _id: { $in: docs.map((m) => m.gymId) } }, { projection: { name: 1, venue: 1, photos: { $slice: 1 }, status: 1, trainers: 1 } }).toArray() as Promise<Gym[]>;

/** Memberships as the customer sees them, with what cancelling gives back and whether it can be reviewed. */
export async function membershipViews(db: Database, docs: GymMembershipDoc[]): Promise<Membership[]> {
  if (!docs.length) return [];
  const now = new Date();
  const [gyms, reviews] = await Promise.all([gymsOf(db, docs), eligibility(db, docs.map((m) => gymReviewable(m, now.getTime())))]);
  return docs.map((m) => {
    const open = cancellable(m, now);
    return {
      ...membershipFields(m, gyms.find((g) => g._id.equals(m.gymId)), now),
      canCancel: m.status === "awaiting_payment" || open,
      refundIfCancelled: open ? refundOf(m, "customer") : null,
      canFreeze: canFreeze(m, now),
      invoices: invoiceRefs(m.invoices),
      ...reviews.get(m._id.toHexString()),
    } as Membership;
  });
}

/** Memberships as the gym's owner and team see them, with the member's phone. */
export async function deskMembershipViews(db: Database, docs: GymMembershipDoc[]): Promise<DeskMembership[]> {
  if (!docs.length) return [];
  const now = new Date();
  const today = dayOf(now);
  const [gyms, users, visits] = await Promise.all([
    gymsOf(db, docs),
    db.users.find({ _id: { $in: docs.map((m) => m.customerId) } }, { projection: { phone: 1 } }).toArray(),
    db.gymCheckins.find({ membershipId: { $in: docs.map((m) => m._id) }, day: today }, { projection: { membershipId: 1 } }).toArray(),
  ]);
  return docs.map((m) => {
    const phone = users.find((u) => u._id.equals(m.customerId))?.phone ?? m.offline?.phone ?? null;
    return {
      ...membershipFields(m, gyms.find((g) => g._id.equals(m.gymId)), now),
      customer: { id: m.customerId.toHexString(), name: m.customerName, phone: m.status === "awaiting_payment" ? null : phone },
      vendorShare: keptOf(m).vendor,
      canCancel: cancellable(m, now),
      checkedInToday: visits.some((v) => v.membershipId.equals(m._id)),
    };
  });
}
