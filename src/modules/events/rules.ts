import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Database, EventDoc, EventOrderDoc, EventRules, EventTicketDoc, LedgerEntryDoc } from "../../platform/db.js";
import { commissionOf, withCommission } from "../../platform/ledger.js";
import { appliedView } from "../coupons/coupons.js";
import { invoiceRefs } from "../invoices/views.js";
import { REVIEW_DAYS } from "../reviews/contracts.js";
import { openUntil, type Reviewable } from "../reviews/reviews.js";
import { institutionAccount } from "../social/institution-shares.js";
import { MAX_EVENT_DAYS, MAX_PER_ORDER, type EventCard, type EventHost, type TicketOrder } from "./contracts.js";
import { paymentPending } from "../payments/track.js";

export const DEFAULT_EVENT_RULES: EventRules = { refundHours: 24, waitlistHours: 2, maxTicketTypes: 5, maxQuestions: 3 };

export const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Seats wait this long for a payment before they go back on sale. */
export const PAY_WINDOW_MS = 20 * 60_000;
/** Cashfree takes up to ₹5,00,000 in one payment. */
export const MAX_ORDER_TOTAL = 5_00_000_00;
/** Ticket orders are numbered from here, so their numbers can't be mistaken for print orders'. */
const FIRST_ORDER_NO = 50_000_000;

export const nextEventOrderNo = async (db: Database, session?: import("mongodb").ClientSession) =>
  FIRST_ORDER_NO + (await db.nextNumber("event-order", session));

export async function eventSettings(db: Database): Promise<EventRules & { commissionBps: number; platformFee: number; live: boolean }> {
  const doc = await db.moduleSettings.findOne({ module: "events" }, { projection: { eventRules: 1, commissionBps: 1, platformFee: 1, live: 1 } });
  return { ...DEFAULT_EVENT_RULES, ...doc?.eventRules, commissionBps: doc?.commissionBps ?? 0, platformFee: doc?.platformFee ?? 0, live: Boolean(doc?.live) };
}

// Days, in India.

const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
/** YYYY-MM-DD in India. */
export const dayOf = (at: Date) => DAY_FORMAT.format(at);

/** The dates an event runs on in India, first to last. One entry a day on each. */
export function daysOf(event: Pick<EventDoc, "startsAt" | "endsAt">): string[] {
  const days: string[] = [];
  const last = dayOf(event.endsAt);
  for (let at = event.startsAt.getTime(); days.length <= MAX_EVENT_DAYS; at += DAY_MS) {
    const day = dayOf(new Date(at));
    if (days.at(-1) !== day) days.push(day);
    if (day >= last) break;
  }
  return days;
}

export const ended = (event: Pick<EventDoc, "endsAt">, now = Date.now()) => event.endsAt.getTime() <= now;

// Tickets.

const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
export const newCode = () => Array.from({ length: 6 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");

const signature = (key: Uint8Array, id: string) => createHmac("sha256", key).update(`ticket.${id}`).digest("base64url").slice(0, 22);
/** What a ticket's QR code holds. Signed, so it can't be made up from a ticket id. */
export const ticketQr = (key: Uint8Array, ticketId: ObjectId) => `RX1.${ticketId.toHexString()}.${signature(key, ticketId.toHexString())}`;
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The ticket a scanned QR code is for, or null when it isn't a Ruxstar ticket. */
export function readQr(key: Uint8Array, text: string): ObjectId | null {
  const match = /^RX1\.([0-9a-f]{24})\.([A-Za-z0-9_-]{22})$/.exec(text.trim());
  if (!match) return null;
  const expected = Buffer.from(signature(key, match[1]!));
  const given = Buffer.from(match[2]!);
  return given.length === expected.length && timingSafeEqual(given, expected) ? new ObjectId(match[1]) : null;
}

export const lastFour = (phone: string | null) => (phone ? `••${phone.slice(-4)}` : "");

// Who runs it.

export const isPublic = (event: Pick<EventDoc, "visibility">) => event.visibility !== "members";

export function hostView(event: Pick<EventDoc, "businessId" | "businessName" | "community">): EventHost {
  const c = event.community;
  if (c) {
    return {
      kind: "community",
      business: null,
      community: { id: c.id.toHexString(), name: c.name, slug: c.slug, kind: c.kind, institutionId: c.institutionId?.toHexString() ?? null },
    };
  }
  return { kind: "business", business: businessView(event), community: null };
}

export const businessView = (event: Pick<EventDoc, "businessId" | "businessName">) =>
  event.businessId ? { id: event.businessId.toHexString(), name: event.businessName } : null;

/** Who a coupon is checked against: a community has no coupons of its own, so only Ruxstar's work on its events. */
export const couponShop = (event: Pick<EventDoc, "businessId" | "businessName" | "community">) => ({ id: event.businessId ?? event.community!.id, name: event.businessName });

/**
 * The ids of those of `events` the person can't see: a community's whose community isn't live any more, and members-only
 * ones of communities they aren't in. Two reads for any number.
 */
export async function hiddenFrom(db: Database, events: Pick<EventDoc, "_id" | "community" | "visibility">[], userId: ObjectId | null): Promise<Set<string>> {
  const hosted = events.filter((e) => e.community);
  if (!hosted.length) return new Set();
  const ids = [...new Map(hosted.map((e) => [e.community!.id.toHexString(), e.community!.id])).values()];
  const membersOnly = hosted.filter((e) => !isPublic(e)).map((e) => e.community!.id);
  const [live, mine] = await Promise.all([
    db.communities.find({ _id: { $in: ids }, status: "live" }, { projection: { _id: 1 } }).toArray(),
    userId && membersOnly.length ? db.communityMembers.find({ userId, communityId: { $in: membersOnly } }, { projection: { communityId: 1 } }).toArray() : [],
  ]);
  return new Set(
    hosted
      .filter((e) => {
        const id = e.community!.id;
        return !live.some((c) => c._id.equals(id)) || (!isPublic(e) && !mine.some((m) => m.communityId.equals(id)));
      })
      .map((e) => e._id.toHexString()),
  );
}

/** Admins and posters run a community's events. */
export const managesCommunity = async (db: Database, communityId: ObjectId, userId: ObjectId | null) =>
  Boolean(userId && (await db.communityMembers.findOne({ communityId, userId, role: { $in: ["admin", "poster"] } }, { projection: { _id: 1 } })));

/** Audit scope: a business's events carry its id, a community's carry none. */
export const auditScope = (event: Pick<EventDoc, "businessId">) => ({ module: "events", ...(event.businessId ? { businessId: event.businessId } : {}) });

// Money.

/** Where the organiser's share goes: the business owner's account, or the institution behind a college community or club. */
function payeeAccount(order: EventOrderDoc) {
  if (order.community) {
    if (!order.community.institutionId) throw new Error(`Paid booking ${order._id.toHexString()} of a community without an institution`);
    return institutionAccount(order.community.institutionId);
  }
  return `vendor:${order.vendorId!.toHexString()}`;
}
const discountFrom = (order: Pick<EventOrderDoc, "price">, fundedBy: "ruxstar" | "vendor") =>
  order.price.coupon?.fundedBy === fundedBy ? (order.price.discount ?? 0) : 0;
/** The organiser's share: the tickets less its own coupon and Ruxstar's commission. */
export const vendorShare = (order: Pick<EventOrderDoc, "price">) => order.price.items - discountFrom(order, "vendor") - order.price.commission;
/** Ruxstar's commission and platform fee, less a Ruxstar coupon it pays for. */
const ruxstarShare = (order: Pick<EventOrderDoc, "price">) => order.price.commission + order.price.platformFee - discountFrom(order, "ruxstar");

type Row = [string, LedgerEntryDoc["bucket"], number];
/**
 * A paid order: the organiser's share and Ruxstar's commission and fee wait in pending until the event ends. A refund before
 * then takes all of it back out; nothing is refunded after the release.
 */
export function eventLedger(kind: "payment" | "release" | "refund", order: EventOrderDoc, at: Date): LedgerEntryDoc[] {
  const shop = vendorShare(order);
  const ruxstar = ruxstarShare(order);
  const payee = payeeAccount(order);
  const rows: Row[] =
    kind === "payment"
      ? [
          [payee, "pending", shop],
          ["ruxstar", "pending", ruxstar],
          ["gateway", "withdrawable", -order.price.total],
        ]
      : kind === "release"
        ? [
            [payee, "pending", -shop],
            [payee, "withdrawable", shop],
            ["ruxstar", "pending", -ruxstar],
            ["ruxstar", "withdrawable", ruxstar],
          ]
        : [
            [payee, "pending", -shop],
            ["ruxstar", "pending", -ruxstar],
            ["gateway", "withdrawable", shop + ruxstar],
          ];
  const entries = rows
    .filter(([, , paise]) => paise !== 0)
    .map(([accountId, bucket, signedPaise]) => ({
      txnId: `${kind}:${order._id.toHexString()}`,
      kind,
      accountId,
      bucket,
      signedPaise,
      source: { type: "event_order" as const, id: order._id },
      at,
    }));
  return kind === "release" ? withCommission(entries, commissionOf(ruxstar, order.price.platformFee)) : entries;
}

/** Customers cancel for a full refund until then; null when they can't. */
export function cancelUntil(event: Pick<EventDoc, "refunds" | "startsAt">, rules: Pick<EventRules, "refundHours">): Date | null {
  if (event.refunds === "none") return null;
  return new Date(event.startsAt.getTime() - rules.refundHours * HOUR_MS);
}

// Views.

const photoOf = (event: EventDoc, businessPhoto?: EventCard["photo"]) =>
  event.photo ? { url: event.photo.url, width: event.photo.width, height: event.photo.height } : (businessPhoto ?? null);

export function eventCard(event: EventDoc, businessPhoto?: EventCard["photo"]): EventCard {
  const prices = event.tiers.map((t) => t.price);
  return {
    id: event._id.toHexString(),
    title: event.title,
    kind: event.kind,
    business: businessView(event),
    host: hostView(event),
    visibility: isPublic(event) ? "public" : "members",
    photo: photoOf(event, businessPhoto),
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt.toISOString(),
    city: event.venue?.city ?? null,
    venueName: event.venue?.name ?? (event.online ? "Online" : null),
    online: Boolean(event.online),
    team: Boolean(event.team),
    priceFrom: prices.length ? Math.min(...prices) : 0,
    free: prices.every((p) => p === 0),
    soldOut: event.tiers.every((t) => t.left <= 0),
    left: event.tiers.reduce((sum, t) => sum + Math.max(0, t.left), 0),
  };
}

/**
 * A booking opens for a review once one of its tickets is checked in, or once the event has ended, and stays open for 30 days
 * after the end. Only confirmed bookings of events that weren't cancelled, and only a business's: reviews rate businesses.
 */
export function eventReviewable(order: EventOrderDoc, event: Pick<EventDoc, "endsAt" | "status"> | null, checkedIn: boolean, now = Date.now()): Reviewable {
  const endsAt = event?.endsAt ?? order.endsAt;
  const over = endsAt.getTime() <= now;
  const byCommunity = Boolean(order.community);
  const open = !byCommunity && order.status === "confirmed" && event?.status !== "cancelled" && (over || checkedIn);
  const until = open ? openUntil(endsAt, now) : null;
  return {
    module: "events",
    orderType: "event_order",
    orderId: order._id,
    orderNo: order.orderNo,
    // A community's booking never opens, so these stand-ins are never written to a review.
    businessId: order.businessId ?? order.community!.id,
    businessName: order.businessName,
    vendorId: order.vendorId ?? order.customerId,
    customerId: order.customerId,
    label: order.eventTitle,
    listing: { type: "event", id: order.eventId },
    until,
    closed: byCommunity
      ? "Community events aren't reviewed."
      : order.status !== "confirmed"
        ? "Only confirmed bookings can be reviewed."
        : event?.status === "cancelled"
          ? "This event was cancelled, so it can't be reviewed."
          : open
            ? `Reviews close ${REVIEW_DAYS} days after the event.`
            : "You can review the event once you're checked in or it has ended.",
  };
}

export function ticketOrderView(
  order: EventOrderDoc,
  event: EventDoc | null,
  tickets: EventTicketDoc[],
  ctx: {
    key: Uint8Array;
    rules: Pick<EventRules, "refundHours">;
    now?: number;
    review?: { canReview: boolean; reviewUntil: string | null };
    people?: Map<string, { name: string; username: string | null }>;
    /** The buyer's name, for someone a ticket was shared with. `tickets` are theirs only. */
    sharedBy?: string;
  },
): TicketOrder {
  const now = ctx.now ?? Date.now();
  const until = event ? cancelUntil(event, ctx.rules) : null;
  const confirmed = order.status === "confirmed";
  const canCancel =
    (order.status === "awaiting_payment" || (confirmed && !!until && until.getTime() > now)) && event?.status === "live";
  return {
    id: order._id.toHexString(),
    orderNo: order.orderNo,
    status: order.status,
    event: {
      id: order.eventId.toHexString(),
      title: order.eventTitle,
      startsAt: (event?.startsAt ?? order.startsAt).toISOString(),
      endsAt: (event?.endsAt ?? order.endsAt).toISOString(),
      venueName: event?.venue?.name ?? null,
      address: event?.venue?.address ?? null,
      city: event?.venue?.city ?? null,
      online: Boolean(event?.online),
      onlineLink: confirmed ? (event?.online?.link ?? null) : null,
      photo: event ? photoOf(event) : null,
      cancelled: event?.status === "cancelled",
    },
    business: businessView(order),
    host: hostView(event ?? { businessId: order.businessId, businessName: order.businessName, community: null }),
    lines: order.lines,
    team: order.team?.name ?? null,
    price: { items: order.price.items, platformFee: order.price.platformFee, total: order.price.total, discount: order.price.discount ?? 0 },
    coupon: appliedView(order.price.coupon),
    refund: order.refund ? { amount: order.refund.amount, status: order.refund.status, reason: order.refund.reason } : null,
    reason: order.reason,
    canCancel,
    cancelUntil: confirmed && until ? until.toISOString() : null,
    payBy: order.status === "awaiting_payment" ? (order.holdUntil?.toISOString() ?? null) : null,
    paymentPending: order.status === "awaiting_payment" && paymentPending(order.payment),
    tickets: tickets.map((t) => ({
      id: t._id.toHexString(),
      name: t.holder.name,
      phone: t.holder.phone,
      tier: t.tierName,
      team: t.team,
      code: t.code,
      qr: t.status === "valid" && !event?.online ? ticketQr(ctx.key, t._id) : null,
      status: t.status,
      checkedInAt: t.checkIns.at(-1)?.at.toISOString() ?? null,
      sharedWith: (t.shared && ctx.people?.get(t.shared.userId.toHexString())) ?? null,
    })),
    sharedBy: ctx.sharedBy ?? null,
    invoices: invoiceRefs(order.invoices),
    ...ctx.review,
    ...(ctx.sharedBy === undefined
      ? {}
      : {
          lines: order.lines.flatMap((l) => {
            const quantity = tickets.filter((t) => t.tierId === l.tierId).length;
            return quantity ? [{ ...l, quantity, unitPrice: 0 }] : [];
          }),
          price: { items: 0, platformFee: 0, total: 0, discount: 0 },
          coupon: null,
          refund: null,
          reason: null,
          canCancel: false,
          cancelUntil: null,
          invoices: [],
          canReview: false,
          reviewUntil: null,
        }),
    createdAt: order.createdAt.toISOString(),
  };
}

export { MAX_PER_ORDER };
