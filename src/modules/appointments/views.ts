import type { WithId } from "mongodb";
import type { ApptBookingDoc, ApptPlaceDoc, ApptServiceDoc, ApptStaffDoc, BusinessPhoto, Database } from "../../platform/db.js";
import { appliedView } from "../coupons/coupons.js";
import { invoiceRefs } from "../invoices/views.js";
import { REVIEW_DAYS } from "../reviews/contracts.js";
import { eligibility, openUntil, type Reviewable } from "../reviews/reviews.js";
import type { Booking, DeskBooking, PlaceCard, ServiceView, StaffView, VendorPlace } from "./contracts.js";
import { cancellable } from "./orders.js";
import { categoriesOf, changeOf, changeText, keptOf, refundPercent, refundText, WORDS, type ApptSettings } from "./rules.js";
import { paymentPending } from "../payments/track.js";

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;
export const photoView = (p: BusinessPhoto) => ({ id: p.id, url: p.url, width: p.width, height: p.height });
const liveOrPaused = (status: string) => (status === "live" ? ("live" as const) : ("paused" as const));

export const serviceView = (s: WithId<ApptServiceDoc>): ServiceView => ({
  id: s._id.toHexString(),
  name: s.name,
  description: s.description,
  category: categoriesOf(s.module, [s.category])[0]!,
  minutes: s.minutes,
  price: s.price,
  staffIds: s.staffIds.map((id) => id.toHexString()),
  status: liveOrPaused(s.status),
});

export const staffView = (p: WithId<ApptStaffDoc>): StaffView => ({
  id: p._id.toHexString(),
  name: p.name,
  title: p.title,
  about: p.about,
  hours: p.hours,
  seats: p.seats ?? 1,
  status: liveOrPaused(p.status),
});

export function placeCard(place: WithId<ApptPlaceDoc>, counts: { services: number; staff: number }): PlaceCard {
  return {
    id: place._id.toHexString(),
    module: place.module,
    name: place.name,
    business: { id: place.businessId.toHexString(), name: place.businessName },
    city: place.venue.city,
    address: place.venue.address,
    photo: place.photos[0] ? photoView(place.photos[0]) : null,
    categories: categoriesOf(place.module, place.categories),
    amenities: place.amenities,
    audience: place.audience,
    priceFrom: place.priceFrom,
    services: counts.services,
    staff: counts.staff,
  };
}

/** Cards for places, with their bookable services and staff counted in two reads. */
export async function placeCards(db: Database, places: WithId<ApptPlaceDoc>[]): Promise<PlaceCard[]> {
  if (!places.length) return [];
  const ids = places.map((p) => p._id);
  const group = [{ $group: { _id: "$placeId", n: { $sum: 1 } } }];
  const [services, staff] = await Promise.all([
    db.apptServices.aggregate<{ _id: ApptPlaceDoc["_id"]; n: number }>([{ $match: { placeId: { $in: ids }, status: "live" } }, ...group]).toArray(),
    db.apptStaff.aggregate<{ _id: ApptPlaceDoc["_id"]; n: number }>([{ $match: { placeId: { $in: ids }, status: "live" } }, ...group]).toArray(),
  ]);
  const n = (rows: { _id: ApptPlaceDoc["_id"]; n: number }[], p: WithId<ApptPlaceDoc>) => rows.find((r) => r._id.equals(p._id))?.n ?? 0;
  return places.map((p) => placeCard(p, { services: n(services, p), staff: n(staff, p) }));
}

/** A place's services and staff that aren't removed, in its order. */
export async function catalogOf(db: Database, placeId: ApptPlaceDoc["_id"]) {
  const [services, staff] = await Promise.all([
    db.apptServices.find({ placeId, status: { $ne: "removed" } }).sort({ order: 1, _id: 1 }).toArray(),
    db.apptStaff.find({ placeId, status: { $ne: "removed" } }).sort({ order: 1, _id: 1 }).toArray(),
  ]);
  return { services, staff };
}

/** What a place still needs before it can be published. */
export function missingOf(place: ApptPlaceDoc, services: ApptServiceDoc[], staff: ApptStaffDoc[], businessLive: boolean): string[] {
  const words = WORDS[place.module];
  const missing: string[] = [];
  if (!businessLive) missing.push("Publish the business first");
  if (!place.photos.length) missing.push("Add at least one photo");
  if (!place.hours.length) missing.push("Set opening hours");
  if (place.module === "clinic" && !place.registration) missing.push("Add the clinic's registration number");
  const liveStaff = staff.filter((p) => p.status === "live");
  if (!liveStaff.length) missing.push(`Add a ${words.staff} who's taking bookings`);
  else if (!liveStaff.some((p) => p.hours.length)) missing.push(`Set a ${words.staff}'s working hours`);
  if (!services.some((s) => s.status === "live")) missing.push(`Add a ${words.service} that's taking bookings`);
  return missing;
}

export async function vendorPlaceView(db: Database, place: WithId<ApptPlaceDoc>, settings: ApptSettings, whyNot: string | null = null): Promise<VendorPlace> {
  const [{ services, staff }, business, upcoming] = await Promise.all([
    catalogOf(db, place._id),
    db.businesses.findOne({ _id: place.businessId }, { projection: { status: 1 } }),
    db.apptBookings.countDocuments({ placeId: place._id, status: "confirmed", endAt: { $gt: new Date() } }),
  ]);
  const words = WORDS[place.module];
  const refunds = { fullHours: place.refunds.fullHours, halfHours: place.refunds.halfHours, halfPercent: settings.halfPercent };
  return {
    ...placeCard(place, { services: services.filter((s) => s.status === "live").length, staff: staff.filter((p) => p.status === "live").length }),
    description: place.description,
    venue: place.venue,
    photos: place.photos.map(photoView),
    hours: place.hours,
    bufferMinutes: place.bufferMinutes,
    registration: place.registration,
    serviceList: services.map(serviceView),
    staffList: staff.map(staffView),
    refunds,
    refundRule: refundText(refunds, place.module),
    changeHours: place.changeHours ?? null,
    changeRule: changeText(place.changeHours),
    platformFee: settings.platformFee,
    status: place.status,
    canBook: false,
    whyNot:
      whyNot ??
      (place.status === "live" ? `This is your ${words.place}.` : place.status === "removed" ? `Ruxstar took this ${words.place} down.` : "This is your draft. Publish it to take bookings."),
    publishedAt: iso(place.publishedAt),
    removal: place.removal ? { reason: place.removal.reason, at: place.removal.at.toISOString() } : null,
    missing: place.status === "draft" ? missingOf(place, services, staff, business?.status === "live") : [],
    upcoming,
  };
}

/**
 * An appointment opens for a review once it ends or the place marks the customer arrived, and stays open until 30 days
 * after it. Paid appointments that weren't cancelled only.
 */
export function apptReviewable(b: ApptBookingDoc, now = Date.now()): Reviewable {
  const done = b.endAt.getTime() <= now || b.arrival?.status === "arrived";
  const open = b.status === "confirmed" && done && b.arrival?.status !== "no_show";
  return {
    module: b.module,
    orderType: b.module === "salon" ? "salon_booking" : "clinic_booking",
    orderId: b._id,
    orderNo: b.orderNo,
    businessId: b.businessId,
    businessName: b.businessName,
    vendorId: b.vendorId,
    customerId: b.customerId,
    label: `${b.services.map((s) => s.name).join(", ")} with ${b.staffName}`,
    listing: { type: "place", id: b.placeId },
    until: open ? openUntil(b.endAt, now) : null,
    closed:
      b.status !== "confirmed"
        ? "Only paid appointments that weren't cancelled can be reviewed."
        : b.arrival?.status === "no_show"
          ? `The ${WORDS[b.module].place} marked this a no-show.`
          : open
            ? `Reviews close ${REVIEW_DAYS} days after your appointment.`
            : "You can review it once your appointment is done.",
  };
}

type Place = Pick<ApptPlaceDoc, "_id" | "name" | "venue" | "photos" | "status">;

function bookingFields(b: ApptBookingDoc, place: Place | undefined, staff: Pick<ApptStaffDoc, "_id" | "title"> | undefined) {
  const by = b.cancellation?.by;
  return {
    id: b._id.toHexString(),
    orderNo: b.orderNo,
    module: b.module,
    status: b.status,
    place: {
      id: b.placeId.toHexString(),
      name: place?.name ?? b.placeName,
      address: place?.venue.address ?? "",
      city: place?.venue.city ?? "",
      point: place?.venue.point ?? null,
      photo: place?.photos[0] ? photoView(place.photos[0]) : null,
      removed: place?.status === "removed",
    },
    staff: { id: b.staffId.toHexString(), name: b.staffName, title: staff?.title ?? null },
    anyStaff: b.anyStaff,
    business: { id: b.businessId.toHexString(), name: b.businessName },
    services: b.services.map((s) => ({ id: s.id.toHexString(), name: s.name, category: categoriesOf(b.module, [s.category])[0]!, minutes: s.minutes, price: s.price })),
    minutes: b.minutes,
    startAt: b.startAt.toISOString(),
    endAt: b.endAt.toISOString(),
    note: b.note,
    patient: b.patient,
    price: { items: b.price.items, discount: b.price.discount ?? 0, platformFee: b.price.platformFee, total: b.price.total },
    coupon: appliedView(b.price.coupon),
    refundRule: refundText(b.refundRule, b.module),
    refund: b.cancellation ? { percent: b.cancellation.percent, amount: b.cancellation.refund } : null,
    cancelledBy: by ? (by === "customer" ? ("customer" as const) : by === "staff" ? ("ruxstar" as const) : ("place" as const)) : null,
    refunds: b.refunds.map((r) => ({ amount: r.amount, status: r.status, reason: r.reason, at: r.at.toISOString() })),
    arrival: b.arrival?.status ?? null,
    reason: b.reason,
    payBy: b.status === "awaiting_payment" ? iso(b.holdUntil) : null,
    paymentPending: b.status === "awaiting_payment" && paymentPending(b.payment),
    movedFrom: iso(b.moved?.from),
    createdAt: b.createdAt.toISOString(),
  };
}

async function contextOf(db: Database, bookings: ApptBookingDoc[]) {
  const [places, staff] = await Promise.all([
    db.apptPlaces.find({ _id: { $in: bookings.map((b) => b.placeId) } }, { projection: { name: 1, venue: 1, photos: { $slice: 1 }, status: 1 } }).toArray(),
    db.apptStaff.find({ _id: { $in: bookings.map((b) => b.staffId) } }, { projection: { title: 1 } }).toArray(),
  ]);
  return {
    place: (b: ApptBookingDoc) => places.find((p) => p._id.equals(b.placeId)) as Place | undefined,
    staff: (b: ApptBookingDoc) => staff.find((p) => p._id.equals(b.staffId)),
  };
}

/** Appointments as the customer sees them, with what cancelling gives back and whether it can be reviewed. */
export async function bookingViews(db: Database, bookings: ApptBookingDoc[]): Promise<Booking[]> {
  if (!bookings.length) return [];
  const now = new Date();
  const [ctx, reviews] = await Promise.all([contextOf(db, bookings), eligibility(db, bookings.map((b) => apptReviewable(b, now.getTime())))]);
  return bookings.map((b) => {
    const open = cancellable(b, "customer", now);
    const percent = refundPercent(b.refundRule, b.startAt, now);
    const change = changeOf(b, now);
    return {
      ...bookingFields(b, ctx.place(b), ctx.staff(b)),
      change: { ...change, until: iso(change.until) },
      canCancel: b.status === "awaiting_payment" || open,
      refundIfCancelled: open ? { percent, amount: Math.round((b.price.total * percent) / 100) } : null,
      invoices: invoiceRefs(b.invoices),
      ...reviews.get(b._id.toHexString()),
    } as Booking;
  });
}

/** Appointments as the place's owner and team see them, with the customer's phone. */
export async function deskBookingViews(db: Database, bookings: ApptBookingDoc[]): Promise<DeskBooking[]> {
  if (!bookings.length) return [];
  const now = new Date();
  const [ctx, users] = await Promise.all([contextOf(db, bookings), db.users.find({ _id: { $in: bookings.map((b) => b.customerId) } }, { projection: { phone: 1 } }).toArray()]);
  return bookings.map((b) => {
    const phone = users.find((u) => u._id.equals(b.customerId))?.phone ?? null;
    return {
      ...bookingFields(b, ctx.place(b), ctx.staff(b)),
      customer: { name: b.customerName, phone: b.status === "awaiting_payment" ? null : phone },
      vendorShare: keptOf(b).vendor,
      canCancel: cancellable(b, "vendor", now),
    };
  });
}
