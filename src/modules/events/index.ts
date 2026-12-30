import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { publicCache, requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { Database, EventDoc, EventOrderDoc, EventTicketDoc, EventWaitDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { decodeCursor, encodeCursor, findPage } from "../../platform/pagination.js";
import { checkCode, offersFor } from "../coupons/coupons.js";
import { safeReturn, signingKey } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { eligibility, ratingOf } from "../reviews/reviews.js";
import { reviewRoutes } from "../reviews/routes.js";
import { Done } from "../social/contracts.js";
import { eventCheckoutUrl } from "./checkout.js";
import {
  AlertBody,
  CheckoutLinkOne,
  CreateTicketsBody,
  EventAlertList,
  EventAlertOne,
  EventCollegeList,
  EventList,
  EventOffersOne,
  EventOffersQuery,
  EventOne,
  EventParams,
  EventRulesOne,
  EventsQuery,
  JoinWaitlistBody,
  MAX_EVENT_DAYS,
  MyTicketsQuery,
  PayTicketsBody,
  PlacedTickets,
  ShareTicketBody,
  TicketParams,
  TicketOrderList,
  TicketOrderOne,
  WaitOne,
  WaitParams,
  type EventDetail,
} from "./contracts.js";
import desk from "./desk.js";
import { bookTickets, cancelTickets, endWait, shareTarget, syncEventPayment, tellShared } from "./orders.js";
import { cancelUntil, couponShop, eventCard, eventReviewable, eventSettings, hiddenFrom, managesCommunity, MAX_PER_ORDER, ticketOrderView } from "./rules.js";
import { assertNotPending } from "../payments/track.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const MAX_ALERTS = 5;
const signedInOrNot: Record<string, string[]>[] = [{}, { bearer: [] }, { cookie: [] }];

async function waitView(db: Database, wait: WithId<EventWaitDoc>) {
  const ahead =
    wait.status === "waiting"
      ? await db.eventWaits.countDocuments({ eventId: wait.eventId, tierId: wait.tierId, status: "waiting", createdAt: { $lt: wait.createdAt } })
      : 0;
  return {
    id: wait._id.toHexString(),
    tierId: wait.tierId,
    quantity: wait.quantity,
    status: wait.status as "waiting" | "offered",
    position: wait.status === "waiting" ? ahead + 1 : null,
    offeredUntil: wait.status === "offered" ? (wait.offeredUntil?.toISOString() ?? null) : null,
  };
}

/** A day's first moment in India. */
function startOf(day: string): Date {
  const at = new Date(`${day}T00:00:00+05:30`);
  if (Number.isNaN(at.getTime())) throw new AppError("VALIDATION_FAILED", "Pick a real date.", [{ path: "querystring", message: "Not a date" }]);
  return at;
}

/** Orders with their events and tickets, ready to show. For `viewer`, someone else's order shows only the tickets shared with them. */
export async function ticketOrders(app: FastifyInstance, db: Database, orders: EventOrderDoc[], viewer?: ObjectId) {
  const [events, tickets, rules] = await Promise.all([
    db.events.find({ _id: { $in: orders.map((o) => o.eventId) } }).toArray(),
    db.eventTickets.find({ orderId: { $in: orders.map((o) => o._id) } }).sort({ _id: 1 }).toArray(),
    eventSettings(db),
  ]);
  const key = signingKey(app);
  const theirs = (o: EventOrderDoc) => Boolean(viewer && !o.customerId.equals(viewer));
  const ids = [...tickets.flatMap((t) => (t.shared ? [t.shared.userId] : [])), ...orders.filter(theirs).map((o) => o.customerId)];
  const users = ids.length ? await db.users.find({ _id: { $in: ids } }, { projection: { name: 1, username: 1 } }).toArray() : [];
  const people = new Map(users.map((u) => [u._id.toHexString(), { name: u.name || (u.username ? `@${u.username}` : "Someone"), username: u.username ?? null }]));
  const eventOf = (o: EventOrderDoc) => events.find((e) => e._id.equals(o.eventId)) ?? null;
  const ticketsOf = (o: EventOrderDoc) => tickets.filter((t) => t.orderId.equals(o._id) && (!theirs(o) || t.shared?.userId.equals(viewer!)));
  const reviews = await eligibility(
    db,
    orders.map((o) => eventReviewable(o, eventOf(o), ticketsOf(o).some((t) => t.checkIns.length > 0))),
  );
  return orders.map((o) => ticketOrderView(o, eventOf(o), ticketsOf(o), {
      key,
      rules,
      review: reviews.get(o._id.toHexString()),
      people,
      ...(theirs(o) ? { sharedBy: people.get(o.customerId.toHexString())?.name ?? "Someone" } : {}),
    }),
  );
}

/**
 * An event's page is public while it's live or cancelled by its organiser; drafts and Ruxstar's take-downs aren't, nor are
 * members-only events and those of closed communities.
 */
async function publicEvent(db: Database, id: ObjectId): Promise<boolean> {
  const event = await db.events.findOne({ _id: id }, { projection: { status: 1, cancellation: 1, businessId: 1, community: 1, visibility: 1 } });
  if (!event || event.status === "draft" || event.cancellation?.by === "staff") return false;
  if (!event.businessId) return (await hiddenFrom(db, [event], null)).size === 0;
  return !(await db.businesses.findOne({ _id: event.businessId, suspension: { $exists: true } }, { projection: { _id: 1 } }));
}

/** Events for customers: finding them, booking tickets, the waitlist and their own tickets. Scanning at the gate is under /desk. */
const events: FastifyPluginAsyncTypebox = async (app) => {
  await app.register(desk, { prefix: "/desk" });
  await app.register(
    reviewRoutes({
      module: "events",
      tag: "events",
      noun: "booking",
      rule: "Once one of your tickets is checked in or the event has ended, until 30 days after it ends; confirmed bookings of events that went ahead.",
      order: async (_app, db, userId, id) => {
        const order = await db.eventOrders.findOne({ _id: new ObjectId(id), customerId: userId });
        if (!order) throw new AppError("NOT_FOUND", "Booking not found.");
        const [event, checkedIn] = await Promise.all([
          db.events.findOne({ _id: order.eventId }, { projection: { endsAt: 1, status: 1 } }),
          db.eventTickets.findOne({ orderId: order._id, "checkIns.0": { $exists: true } }, { projection: { _id: 1 } }),
        ]);
        return eventReviewable(order, event, Boolean(checkedIn));
      },
      listing: { type: "event", label: "event", visible: publicEvent },
    }),
  );
  const db = () => requireDatabase(app.db);

  /** Events hidden from a list: from a business on hold, or a community that isn't live. */
  async function heldEvents(events: EventDoc[]) {
    const ids = [...new Set(events.flatMap((e) => (e.businessId ? [e.businessId.toHexString()] : [])))].map((id) => new ObjectId(id));
    const [held, hidden] = await Promise.all([
      ids.length ? db().businesses.find({ _id: { $in: ids }, suspension: { $exists: true } }, { projection: { _id: 1 } }).toArray() : [],
      hiddenFrom(db(), events, null),
    ]);
    return new Set([...events.filter((e) => e.businessId && held.some((b) => b._id.equals(e.businessId!))).map((e) => e._id.toHexString()), ...hidden]);
  }

  async function mine(userId: ObjectId, id: string) {
    const doc = await db().eventOrders.findOne({ _id: new ObjectId(id), customerId: userId });
    if (!doc) throw new AppError("NOT_FOUND", "Booking not found.");
    return doc;
  }

  /** Orders they bought, or with a ticket shared with them. */
  async function mineOrShared(userId: ObjectId, where: Filter<EventTicketDoc> = {}): Promise<Filter<EventOrderDoc>> {
    const shared = await db().eventTickets.find({ ...where, "shared.userId": userId }, { projection: { orderId: 1 } }).sort({ createdAt: -1 }).limit(200).toArray();
    return shared.length ? { $or: [{ customerId: userId }, { _id: { $in: shared.map((t) => t.orderId) } }] } : { customerId: userId };
  }

  app.get(
    "/rules",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["events"],
        summary: "Ruxstar's rules for events: refunds, the waitlist and limits",
        description: "No sign-in needed.",
        response: { 200: EventRulesOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      const s = await eventSettings(db());
      return ok(request, {
        refundHours: s.refundHours,
        waitlistHours: s.waitlistHours,
        maxTicketTypes: s.maxTicketTypes,
        maxQuestions: s.maxQuestions,
        maxPerOrder: MAX_PER_ORDER,
        maxDays: MAX_EVENT_DAYS,
        commissionBps: s.commissionBps,
        platformFee: s.platformFee,
      });
    },
  );

  app.get(
    "/",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["events"],
        summary: "Events on sale, soonest first",
        description:
          "No sign-in needed. Including ones under way. With `city`, events there and online ones. Empty while Ruxstar has events switched off. " +
          "Businesses' events and communities' public ones; members-only events are listed on their community.",
        querystring: EventsQuery,
        response: { 200: EventList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      if (!(await isModuleLive(db(), "events"))) return page(request, [], null);
      const { city, kind, q, cursor, institutionId, from, to, price } = request.query;
      const limit = Math.min(request.query.limit ?? 20, 50);
      const filters: Filter<EventDoc>[] = [{ status: "live", endsAt: { $gt: new Date() }, visibility: { $ne: "members" } }];
      if (city) filters.push({ $or: [{ city: city.trim().toLowerCase() }, { online: { $ne: null } }] });
      if (kind) filters.push({ kind });
      if (institutionId) filters.push({ "community.institutionId": new ObjectId(institutionId) });
      if (from) filters.push({ endsAt: { $gte: startOf(from) } });
      if (to) filters.push({ startsAt: { $lt: new Date(startOf(to).getTime() + 24 * 60 * 60_000) } });
      if (price === "free") filters.push({ "tiers.price": { $not: { $gt: 0 } } });
      if (price === "paid") filters.push({ "tiers.price": { $gt: 0 } });
      if (q?.trim()) {
        const words = { $regex: escapeRegex(q.trim()), $options: "i" };
        filters.push({ $or: [{ title: words }, { businessName: words }] });
      }
      if (cursor) {
        const { value, id } = decodeCursor(cursor);
        filters.push({ $or: [{ startsAt: { $gt: value as Date } }, { startsAt: value as Date, _id: { $gt: id } }] });
      }
      const rows = await db().events.find({ $and: filters }).sort({ startsAt: 1, _id: 1 }).limit(limit + 1).toArray();
      const items = rows.slice(0, limit);
      const held = await heldEvents(items);
      const last = items.at(-1);
      const next = rows.length > limit && last ? encodeCursor(last.startsAt, last._id) : null;
      return page(request, items.filter((e) => !held.has(e._id.toHexString())).map((e) => eventCard(e)), next);
    },
  );

  app.get(
    "/colleges",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["events"],
        summary: "Colleges with public events coming up, for the filter",
        description: "No sign-in needed.",
        response: { 200: EventCollegeList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      if (!(await isModuleLive(db(), "events"))) return page(request, [], null);
      const ids = await db().events.distinct("community.institutionId", { status: "live", endsAt: { $gt: new Date() }, visibility: { $ne: "members" }, "community.institutionId": { $type: "objectId" } });
      const colleges = await db()
        .institutions.find({ _id: { $in: ids as ObjectId[] }, status: "verified" }, { projection: { name: 1, city: 1 } })
        .sort({ name: 1 })
        .limit(200)
        .toArray();
      return page(request, colleges.map((c) => ({ id: c._id.toHexString(), name: c.name, city: c.city })), null);
    },
  );

  app.get(
    "/alerts",
    {
      preHandler: requireAuth,
      schema: { tags: ["events"], summary: "Cities you asked to hear about new events in", response: { 200: EventAlertList, ...Errors }, security },
    },
    async (request) => {
      const docs = await db().eventAlerts.find({ userId: request.auth!.userId }).sort({ createdAt: 1 }).toArray();
      return page(request, docs.map((d) => ({ id: d._id.toHexString(), city: d.cityName })), null);
    },
  );

  app.post(
    "/alerts",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Hear about new events in a city",
        description: "One notification when an event there goes on sale. Up to 5 cities. Asking again for the same city changes nothing.",
        body: AlertBody,
        response: { 201: EventAlertOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId;
      const cityName = request.body.city.trim();
      const city = cityName.toLowerCase();
      if (city.length < 2) throw new AppError("VALIDATION_FAILED", "Pick a city.", [{ path: "body/city", message: "Empty" }]);
      if ((await db().eventAlerts.countDocuments({ userId, city: { $ne: city } })) >= MAX_ALERTS) {
        throw new AppError("CONFLICT", `You can follow up to ${MAX_ALERTS} cities. Turn one off first.`);
      }
      const doc = await db().eventAlerts.findOneAndUpdate(
        { userId, city },
        { $setOnInsert: { _id: new ObjectId(), cityName, createdAt: new Date() } },
        { upsert: true, returnDocument: "after" },
      );
      return reply.status(201).send(ok(request, { id: doc!._id.toHexString(), city: doc!.cityName }));
    },
  );

  app.delete(
    "/alerts/:id",
    {
      preHandler: requireAuth,
      schema: { tags: ["events"], summary: "Stop alerts for a city", params: EventParams, response: { 200: Done, ...Errors }, security },
    },
    async (request) => {
      await db().eventAlerts.deleteOne({ _id: new ObjectId(request.params.id), userId: request.auth!.userId });
      return ok(request, { done: true as const });
    },
  );

  app.get(
    "/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["events"],
        summary: "One event: tickets left, the questions asked, refunds, and your bookings and waitlist places",
        description:
          "No sign-in needed. Signed out, `myOrders` and `myWaits` are empty, and drafts and events Ruxstar took down answer NOT_FOUND.",
        params: EventParams,
        response: { 200: EventOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const userId = request.auth?.userId ?? null;
      const event = await db().events.findOne({ _id: new ObjectId(request.params.id) });
      const mine = Boolean(userId && event?.vendorId?.equals(userId));
      const runs = mine || Boolean(event?.community && (await managesCommunity(db(), event.community.id, userId)));
      if (!event || (event.status === "draft" && !runs) || (!userId && event.cancellation?.by === "staff")) {
        throw new AppError("NOT_FOUND", "This event isn't on Ruxstar.");
      }
      if (!runs && (await hiddenFrom(db(), [event], userId)).size) throw new AppError("NOT_FOUND", "This event isn't on Ruxstar.");
      const [business, settings, live, orders, waits] = await Promise.all([
        event.businessId ? db().businesses.findOne({ _id: event.businessId }, { projection: { suspension: 1, rating: 1, photos: { $slice: 1 } } }) : null,
        eventSettings(db()),
        isModuleLive(db(), "events"),
        userId ? db().eventOrders.find({ eventId: event._id, ...(await mineOrShared(userId, { eventId: event._id })) }).sort({ createdAt: -1 }).limit(20).toArray() : [],
        userId ? db().eventWaits.find({ eventId: event._id, customerId: userId, open: true }).toArray() : [],
      ]);
      if (business?.suspension && !mine) throw new AppError("NOT_FOUND", "This event isn't on Ruxstar.");
      const now = Date.now();
      const tickets = orders.length
        ? await db().eventTickets.countDocuments({ orderId: { $in: orders.filter((o) => o.status === "confirmed").map((o) => o._id) } })
        : 0;
      const counts = await db()
        .eventTickets.aggregate<{ _id: ObjectId; n: number }>([
          { $match: { orderId: { $in: orders.map((o) => o._id) }, $or: [{ customerId: userId }, { "shared.userId": userId }] } },
          { $group: { _id: "$orderId", n: { $sum: 1 } } },
        ])
        .toArray();
      const over = event.endsAt.getTime() <= now;
      const whyNot =
        event.status === "cancelled"
          ? "This event was cancelled."
          : event.status === "draft"
            ? "This is your draft. Publish it to sell tickets."
            : over
              ? "This event is over."
              : event.startsAt.getTime() <= now
                ? "Bookings closed when the event started."
                : !live
                  ? "Ruxstar isn't taking event bookings right now."
                  : mine
                    ? "This is your event."
                    : null;
      const until = cancelUntil(event, settings);
      const photo = business?.photos?.[0] ? { url: business.photos[0].url, width: business.photos[0].width, height: business.photos[0].height } : null;
      const detail: EventDetail = {
        ...eventCard(event, photo),
        description: event.description,
        venue: event.venue,
        onlineLink: tickets > 0 ? (event.online?.link ?? null) : null,
        teamSize: event.team,
        tiers: event.tiers.map((t) => ({ id: t.id, name: t.name, price: t.price, left: Math.max(0, t.left), soldOut: t.left <= 0 })),
        questions: event.questions,
        refunds: { policy: event.refunds, until: until?.toISOString() ?? null, hours: settings.refundHours },
        platformFee: settings.platformFee,
        status: event.status === "cancelled" ? "cancelled" : over ? "ended" : "live",
        cancelReason: event.cancellation?.reason ?? null,
        canBuy: whyNot === null,
        whyNot,
        myOrders: orders.map((o) => ({
          id: o._id.toHexString(),
          orderNo: o.orderNo,
          status: o.status,
          tickets: counts.find((c) => c._id.equals(o._id))?.n ?? 0,
        })),
        myWaits: await Promise.all(waits.map((w) => waitView(db(), w))),
        maxPerOrder: MAX_PER_ORDER,
        rating: ratingOf(business ?? {}),
      };
      publicCache(request, reply);
      return ok(request, detail);
    },
  );

  app.get(
    "/:id/offers",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Coupons that work on this event's tickets, best first",
        description: "With `code`, that code is checked too. Free tickets don't take coupons.",
        params: EventParams,
        querystring: EventOffersQuery,
        response: { 200: EventOffersOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const event = await db().events.findOne({ _id: new ObjectId(request.params.id), status: "live" });
      if (!event || event.startsAt.getTime() <= Date.now()) throw new AppError("NOT_FOUND", "This event isn't taking bookings.");
      const paid = event.tiers.map((t) => t.price).filter((p) => p > 0);
      const items = request.query.items ?? (paid.length ? Math.min(...paid) : 0);
      if (items === 0) return ok(request, { offers: [], checked: null });
      const ctx = { module: "events" as const, shop: couponShop(event), customerId: request.auth!.userId, items };
      const [offers, check] = await Promise.all([offersFor(db(), ctx), request.query.code ? checkCode(db(), request.query.code, ctx) : null]);
      return ok(request, {
        offers,
        checked: check ? { code: request.query.code!.trim().toUpperCase(), discount: check.discount, problem: check.problem } : null,
      });
    },
  );

  app.post(
    "/:id/tickets",
    {
      preHandler: [requireAuth, idempotent],
      config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["events"],
        summary: "Book tickets: one per person, each with a name and phone number",
        description:
          "Free bookings are confirmed at once. Paid ones return a checkout link and hold the seats for 20 minutes; unpaid, they go back on sale. " +
          "For a team entry, send `team` and one ticket per player. With `waitlistId`, the seats held for you are used.",
        params: EventParams,
        body: CreateTicketsBody,
        response: { 201: PlacedTickets, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const database = db();
      const userId = request.auth!.userId;
      const back = safeReturn(app, request.body.returnTo);
      if (!(await isModuleLive(database, "events"))) throw new AppError("MODULE_OFF");
      const event = await database.events.findOne({ _id: new ObjectId(request.params.id) });
      if (!event) throw new AppError("NOT_FOUND", "This event isn't on Ruxstar.");
      const business = event.businessId ? await database.businesses.findOne({ _id: event.businessId }, { projection: { suspension: 1 } }) : null;
      if (business?.suspension) throw new AppError("BUSINESS_SUSPENDED");
      const user = await database.users.findOne({ _id: userId }, { projection: { phone: 1, name: 1 } });
      const order = await bookTickets(app, database, event, { id: userId, phone: user?.phone ?? request.body.tickets[0]!.phone, name: user?.name ?? null }, request.body);
      const [view] = await ticketOrders(app, database, [order]);
      const checkoutUrl = order.status === "awaiting_payment" ? eventCheckoutUrl(app, request, order, back) : null;
      return reply.status(201).send(ok(request, { order: view!, checkoutUrl }));
    },
  );

  app.post(
    "/:id/waitlist",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["events"],
        summary: "Join the waitlist for a sold-out ticket type",
        description: "When tickets come back, the next person gets them held for Ruxstar's waitlist hours and a notification. One place per ticket type.",
        params: EventParams,
        body: JoinWaitlistBody,
        response: { 201: WaitOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId;
      const event = await db().events.findOne({ _id: new ObjectId(request.params.id), status: "live" });
      if (!event || event.startsAt.getTime() <= Date.now()) throw new AppError("NOT_FOUND", "This event isn't taking bookings.");
      if (event.vendorId?.equals(userId)) throw new AppError("CONFLICT", "This is your event.");
      if ((await hiddenFrom(db(), [event], userId)).size) throw new AppError("FORBIDDEN", "This event is for the community's members. Join the community to book.");
      const tier = event.tiers.find((t) => t.id === request.body.tierId);
      if (!tier) throw new AppError("VALIDATION_FAILED", "This ticket type isn't on sale.", [{ path: "body/tierId", message: "Not found" }]);
      const quantity = event.team ? 1 : request.body.quantity;
      if (tier.left >= quantity) throw new AppError("CONFLICT", "Those tickets are available. Book them now.");
      const now = new Date();
      const doc: EventWaitDoc = {
        _id: new ObjectId(),
        eventId: event._id,
        tierId: tier.id,
        customerId: userId,
        quantity,
        status: "waiting",
        open: true,
        offeredUntil: null,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await db().eventWaits.insertOne(doc);
      } catch (err) {
        if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", "You're on this waitlist already.");
        throw err;
      }
      return reply.status(201).send(ok(request, await waitView(db(), doc)));
    },
  );

  app.delete(
    "/waitlist/:id",
    {
      preHandler: requireAuth,
      schema: { tags: ["events"], summary: "Leave a waitlist, or let held tickets go", params: WaitParams, response: { 200: Done, ...Errors }, security },
    },
    async (request) => {
      const wait = await db().eventWaits.findOne({ _id: new ObjectId(request.params.id), customerId: request.auth!.userId, open: true });
      if (!wait) throw new AppError("NOT_FOUND", "You're not on this waitlist.");
      await endWait(app, db(), wait, "left");
      return ok(request, { done: true as const });
    },
  );

  app.get(
    "/orders",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Your tickets: upcoming soonest first, or past ones newest first",
        querystring: MyTicketsQuery,
        response: { 200: TicketOrderList, ...Errors },
        security,
      },
    },
    async (request) => {
      const userId = request.auth!.userId;
      const now = new Date();
      const who = await mineOrShared(userId);
      if ((request.query.view ?? "upcoming") === "upcoming") {
        const docs = await db()
          .eventOrders.find({ $and: [who], endsAt: { $gt: now }, status: { $in: ["confirmed", "awaiting_payment"] } })
          .sort({ startsAt: 1, _id: 1 })
          .limit(50)
          .toArray();
        return page(request, await ticketOrders(app, db(), docs, userId), null);
      }
      const { items, nextCursor } = await findPage(db().eventOrders, {
        filter: { $and: [who], $or: [{ endsAt: { $lte: now } }, { status: "cancelled" }] },
        sortField: "startsAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, await ticketOrders(app, db(), items, userId), nextCursor);
    },
  );

  app.get(
    "/orders/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "One booking with its tickets and QR codes",
        description: "While it waits for payment, Cashfree is asked whether it was paid.",
        params: EventParams,
        response: { 200: TicketOrderOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const userId = request.auth!.userId;
      const shared = await db().eventTickets.findOne({ orderId: new ObjectId(request.params.id), "shared.userId": userId, status: { $ne: "awaiting_payment" } }, { projection: { _id: 1 } });
      const found = shared ? await db().eventOrders.findOne({ _id: new ObjectId(request.params.id) }) : null;
      const order = await syncEventPayment(app, db(), found ?? (await mine(userId, request.params.id)));
      return ok(request, (await ticketOrders(app, db(), [order], userId))[0]!);
    },
  );

  for (const change of ["share", "unshare"] as const) {
    app.route({
      method: change === "share" ? "POST" : "DELETE",
      url: "/orders/:id/tickets/:ticketId/share",
      preHandler: requireAuth,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["events"],
        summary: change === "share" ? "Share one of your tickets with someone by their username" : "Stop sharing a ticket",
        description:
          change === "share"
            ? "They're told, and see the ticket and its QR code in their tickets. You see it too, and only you can cancel. Sharing again moves it to the new person."
            : "It leaves their tickets.",
        params: TicketParams,
        ...(change === "share" ? { body: ShareTicketBody } : {}),
        response: { 200: TicketOrderOne, ...Errors },
        security,
      },
      handler: async (request) => {
        const userId = request.auth!.userId;
        const { id, ticketId } = request.params as { id: string; ticketId: string };
        const order = await mine(userId, id);
        if (order.status !== "confirmed" || order.endsAt.getTime() <= Date.now()) throw new AppError("CONFLICT", "Only tickets of a booked, upcoming event can be shared.");
        const ticket = await db().eventTickets.findOne({ _id: new ObjectId(ticketId), orderId: order._id });
        if (!ticket) throw new AppError("NOT_FOUND", "Ticket not found.");
        const to = change === "share" ? await shareTarget(db(), userId, (request.body as { username: string }).username, "body/username") : null;
        const same = to ? ticket.shared?.userId.equals(to) : !ticket.shared;
        if (!same) {
          await db().eventTickets.updateOne({ _id: ticket._id }, { $set: { shared: to && { userId: to, at: new Date() }, updatedAt: new Date() } });
          if (to) await tellShared(app, db(), order, [to]);
        }
        return ok(request, (await ticketOrders(app, db(), [order], userId))[0]!);
      },
    });
  }

  app.post(
    "/orders/:id/pay",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "A fresh checkout link for a booking waiting for payment",
        params: EventParams,
        body: PayTicketsBody,
        response: { 200: CheckoutLinkOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const back = safeReturn(app, request.body.returnTo);
      const order = await syncEventPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      if (order.status !== "awaiting_payment") throw new AppError("ORDER_STATE", order.status === "confirmed" ? "This booking is paid." : "This booking was cancelled.");
      assertNotPending(order.payment);
      return ok(request, { checkoutUrl: eventCheckoutUrl(app, request, order, back) });
    },
  );

  app.post(
    "/orders/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["events"],
        summary: "Cancel a booking",
        description:
          "Unpaid: the seats go back on sale. Paid: a full refund until Ruxstar's refund hours before the start, unless the organiser chose no refunds.",
        params: EventParams,
        response: { 200: TicketOrderOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await mine(request.auth!.userId, request.params.id);
      if (order.status === "cancelled") throw new AppError("ORDER_STATE", "This booking is cancelled already.");
      const event = await db().events.findOne({ _id: order.eventId });
      if (order.status === "confirmed") {
        const until = event ? cancelUntil(event, await eventSettings(db())) : null;
        if (!until) throw new AppError("ORDER_STATE", "The organiser doesn't give refunds for this event.");
        if (until.getTime() <= Date.now()) throw new AppError("ORDER_STATE", "Refunds closed before the event. You can't cancel now.");
      }
      const done = await cancelTickets(
        app,
        db(),
        order,
        { kind: "customer", actor: actorOf(request), ip: request.ip },
        { reason: order.status === "confirmed" ? "You cancelled it." : "You cancelled before paying." },
      );
      return ok(request, (await ticketOrders(app, db(), [done]))[0]!);
    },
  );
};

export default events;
