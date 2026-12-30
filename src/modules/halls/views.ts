import type { WithId } from "mongodb";
import type { BusinessPhoto, Database, HallAddOn, HallBookingDoc, HallDepositDoc, HallDoc, HallPackage, HallVenueDoc, HallVisitDoc } from "../../platform/db.js";
import { appliedView } from "../coupons/coupons.js";
import { invoiceRefs } from "../invoices/views.js";
import { REVIEW_DAYS } from "../reviews/contracts.js";
import { eligibility, openUntil, type Reviewable } from "../reviews/reviews.js";
import type { AddOnView, Booking, DeskBooking, HallView, PackageView, VendorVenue, VenueCard, VenueDetail, Visit } from "./contracts.js";
import { rupees } from "../pod/orders.js";
import { balancePaid, cancellable, claimable, dueOf, overdue } from "./orders.js";
import { extrasText, keptOf, refundPercent, refundRuleOf, refundText, termsOf, termsText, type HallsSettings } from "./rules.js";
import { clocksOf, momentOf, SESSION_NAMES, SESSIONS } from "./sessions.js";
import { paymentPending } from "../payments/track.js";

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;
export const photoView = (p: BusinessPhoto) => ({ id: p.id, url: p.url, width: p.width, height: p.height });
const liveOrPaused = (status: string) => (status === "live" ? ("live" as const) : ("paused" as const));
const byOrder = <T extends { order: number }>(items: T[]) => [...items].sort((a, b) => a.order - b.order);

export const hallView = (h: WithId<HallDoc>): HallView => ({
  id: h._id.toHexString(),
  name: h.name,
  description: h.description,
  photos: h.photos.map(photoView),
  seated: h.seated,
  floating: h.floating,
  sessions: SESSIONS.flatMap((name) => {
    const s = h.sessions.find((x) => x.session === name);
    return s ? [{ session: s.session, name: SESSION_NAMES[s.session], start: s.start, end: s.end, price: s.price, weekendPrice: s.weekendPrice }] : [];
  }),
  status: liveOrPaused(h.status),
});

export const packageView = (p: HallPackage): PackageView => ({
  id: p.id.toHexString(),
  kind: p.kind,
  name: p.name,
  food: p.food,
  platePrice: p.platePrice,
  minPlates: p.minPlates,
  menu: p.menu,
  status: p.status,
  services: (p.services ?? []).map((s) => ({ ...s, id: s.id.toHexString() })),
});

export const addOnView = (a: HallAddOn): AddOnView => ({ id: a.id.toHexString(), name: a.name, description: a.description, price: a.price, status: a.status });

/** A hall is bookable live with a priced session. */
export const bookableHall = (h: Pick<HallDoc, "status" | "sessions">) => h.status === "live" && h.sessions.length > 0;

export function venueCard(venue: WithId<HallVenueDoc>, halls: number): VenueCard {
  return {
    id: venue._id.toHexString(),
    name: venue.name,
    business: { id: venue.businessId.toHexString(), name: venue.businessName },
    city: venue.venue.city,
    address: venue.venue.address,
    photo: venue.photos[0] ? photoView(venue.photos[0]) : null,
    amenities: venue.amenities,
    capacity: venue.capacity,
    priceFrom: venue.priceFrom,
    halls,
  };
}

/** Cards for venues, with their bookable halls counted in one read. */
export async function venueCards(db: Database, venues: WithId<HallVenueDoc>[]): Promise<VenueCard[]> {
  if (!venues.length) return [];
  const rows = await db.halls
    .aggregate<{ _id: HallVenueDoc["_id"]; n: number }>([
      { $match: { venueId: { $in: venues.map((v) => v._id) }, status: "live", "sessions.0": { $exists: true } } },
      { $group: { _id: "$venueId", n: { $sum: 1 } } },
    ])
    .toArray();
  return venues.map((v) => venueCard(v, rows.find((r) => r._id.equals(v._id))?.n ?? 0));
}

/** A venue's halls that aren't removed, in its order. */
export const hallsOf = (db: Database, venueId: HallVenueDoc["_id"]) => db.halls.find({ venueId, status: { $ne: "removed" } }).sort({ order: 1, _id: 1 }).toArray();

/** What a venue still needs before it can be published. */
export function missingOf(venue: HallVenueDoc, halls: HallDoc[], businessLive: boolean): string[] {
  const missing: string[] = [];
  if (!businessLive) missing.push("Publish the business first");
  if (!venue.photos.length) missing.push("Add at least one photo");
  if (!halls.some((h) => h.status === "live")) missing.push("Add a hall that's taking bookings");
  else if (!halls.some(bookableHall)) missing.push("Price at least one session of a hall");
  return missing;
}

/** The venue as customers see it; `whyNot` says why it can't be booked, null when it can. */
export function venueDetail(venue: WithId<HallVenueDoc>, halls: WithId<HallDoc>[], settings: HallsSettings, whyNot: string | null): VenueDetail {
  const terms = termsOf(venue, settings);
  const refunds = refundRuleOf(venue.refunds, settings);
  return {
    ...venueCard(venue, halls.filter(bookableHall).length),
    description: venue.description,
    venue: venue.venue,
    photos: venue.photos.map(photoView),
    hallList: halls.filter((h) => h.status !== "removed").map(hallView),
    packages: byOrder(venue.packages).map(packageView),
    addOns: byOrder(venue.addOns).map(addOnView),
    terms: { ...terms, text: termsText(terms) + extrasText(venue, rupees) },
    charges: { electricity: venue.charges?.electricity ?? null, cleaning: venue.charges?.cleaning ?? null },
    deposit: venue.deposit ?? null,
    refunds,
    refundRule: refundText(refunds),
    platformFee: settings.platformFee,
    status: venue.status,
    canBook: whyNot === null,
    whyNot,
  };
}

export async function vendorVenueView(db: Database, venue: WithId<HallVenueDoc>, settings: HallsSettings, whyNot: string | null = null): Promise<VendorVenue> {
  const [halls, business, upcoming] = await Promise.all([
    hallsOf(db, venue._id),
    db.businesses.findOne({ _id: venue.businessId }, { projection: { status: 1 } }),
    db.hallBookings.countDocuments({ venueId: venue._id, status: "confirmed", endAt: { $gt: new Date() } }),
  ]);
  return {
    ...venueDetail(
      venue,
      halls,
      settings,
      whyNot ?? (venue.status === "live" ? "This is your venue." : venue.status === "removed" ? "Ruxstar took this venue down." : "This is your draft. Publish it to take bookings."),
    ),
    canBook: false,
    publishedAt: iso(venue.publishedAt),
    removal: venue.removal ? { reason: venue.removal.reason, at: venue.removal.at.toISOString() } : null,
    missing: venue.status === "draft" ? missingOf(venue, halls, business?.status === "live") : [],
    upcoming,
  };
}

/** A hall booking opens for a review once the event ends, and stays open until 30 days after. Paid bookings that weren't cancelled only. */
export function hallReviewable(b: HallBookingDoc, now = Date.now()): Reviewable {
  const open = b.status === "confirmed" && b.endAt.getTime() <= now;
  return {
    module: "halls",
    orderType: "hall_booking",
    orderId: b._id,
    orderNo: b.orderNo,
    businessId: b.businessId,
    businessName: b.businessName,
    vendorId: b.vendorId,
    customerId: b.customerId,
    label: `${b.hallName} at ${b.venueName}`,
    listing: { type: "venue", id: b.venueId },
    until: open ? openUntil(b.endAt, now) : null,
    closed:
      b.status !== "confirmed"
        ? "Only paid bookings that weren't cancelled can be reviewed."
        : open
          ? `Reviews close ${REVIEW_DAYS} days after your event.`
          : "You can review it once your event is over.",
  };
}

export const depositView = (d: HallDepositDoc) => ({
  amount: d.amount,
  state: d.state,
  paidAt: iso(d.paidAt),
  returnAt: iso(d.returnAt),
  claim: d.claim ? { amount: d.claim.amount, reason: d.claim.reason, at: d.claim.at.toISOString() } : null,
  kept: d.kept,
  note: d.note,
});

type Venue = Pick<HallVenueDoc, "_id" | "name" | "venue" | "photos" | "status">;

function bookingFields(b: HallBookingDoc, venue: Venue | undefined, now: Date) {
  const by = b.cancellation?.by;
  const { start, end } = clocksOf(b);
  return {
    id: b._id.toHexString(),
    orderNo: b.orderNo,
    status: b.status,
    venue: {
      id: b.venueId.toHexString(),
      name: venue?.name ?? b.venueName,
      address: venue?.venue.address ?? "",
      city: venue?.venue.city ?? "",
      point: venue?.venue.point ?? null,
      photo: venue?.photos[0] ? photoView(venue.photos[0]) : null,
      removed: venue?.status === "removed",
    },
    hall: { id: b.hallId.toHexString(), name: b.hallName },
    business: { id: b.businessId.toHexString(), name: b.businessName },
    date: b.day,
    session: b.session,
    start,
    end,
    startAt: b.startAt.toISOString(),
    endAt: b.endAt.toISOString(),
    guests: b.guests,
    package: b.package ? { ...b.package, id: b.package.id.toHexString() } : null,
    addOns: b.addOns.map((a) => ({ id: a.id.toHexString(), name: a.name, price: a.price })),
    services: (b.services ?? []).map((s) => ({ ...s, id: s.id.toHexString() })),
    charges: b.charges ?? [],
    // Cancelled before it was paid, there is nothing to say about it.
    deposit: b.deposit && (b.deposit.paidAt || b.status !== "cancelled") ? depositView(b.deposit) : null,
    note: b.note,
    price: {
      hall: b.price.hall,
      catering: b.price.catering,
      addOns: b.price.addOns,
      services: b.price.services ?? 0,
      charges: b.price.charges ?? 0,
      items: b.price.items,
      discount: b.price.discount ?? 0,
      platformFee: b.price.platformFee,
      total: b.price.total,
    },
    coupon: appliedView(b.price.coupon),
    payment: { advance: b.advance, balance: b.balance, paid: b.paid, due: dueOf(b), balanceDueAt: iso(b.balanceDueAt), overdue: overdue(b, now) },
    payments: b.payments.map((p) => ({ kind: p.kind, amount: p.amount, paidAt: iso(p.paidAt) })),
    refundRule: refundText(b.refundRule),
    refund: b.cancellation ? { percent: b.cancellation.percent, amount: b.cancellation.refund } : null,
    cancelledBy: by ? (by === "customer" ? ("customer" as const) : by === "staff" ? ("ruxstar" as const) : ("venue" as const)) : null,
    unpaidBalance: b.cancellation?.unpaidBalance ?? false,
    refunds: b.refunds.map((r) => ({ amount: r.amount, status: r.status, reason: r.reason, at: r.at.toISOString() })),
    reason: b.reason,
    payBy: b.status === "awaiting_payment" ? iso(b.holdUntil) : null,
    paymentPending: b.payments.some(paymentPending) && b.status !== "cancelled",
    createdAt: b.createdAt.toISOString(),
  };
}

async function venuesOf(db: Database, bookings: HallBookingDoc[]) {
  const venues = await db.hallVenues
    .find({ _id: { $in: bookings.map((b) => b.venueId) } }, { projection: { name: 1, venue: 1, photos: { $slice: 1 }, status: 1 } })
    .toArray();
  return (b: HallBookingDoc) => venues.find((v) => v._id.equals(b.venueId)) as Venue | undefined;
}

/** Bookings as the customer sees them, with what cancelling gives back and whether it can be reviewed. */
export async function bookingViews(db: Database, bookings: HallBookingDoc[]): Promise<Booking[]> {
  if (!bookings.length) return [];
  const now = new Date();
  const [venue, reviews] = await Promise.all([venuesOf(db, bookings), eligibility(db, bookings.map((b) => hallReviewable(b, now.getTime())))]);
  return bookings.map((b) => {
    const open = cancellable(b, "customer", now);
    const percent = refundPercent(b.refundRule, b.startAt, now);
    return {
      ...bookingFields(b, venue(b), now),
      canCancel: b.status === "awaiting_payment" || open,
      canPayBalance: dueOf(b) > 0 && b.startAt > now,
      refundIfCancelled: open ? { percent, amount: Math.round((b.paid * percent) / 100) } : null,
      invoices: invoiceRefs(b.invoices),
      ...reviews.get(b._id.toHexString()),
    } as Booking;
  });
}

/** Bookings as the venue's owner and team see them, with the customer's phone once the advance is paid. */
export async function deskBookingViews(db: Database, bookings: HallBookingDoc[]): Promise<DeskBooking[]> {
  if (!bookings.length) return [];
  const now = new Date();
  const [venue, users] = await Promise.all([venuesOf(db, bookings), db.users.find({ _id: { $in: bookings.map((b) => b.customerId) } }, { projection: { phone: 1 } }).toArray()]);
  return bookings.map((b) => {
    const phone = users.find((u) => u._id.equals(b.customerId))?.phone ?? null;
    return {
      ...bookingFields(b, venue(b), now),
      customer: { name: b.customerName, phone: b.paid > 0 ? phone : null },
      vendorShare: keptOf(b).vendor,
      canCancel: cancellable(b, "vendor", now),
      canClaimDeposit: claimable(b, now),
      canCancelUnpaid: overdue(b, now) && !balancePaid(b),
    };
  });
}

export function visitView(v: WithId<HallVisitDoc>, now = new Date()): Visit {
  return {
    id: v._id.toHexString(),
    venue: { id: v.venueId.toHexString(), name: v.venueName },
    customer: { name: v.customerName, phone: v.phone },
    message: v.message,
    asked: { date: v.asked.day, from: v.asked.from, to: v.asked.to },
    date: v.day,
    from: v.from,
    to: v.to,
    status: v.status,
    note: v.note,
    canCancel: Boolean(v.open) && visitEnd(v) > now,
    decidedAt: iso(v.decidedAt),
    createdAt: v.createdAt.toISOString(),
  };
}

/** When a visit's time window ends. */
export const visitEnd = (v: Pick<HallVisitDoc, "day" | "to">) => momentOf(v.day, v.to);
