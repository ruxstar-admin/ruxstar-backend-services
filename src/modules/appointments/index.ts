import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { publicCache, requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { ApptBookingDoc, ApptModule, ApptPlaceDoc, Database } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { findPage } from "../../platform/pagination.js";
import { addDays, atTime, DAY_MS, dayOf } from "../coaching/rules.js";
import { checkCode, offersFor } from "../coupons/coupons.js";
import { safeReturn } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { ratingOf } from "../reviews/reviews.js";
import { reviewRoutes } from "../reviews/routes.js";
import { apptCheckoutUrl } from "./checkout.js";
import {
  BookBody,
  BookingList,
  BookingOne,
  CancelBody,
  CategoryList,
  CheckoutLinkOne,
  IdParams,
  MyBookingsQuery,
  OffersBody,
  OffersOne,
  PayBody,
  MoveBody,
  MoveTimesQuery,
  PlacedBooking,
  PlaceList,
  PlaceOne,
  PlacesQuery,
  RulesOne,
  Times,
  TimesQuery,
  type PlaceDetail,
} from "./contracts.js";
import { apptDesk } from "./desk.js";
import { queueRoutes } from "./queue.js";
import { moveBooking, ableStaff, cancelAppt, freshAppts, pickServices, placeBooking, syncApptPayment } from "./orders.js";
import { changeText, apptSettings, CATEGORIES, refundRuleOf, refundText, WORDS } from "./rules.js";
import { clearAt, clockFor, minuteOf, seatsOf, standing, takenBySeat, startsIn, windowOf } from "./times.js";
import { apptReviewable, bookingViews, catalogOf, photoView, placeCard, placeCards, serviceView, staffView } from "./views.js";
import { assertNotPending } from "../payments/track.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Record<string, string[]>[] = [{}, { bearer: [] }, { cookie: [] }];

/** A place's page is public while it's live and its business isn't suspended; drafts and Ruxstar's take-downs aren't. */
async function publicPlace(db: Database, module: ApptModule, id: ObjectId): Promise<boolean> {
  const place = await db.apptPlaces.findOne({ _id: id, module }, { projection: { status: 1, businessId: 1 } });
  if (!place || place.status !== "live") return false;
  return !(await db.businesses.findOne({ _id: place.businessId, suspension: { $exists: true } }, { projection: { _id: 1 } }));
}

/**
 * Appointments for customers, one plugin per module: salons and spas at /v1/salon, clinics at /v1/clinic. Finding places,
 * free times for the services picked, booking and paying, their appointments. The place's own work is under /desk.
 */
export function apptRoutes(module: ApptModule): FastifyPluginAsyncTypebox {
  const words = WORDS[module];
  const tags = [module];
  return async (app) => {
    await app.register(apptDesk(module), { prefix: "/desk" });
    await app.register(
      reviewRoutes({
        module,
        tag: module,
        noun: "appointment",
        rule: "Once the appointment is over (it ended, or the place marked you arrived), until 30 days after it; paid appointments not cancelled or marked no-show.",
        order: async (_app, db, userId, id) => {
          const booking = await db.apptBookings.findOne({ _id: new ObjectId(id), customerId: userId, module });
          if (!booking) throw new AppError("NOT_FOUND", "Appointment not found.");
          return apptReviewable(booking);
        },
        listing: { type: "place", label: words.place, visible: (db, id) => publicPlace(db, module, id) },
      }),
    );
    const db = () => requireDatabase(app.db);

    async function mine(userId: ObjectId, id: string) {
      const doc = await db().apptBookings.findOne({ _id: new ObjectId(id), customerId: userId, module });
      if (!doc) throw new AppError("NOT_FOUND", "Appointment not found.");
      return doc;
    }
    async function customerOf(userId: ObjectId) {
      const user = await db().users.findOne({ _id: userId }, { projection: { phone: 1, name: 1 } });
      if (!user) throw new AppError("UNAUTHENTICATED");
      return { id: userId, phone: user.phone, name: user.name?.trim() || null };
    }
    /** A place customers can book now. */
    async function bookable(id: string) {
      const place = await db().apptPlaces.findOne({ _id: new ObjectId(id), module });
      if (!place || place.status !== "live") throw new AppError("NOT_FOUND", `This ${words.place} isn't taking bookings.`);
      if (!(await isModuleLive(db(), module))) throw new AppError("MODULE_OFF");
      const business = await db().businesses.findOne({ _id: place.businessId }, { projection: { suspension: 1 } });
      if (business?.suspension) throw new AppError("BUSINESS_SUSPENDED");
      return place;
    }
    const one = async (booking: ApptBookingDoc) => (await bookingViews(db(), [booking]))[0]!;
    await app.register(queueRoutes(module, bookable));

    app.get(
      "/rules",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: `Ruxstar's rules for ${words.places}: refund limits, hold time, how far ahead, and fees`,
          description: "No sign-in needed.",
          response: { 200: RulesOne, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        publicCache(request, reply);
        const { live: _live, ...rules } = await apptSettings(db(), module);
        return ok(request, rules);
      },
    );

    app.get(
      "/categories",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: `What ${words.service}s are filed under, for filters and setup`,
          description: "No sign-in needed. The list is fixed.",
          response: { 200: CategoryList, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        publicCache(request, reply);
        return page(request, [...CATEGORIES[module]], null);
      },
    );

    app.get(
      "/",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: `${words.label} taking bookings, newest first`,
          description: `No sign-in needed. Filter by city, category (a key from /categories)${module === "salon" ? ", who it serves" : ""} or words in the name. Empty while Ruxstar has the module switched off.`,
          querystring: PlacesQuery,
          response: { 200: PlaceList, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        publicCache(request, reply);
        if (!(await isModuleLive(db(), module))) return page(request, [], null);
        const { city, category, audience, kind, q, cursor, limit } = request.query;
        const filters: Filter<ApptPlaceDoc>[] = [{ module, status: "live" }];
        if (city) filters.push({ city: city.trim().toLowerCase() });
        if (category) filters.push({ categories: category });
        if (audience) filters.push({ audience: audience === "unisex" ? "unisex" : { $in: [audience, "unisex"] } });
        if (kind && module === "clinic") {
          const hospitals = await db().businesses.distinct("_id", { module: "clinic", type: "hospital" });
          filters.push({ businessId: kind === "hospital" ? { $in: hospitals } : { $nin: hospitals } });
        }
        if (q?.trim()) {
          const found = { $regex: escapeRegex(q.trim()), $options: "i" };
          filters.push({ $or: [{ name: found }, { businessName: found }] });
        }
        const { items, nextCursor } = await findPage(db().apptPlaces, { filter: { $and: filters }, sortField: "publishedAt", cursor, limit });
        const held = await db()
          .businesses.find({ _id: { $in: items.map((p) => p.businessId) }, suspension: { $exists: true } }, { projection: { _id: 1 } })
          .toArray();
        return page(request, await placeCards(db(), items.filter((p) => !held.some((h) => h._id.equals(p.businessId)))), nextCursor);
      },
    );

    app.get(
      "/orders",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: `Your ${words.place} appointments: current ones soonest first, or past ones newest first`,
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
            .apptBookings.find({ customerId, module, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: now } })
            .sort({ startAt: 1, _id: 1 })
            .limit(100)
            .toArray();
          const fresh = (await freshAppts(app, db(), docs)).filter((b) => b.status !== "cancelled");
          return page(request, await bookingViews(db(), fresh), null);
        }
        const { items, nextCursor } = await findPage(db().apptBookings, {
          filter: { customerId, module, $or: [{ endAt: { $lte: now } }, { status: "cancelled" }] },
          sortField: "createdAt",
          cursor: request.query.cursor,
          limit: request.query.limit,
        });
        return page(request, await bookingViews(db(), await freshAppts(app, db(), items)), nextCursor);
      },
    );

    app.get(
      "/orders/:id",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: "One appointment: services, who with, what cancelling gives back, refunds and invoices",
          description: "While it waits for payment, Cashfree is asked whether it was paid.",
          params: IdParams,
          response: { 200: BookingOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await syncApptPayment(app, db(), await mine(request.auth!.userId, request.params.id));
        const [fresh] = await freshAppts(app, db(), [booking]);
        return ok(request, await one(fresh!));
      },
    );

    app.post(
      "/orders/:id/pay",
      {
        preHandler: requireAuth,
        schema: { tags, summary: "A fresh checkout link for an appointment waiting for payment", params: IdParams, body: PayBody, response: { 200: CheckoutLinkOne, ...Errors }, security },
      },
      async (request) => {
        const back = safeReturn(app, request.body.returnTo);
        const booking = await syncApptPayment(app, db(), await mine(request.auth!.userId, request.params.id));
        if (booking.status !== "awaiting_payment") throw new AppError("ORDER_STATE", booking.status === "confirmed" ? "This is paid." : "This was cancelled.");
        assertNotPending(booking.payment);
        return ok(request, { checkoutUrl: apptCheckoutUrl(app, request, booking, back) });
      },
    );

    app.post(
      "/orders/:id/cancel",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: "Cancel an appointment",
          description: "Unpaid: the time goes back. Paid: refunded by the appointment's refund rule, platform fee included (see `refundIfCancelled`). Not once it has started.",
          params: IdParams,
          body: CancelBody,
          response: { 200: BookingOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await mine(request.auth!.userId, request.params.id);
        const done = await cancelAppt(app, db(), booking, { kind: "customer", actor: actorOf(request), ip: request.ip }, {
          reason: request.body.reason?.trim() || (booking.status === "confirmed" ? "You cancelled it." : "You cancelled before paying."),
        });
        return ok(request, await one(done));
      },
    );

    app.get(
      "/orders/:id/times",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: "Start times an appointment can move to on a day, with the same person and services",
          description: "Its own time counts as free. Today in India when `date` is left out. See the appointment's `change` for whether it can move.",
          params: IdParams,
          querystring: MoveTimesQuery,
          response: { 200: Times, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await mine(request.auth!.userId, request.params.id);
        const place = await bookable(booking.placeId.toHexString());
        const person = await db().apptStaff.findOne({ _id: booking.staffId, status: "live" });
        const settings = await apptSettings(db(), module);
        const now = new Date();
        const date = request.query.date ?? dayOf(now);
        const window = person && windowOf(place.hours, person.hours, date);
        const dayStart = atTime(date, "00:00");
        const taken = await db()
          .apptSlots.find({ staffId: booking.staffId, bookingId: { $ne: booking._id }, startAt: { $gte: dayStart, $lt: new Date(atTime(addDays(date, 1), "00:00").getTime() + 2 * 60 * 60_000) } })
          .toArray();
        const busy = person ? takenBySeat(taken.filter((t) => standing(t, now)), seatsOf(person)) : [];
        const earliest = now.getTime() + settings.leadMinutes * 60_000;
        const starts = window ? startsIn(date, window, booking.minutes).filter((s) => s.getTime() >= earliest && s.getTime() !== booking.startAt.getTime()) : [];
        return ok(request, {
          date,
          minutes: booking.minutes,
          items: booking.price.items,
          open: Boolean(window),
          bookable: dayStart.getTime() <= now.getTime() + settings.bookAheadDays * DAY_MS && date >= dayOf(now),
          staff: person ? [{ id: person._id.toHexString(), name: person.name, title: person.title }] : [],
          times: starts.map((startAt) => {
            const endAt = new Date(startAt.getTime() + booking.minutes * 60_000);
            const free = busy.some((seat) => clearAt(seat, startAt, booking.minutes + place.bufferMinutes));
            return {
              startAt: startAt.toISOString(),
              endAt: endAt.toISOString(),
              start: clockFor(minuteOf(date, startAt)),
              end: clockFor(minuteOf(date, endAt)),
              free,
              staffIds: free ? [booking.staffId.toHexString()] : [],
            };
          }),
        });
      },
    );

    app.post(
      "/orders/:id/move",
      {
        preHandler: [requireAuth, idempotent],
        config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: "Change a paid appointment's time, once",
          description: "Same person, services and price, by the rule it was booked under (see `change`). A time someone else has is a CONFLICT and changes nothing.",
          params: IdParams,
          body: MoveBody,
          response: { 200: BookingOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await mine(request.auth!.userId, request.params.id);
        const place = await bookable(booking.placeId.toHexString());
        return ok(request, await one(await moveBooking(app, db(), place, booking, request.body.startAt)));
      },
    );

    app.get(
      "/:id/times",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: `Start times on a day for the ${words.service}s picked, and who is free at each`,
          description:
            `No sign-in needed. Today in India when \`date\` is left out. Every quarter hour someone able to do all the ${words.service}s ` +
            `works from, until the last start that ends by closing. With \`staffId\`, just that ${words.staff}'s times. Times before the rules' lead time aren't listed.`,
          params: IdParams,
          querystring: TimesQuery,
          response: { 200: Times, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        const placeId = new ObjectId(request.params.id);
        const place = await db().apptPlaces.findOne({ _id: placeId, module });
        if (!place || !(await publicPlace(db(), module, placeId))) throw new AppError("NOT_FOUND", `This ${words.place} isn't on Ruxstar.`);
        const now = new Date();
        const date = request.query.date ?? dayOf(now);
        const [settings, live, { services: all, staff: everyone }] = await Promise.all([apptSettings(db(), module), isModuleLive(db(), module), catalogOf(db(), placeId)]);
        const services = pickServices(all, request.query.services.split(","), settings);
        const minutes = services.reduce((s, x) => s + x.minutes, 0);
        let able = ableStaff(everyone, services);
        if (request.query.staffId) {
          able = able.filter((p) => p._id.toHexString() === request.query.staffId);
          if (!able.length) throw new AppError("ORDER_INVALID", `This ${words.staff} doesn't do all of these.`, [{ path: "querystring/staffId", message: "Pick someone else." }]);
        }
        const dayStart = atTime(date, "00:00");
        const taken = await db()
          .apptSlots.find({ staffId: { $in: able.map((p) => p._id) }, startAt: { $gte: dayStart, $lt: new Date(atTime(addDays(date, 1), "00:00").getTime() + 2 * 60 * 60_000) } }, { projection: { staffId: 1, startAt: 1, seat: 1, status: 1, holdUntil: 1 } })
          .toArray();
        const earliest = now.getTime() + settings.leadMinutes * 60_000;
        const span = minutes + place.bufferMinutes;
        const byStart = new Map<number, { startAt: Date; free: string[] }>();
        for (const person of able) {
          const window = windowOf(place.hours, person.hours, date);
          if (!window) continue;
          const busy = takenBySeat(taken.filter((t) => t.staffId.equals(person._id) && standing(t, now)), seatsOf(person));
          for (const startAt of startsIn(date, window, minutes)) {
            if (startAt.getTime() < earliest) continue;
            const slot = byStart.get(startAt.getTime()) ?? { startAt, free: [] };
            if (busy.some((seat) => clearAt(seat, startAt, span))) slot.free.push(person._id.toHexString());
            byStart.set(startAt.getTime(), slot);
          }
        }
        const ahead = dayStart.getTime() <= now.getTime() + settings.bookAheadDays * DAY_MS;
        publicCache(request, reply);
        return ok(request, {
          date,
          minutes,
          items: services.reduce((s, x) => s + x.price, 0),
          open: able.some((p) => windowOf(place.hours, p.hours, date)),
          bookable: live && ahead && date >= dayOf(now),
          staff: able.map((p) => ({ id: p._id.toHexString(), name: p.name, title: p.title })),
          times: [...byStart.values()]
            .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
            .map(({ startAt, free }) => {
              const endAt = new Date(startAt.getTime() + minutes * 60_000);
              return {
                startAt: startAt.toISOString(),
                endAt: endAt.toISOString(),
                start: clockFor(minuteOf(date, startAt)),
                end: clockFor(minuteOf(date, endAt)),
                free: free.length > 0,
                staffIds: free,
              };
            }),
        });
      },
    );

    app.post(
      "/:id/offers",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: `Coupons that work on these ${words.service}s, best first`,
          description: "Send the services you're about to book; with `code`, that code is checked too.",
          params: IdParams,
          body: OffersBody,
          response: { 200: OffersOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const place = await bookable(request.params.id);
        const [settings, all] = await Promise.all([apptSettings(db(), module), db().apptServices.find({ placeId: place._id }).toArray()]);
        const services = pickServices(all, request.body.serviceIds, settings);
        const ctx = {
          module,
          shop: { id: place.businessId, name: place.businessName },
          customerId: request.auth!.userId,
          items: services.reduce((s, x) => s + x.price, 0),
        };
        const [offers, check] = await Promise.all([offersFor(db(), ctx), request.body.code ? checkCode(db(), request.body.code, ctx) : null]);
        return ok(request, {
          offers,
          checked: check ? { code: request.body.code!.trim().toUpperCase(), discount: check.discount, problem: check.problem } : null,
        });
      },
    );

    app.post(
      "/:id/book",
      {
        preHandler: [requireAuth, idempotent],
        config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Book ${words.service}s back to back with one ${words.staff}, or whoever is free`,
          description:
            "Paid in full up front. Returns a checkout link; the time is held for the rules' `holdMinutes` while you pay. " +
            (module === "clinic" ? "`patient` is required: who the appointment is for. " : "") +
            "Someone else holding or booking the time gets a CONFLICT.",
          params: IdParams,
          body: BookBody,
          response: { 201: PlacedBooking, ...Errors },
          security,
        },
      },
      async (request, reply) => {
        const back = safeReturn(app, request.body.returnTo);
        const place = await bookable(request.params.id);
        const booking = await placeBooking(app, db(), { place, customer: await customerOf(request.auth!.userId), body: request.body });
        return reply.status(201).send(ok(request, { booking: await one(booking), checkoutUrl: apptCheckoutUrl(app, request, booking, back) }));
      },
    );

    app.get(
      "/:id",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: `One ${words.place}: photos, hours, ${words.service}s with prices, ${words.staffs}, and the refund rule`,
          description: `No sign-in needed; signed out, ${words.places} Ruxstar took down aren't found. Times come from /{id}/times.`,
          params: IdParams,
          response: { 200: PlaceOne, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        const userId = request.auth?.userId ?? null;
        const place = await db().apptPlaces.findOne({ _id: new ObjectId(request.params.id), module });
        const own = Boolean(userId && place?.vendorId.equals(userId));
        const missing = () => new AppError("NOT_FOUND", `This ${words.place} isn't on Ruxstar.`);
        if (!place || (place.status === "draft" && !own) || (place.status === "removed" && !userId)) throw missing();
        const business = await db().businesses.findOne({ _id: place.businessId }, { projection: { suspension: 1, rating: 1 } });
        if (business?.suspension && !own) throw missing();
        const [settings, live, { services, staff }] = await Promise.all([apptSettings(db(), module), isModuleLive(db(), module), catalogOf(db(), place._id)]);
        const liveServices = services.filter((s) => s.status === "live");
        const liveStaff = staff.filter((p) => p.status === "live");
        const whyNot =
          place.status === "removed"
            ? `Ruxstar took this ${words.place} down.`
            : place.status === "draft"
              ? "This is your draft. Publish it to take bookings."
              : !live
                ? `Ruxstar isn't taking ${words.place} bookings right now.`
                : own
                  ? `This is your ${words.place}.`
                  : !liveServices.length || !liveStaff.length
                    ? "Nothing is taking bookings right now."
                    : null;
        const rule = refundRuleOf(place.refunds, settings);
        const detail: PlaceDetail = {
          ...placeCard(place, { services: liveServices.length, staff: liveStaff.length }),
          description: place.description,
          venue: place.venue,
          photos: place.photos.map(photoView),
          hours: place.hours,
          bufferMinutes: place.bufferMinutes,
          registration: place.registration,
          serviceList: services.map(serviceView),
          staffList: staff.map(staffView),
          refunds: rule,
          refundRule: refundText(rule, module),
          changeHours: place.changeHours ?? null,
          changeRule: changeText(place.changeHours),
          platformFee: settings.platformFee,
          status: place.status,
          canBook: whyNot === null,
          whyNot,
          rating: ratingOf(business ?? {}),
        };
        publicCache(request, reply);
        return ok(request, detail);
      },
    );
  };
}
