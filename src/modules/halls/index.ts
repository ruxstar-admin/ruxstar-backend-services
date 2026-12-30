import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { publicCache, requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { Database, HallBookingDoc, HallVenueDoc, HallVisitDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { findPage } from "../../platform/pagination.js";
import { addDays, dayOf } from "../coaching/rules.js";
import { checkCode, offersFor } from "../coupons/coupons.js";
import { safeReturn } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { ratingOf } from "../reviews/reviews.js";
import { reviewRoutes } from "../reviews/routes.js";
import { hallCheckoutUrl } from "./checkout.js";
import {
  BookBody,
  BookingList,
  BookingOne,
  Calendar,
  CalendarQuery,
  CancelBody,
  CheckoutLinkOne,
  IdParams,
  MyBookingsQuery,
  MyVisitsQuery,
  OffersBody,
  OffersOne,
  PayBody,
  PlacedBooking,
  RulesOne,
  VenueList,
  VenueOne,
  VenuesQuery,
  VisitBody,
  VisitList,
  VisitOne,
} from "./contracts.js";
import hallsDesk from "./desk.js";
import { cancelHall, freshHalls, payBalance, placeBooking, quote, syncHallPayment } from "./orders.js";
import { hallsSettings } from "./rules.js";
import { daysOf, HALVES, priceOn, standing, timesOf } from "./sessions.js";
import { cancelVisit, requestVisit } from "./visits.js";
import { bookableHall, bookingViews, hallReviewable, hallsOf, venueCards, venueDetail, visitView } from "./views.js";
import { assertNotPending } from "../payments/track.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Record<string, string[]>[] = [{}, { bearer: [] }, { cookie: [] }];
const tags = ["halls"];
/** Pages of venues read for one answer when filters drop some, so a narrow date can't cost a scan of every venue. */
const MAX_ROUNDS = 5;

/** A venue's page is public while it's live and its business isn't suspended; drafts and Ruxstar's take-downs aren't. */
async function publicVenue(db: Database, id: ObjectId): Promise<boolean> {
  const venue = await db.hallVenues.findOne({ _id: id }, { projection: { status: 1, businessId: 1 } });
  if (!venue || venue.status !== "live") return false;
  return !(await db.businesses.findOne({ _id: venue.businessId, suspension: { $exists: true } }, { projection: { _id: 1 } }));
}

/**
 * Function halls and banquets for customers at /v1/halls: finding venues, a hall's free dates, booking with an advance and
 * paying the balance, site visits, their bookings. The venue's own work is under /desk.
 */
const halls: FastifyPluginAsyncTypebox = async (app) => {
  await app.register(hallsDesk, { prefix: "/desk" });
  await app.register(
    reviewRoutes({
      module: "halls",
      tag: "halls",
      noun: "booking",
      rule: "Once the event is over, until 30 days after it; paid bookings that weren't cancelled.",
      order: async (_app, db, userId, id) => {
        const booking = await db.hallBookings.findOne({ _id: new ObjectId(id), customerId: userId });
        if (!booking) throw new AppError("NOT_FOUND", "Booking not found.");
        return hallReviewable(booking);
      },
      listing: { type: "venue", label: "venue", visible: (db, id) => publicVenue(db, id) },
    }),
  );
  const db = () => requireDatabase(app.db);

  async function mine(userId: ObjectId, id: string) {
    const doc = await db().hallBookings.findOne({ _id: new ObjectId(id), customerId: userId });
    if (!doc) throw new AppError("NOT_FOUND", "Booking not found.");
    return doc;
  }
  async function customerOf(userId: ObjectId) {
    const user = await db().users.findOne({ _id: userId }, { projection: { phone: 1, name: 1 } });
    if (!user) throw new AppError("UNAUTHENTICATED");
    return { id: userId, phone: user.phone, name: user.name?.trim() || null };
  }
  /** A venue customers can book or visit now. */
  async function bookableVenue(id: ObjectId) {
    const venue = await db().hallVenues.findOne({ _id: id });
    if (!venue || venue.status !== "live") throw new AppError("NOT_FOUND", "This venue isn't taking bookings.");
    if (!(await isModuleLive(db(), "halls"))) throw new AppError("MODULE_OFF");
    const business = await db().businesses.findOne({ _id: venue.businessId }, { projection: { suspension: 1 } });
    if (business?.suspension) throw new AppError("BUSINESS_SUSPENDED");
    return venue;
  }
  async function bookableHallOf(id: string) {
    const hall = await db().halls.findOne({ _id: new ObjectId(id), status: { $ne: "removed" } });
    if (!hall) throw new AppError("NOT_FOUND", "This hall isn't taking bookings.");
    return { hall, venue: await bookableVenue(hall.venueId) };
  }
  const one = async (booking: HallBookingDoc) => (await bookingViews(db(), [booking]))[0]!;

  app.get(
    "/rules",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "Ruxstar's rules for function halls: advance and balance limits, refund limits, hold time, how far ahead, and fees",
        description: "No sign-in needed.",
        response: { 200: RulesOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      const { live: _live, ...rules } = await hallsSettings(db());
      return ok(request, rules);
    },
  );

  app.get(
    "/",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "Venues taking bookings, newest first",
        description:
          "No sign-in needed. Filter by city, words in the name, `guests` (a bookable hall takes that many) or `date` (a bookable hall has a session free that day). " +
          "Empty while Ruxstar has the module switched off.",
        querystring: VenuesQuery,
        response: { 200: VenueList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      if (!(await isModuleLive(db(), "halls"))) return page(request, [], null);
      const { city, q, guests, maxPrice, date, parking, ac, catering, cursor, limit } = request.query;
      const filters: Filter<HallVenueDoc>[] = [{ status: "live" }];
      if (city) filters.push({ city: city.trim().toLowerCase() });
      if (guests) filters.push({ capacity: { $gte: guests } });
      if (maxPrice) filters.push({ priceFrom: { $lte: maxPrice } });
      if (parking) filters.push({ amenities: "parking" });
      if (ac) filters.push({ amenities: "air_conditioning" });
      if (catering) filters.push({ packages: { $elemMatch: { kind: "catering", status: "live" } } });
      if (q?.trim()) {
        const found = { $regex: escapeRegex(q.trim()), $options: "i" };
        filters.push({ $or: [{ name: found }, { businessName: found }] });
      }
      async function bookable(items: HallVenueDoc[]): Promise<HallVenueDoc[]> {
        const held = await db()
          .businesses.find({ _id: { $in: items.map((v) => v.businessId) }, suspension: { $exists: true } }, { projection: { _id: 1 } })
          .toArray();
        const shown = items.filter((v) => !held.some((h) => h._id.equals(v.businessId)));
        if (!date || !shown.length) return shown;
        const now = new Date();
        const ids = shown.map((v) => v._id);
        const [hallDocs, taken] = await Promise.all([
          db().halls.find({ venueId: { $in: ids }, status: "live", ...(guests ? { floating: { $gte: guests } } : {}) }).toArray(),
          db().hallSlots.find({ venueId: { $in: ids }, day: date }).toArray(),
        ]);
        const free = (hall: (typeof hallDocs)[number]) =>
          hall.sessions.some(
            (s) => timesOf(s, date).startAt > now && HALVES[s.session].every((half) => !taken.some((t) => t.hallId.equals(hall._id) && t.half === half && standing(t, now))),
          );
        return shown.filter((v) => hallDocs.some((h) => h.venueId.equals(v._id) && free(h)));
      }
      // Reads on until the page is full, so a page cut short by the filters doesn't look like the end.
      const want = limit ?? 20;
      const shown: HallVenueDoc[] = [];
      let next = cursor;
      let nextCursor: string | null = null;
      for (let round = 0; round < MAX_ROUNDS && shown.length < want; round++) {
        const found = await findPage(db().hallVenues, { filter: { $and: filters }, sortField: "publishedAt", cursor: next, limit: want - shown.length });
        shown.push(...(await bookable(found.items)));
        nextCursor = found.nextCursor;
        if (!nextCursor) break;
        next = nextCursor;
      }
      return page(request, await venueCards(db(), shown), nextCursor);
    },
  );

  app.get(
    "/orders",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Your hall bookings: current ones soonest first, or past ones newest first",
        description: "Current: unpaid, or paid and still to come. Past: everything else.",
        querystring: MyBookingsQuery,
        response: { 200: BookingList, ...Errors },
        security,
      },
    },
    async (request) => {
      const customerId = request.auth!.userId;
      const now = new Date();
      if ((request.query.view ?? "current") === "current") {
        const docs = await db()
          .hallBookings.find({ customerId, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: now } })
          .sort({ startAt: 1, _id: 1 })
          .limit(100)
          .toArray();
        const fresh = (await freshHalls(app, db(), docs)).filter((b) => b.status !== "cancelled");
        return page(request, await bookingViews(db(), fresh), null);
      }
      const { items, nextCursor } = await findPage(db().hallBookings, {
        filter: { customerId, $or: [{ endAt: { $lte: now } }, { status: "cancelled" }] },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, await bookingViews(db(), await freshHalls(app, db(), items)), nextCursor);
    },
  );

  app.get(
    "/orders/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "One booking: the hall, package and add-ons, payments, what cancelling gives back, refunds and invoices",
        description: "Cashfree is asked about any payment still open.",
        params: IdParams,
        response: { 200: BookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await syncHallPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      const [fresh] = await freshHalls(app, db(), [booking]);
      return ok(request, await one(fresh!));
    },
  );

  app.post(
    "/orders/:id/pay",
    {
      preHandler: requireAuth,
      schema: { tags, summary: "A fresh checkout link for a booking's advance, while it waits for payment", params: IdParams, body: PayBody, response: { 200: CheckoutLinkOne, ...Errors }, security },
    },
    async (request) => {
      const back = safeReturn(app, request.body.returnTo);
      const booking = await syncHallPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      if (booking.status !== "awaiting_payment") throw new AppError("ORDER_STATE", booking.status === "confirmed" ? "This is paid. Pay the balance with /pay-balance." : "This was cancelled.");
      assertNotPending(booking.payments[0]);
      return ok(request, { checkoutUrl: hallCheckoutUrl(app, request, booking, back) });
    },
  );

  app.post(
    "/orders/:id/pay-balance",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "A checkout link for a booking's balance",
        description:
          "A second payment on the same booking, any time before the event; `payment.balanceDueAt` is when it's due. Unpaid after that, the venue may cancel. " +
          "The link is good for an hour; ask again for a fresh one.",
        params: IdParams,
        body: PayBody,
        response: { 200: CheckoutLinkOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const back = safeReturn(app, request.body.returnTo);
      const userId = request.auth!.userId;
      const booking = await payBalance(app, db(), await mine(userId, request.params.id), await customerOf(userId));
      return ok(request, { checkoutUrl: hallCheckoutUrl(app, request, booking, back) });
    },
  );

  app.post(
    "/orders/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Cancel a booking",
        description: "Unpaid: the date goes back. Paid: what you've paid is refunded by the booking's refund rule, platform fee included (see `refundIfCancelled`). Not once it has started.",
        params: IdParams,
        body: CancelBody,
        response: { 200: BookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await mine(request.auth!.userId, request.params.id);
      const done = await cancelHall(app, db(), booking, { kind: "customer", actor: actorOf(request), ip: request.ip }, {
        reason: request.body.reason?.trim() || (booking.status === "confirmed" ? "You cancelled it." : "You cancelled before paying."),
      });
      return ok(request, await one(done));
    },
  );

  app.get(
    "/visits",
    {
      preHandler: requireAuth,
      schema: { tags, summary: "Your site visit requests, newest first: current ones, or past and closed ones", querystring: MyVisitsQuery, response: { 200: VisitList, ...Errors }, security },
    },
    async (request) => {
      const now = new Date();
      const customerId = request.auth!.userId;
      const today = dayOf(now);
      const filter: Filter<HallVisitDoc> =
        (request.query.view ?? "current") === "current"
          ? { customerId, open: true, day: { $gte: today } }
          : { customerId, $or: [{ open: { $exists: false } }, { day: { $lt: today } }] };
      const { items, nextCursor } = await findPage(db().hallVisits, { filter, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, items.map((v) => visitView(v, now)), nextCursor);
    },
  );

  app.post(
    "/visits/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: { tags, summary: "Cancel a site visit request", description: "Requested or accepted, before its time is over. The venue is told.", params: IdParams, response: { 200: VisitOne, ...Errors }, security },
    },
    async (request) => {
      const visit = await db().hallVisits.findOne({ _id: new ObjectId(request.params.id), customerId: request.auth!.userId });
      if (!visit) throw new AppError("NOT_FOUND", "Visit not found.");
      return ok(request, visitView(await cancelVisit(app, db(), visit)));
    },
  );

  app.get(
    "/halls/:id/calendar",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "A hall's month: each day's sessions, prices and whether they're free",
        description: "No sign-in needed. This month in India when `month` is left out.",
        params: IdParams,
        querystring: CalendarQuery,
        response: { 200: Calendar, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const hall = await db().halls.findOne({ _id: new ObjectId(request.params.id), status: { $ne: "removed" } });
      if (!hall || !(await publicVenue(db(), hall.venueId))) throw new AppError("NOT_FOUND", "This hall isn't on Ruxstar.");
      const now = new Date();
      const month = request.query.month ?? dayOf(now).slice(0, 7);
      const days = daysOf(month);
      const [settings, live, taken] = await Promise.all([
        hallsSettings(db()),
        isModuleLive(db(), "halls"),
        db().hallSlots.find({ hallId: hall._id, day: { $gte: days[0]!, $lte: days[days.length - 1]! } }).toArray(),
      ]);
      const today = dayOf(now);
      const last = addDays(today, settings.bookAheadDays);
      publicCache(request, reply);
      return ok(request, {
        hall: { id: hall._id.toHexString(), name: hall.name, floating: hall.floating, status: hall.status === "live" ? ("live" as const) : ("paused" as const) },
        month,
        days: days.map((date) => ({
          date,
          bookable: live && hall.status === "live" && date >= today && date <= last,
          sessions: hall.sessions.map((s) => {
            const { price, weekend } = priceOn(s, date);
            const clear = HALVES[s.session].every((half) => !taken.some((t) => t.day === date && t.half === half && standing(t, now)));
            return { session: s.session, start: s.start, end: s.end, price, weekend, free: clear && timesOf(s, date).startAt > now };
          }),
        })),
      });
    },
  );

  app.post(
    "/halls/:id/offers",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Coupons that work on this booking, best first",
        description: "Send what you're about to book; with `code`, that code is checked too.",
        params: IdParams,
        body: OffersBody,
        response: { 200: OffersOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { hall, venue } = await bookableHallOf(request.params.id);
      const q = quote(venue, hall, await hallsSettings(db()), request.body, new Date());
      const ctx = { module: "halls" as const, shop: { id: venue.businessId, name: venue.businessName }, customerId: request.auth!.userId, items: q.items };
      const [offers, check] = await Promise.all([offersFor(db(), ctx), request.body.code ? checkCode(db(), request.body.code, ctx) : null]);
      return ok(request, {
        offers,
        checked: check ? { code: request.body.code!.trim().toUpperCase(), discount: check.discount, problem: check.problem } : null,
      });
    },
  );

  app.post(
    "/halls/:id/book",
    {
      preHandler: [requireAuth, idempotent],
      config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Book a hall for a date and session, with a package and add-ons",
        description:
          "Returns a checkout link for the advance (the venue's share of the price and the platform fee); the date is held for the rules' `holdMinutes` while you pay. " +
          "The rest is paid online before the event (`payment.balanceDueAt`), or everything now when the event is that near. " +
          "Catering needs `guests`, charged for at least the package's `minPlates`; guests can't be more than the hall's floating capacity. " +
          "Someone else holding or booking any half of the day the session takes gets a CONFLICT.",
        params: IdParams,
        body: BookBody,
        response: { 201: PlacedBooking, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const back = safeReturn(app, request.body.returnTo);
      const { hall, venue } = await bookableHallOf(request.params.id);
      const booking = await placeBooking(app, db(), { venue, hall, customer: await customerOf(request.auth!.userId), body: request.body });
      return reply.status(201).send(ok(request, { booking: await one(booking), checkoutUrl: hallCheckoutUrl(app, request, booking, back) }));
    },
  );

  app.post(
    "/:id/visits",
    {
      preHandler: [requireAuth, idempotent],
      config: { rateLimit: { max: 20, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Ask to see a venue before booking",
        description: "Free. Your phone is shown to the venue, which accepts (maybe at another time) or declines. One open request per venue.",
        params: IdParams,
        body: VisitBody,
        response: { 201: VisitOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const venue = await bookableVenue(new ObjectId(request.params.id));
      const visit = await requestVisit(app, db(), venue, await customerOf(request.auth!.userId), request.body);
      return reply.status(201).send(ok(request, visitView(visit)));
    },
  );

  app.get(
    "/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "One venue: photos, halls with sessions and prices, packages, add-ons, payment terms and the refund rule",
        description: "No sign-in needed; signed out, venues Ruxstar took down aren't found. Free dates come from /halls/{id}/calendar.",
        params: IdParams,
        response: { 200: VenueOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const userId = request.auth?.userId ?? null;
      const venue = await db().hallVenues.findOne({ _id: new ObjectId(request.params.id) });
      const own = Boolean(userId && venue?.vendorId.equals(userId));
      const missing = () => new AppError("NOT_FOUND", "This venue isn't on Ruxstar.");
      if (!venue || (venue.status === "draft" && !own) || (venue.status === "removed" && !userId)) throw missing();
      const business = await db().businesses.findOne({ _id: venue.businessId }, { projection: { suspension: 1, rating: 1 } });
      if (business?.suspension && !own) throw missing();
      const [settings, live, hallDocs] = await Promise.all([hallsSettings(db()), isModuleLive(db(), "halls"), hallsOf(db(), venue._id)]);
      const whyNot =
        venue.status === "removed"
          ? "Ruxstar took this venue down."
          : venue.status === "draft"
            ? "This is your draft. Publish it to take bookings."
            : !live
              ? "Ruxstar isn't taking hall bookings right now."
              : own
                ? "This is your venue."
                : !hallDocs.some(bookableHall)
                  ? "No hall is taking bookings right now."
                  : null;
      publicCache(request, reply);
      return ok(request, { ...venueDetail(venue, hallDocs, settings, whyNot), rating: ratingOf(business ?? {}) });
    },
  );
};

export default halls;
