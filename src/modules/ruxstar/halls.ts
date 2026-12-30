import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { HallBookingDoc, HallVenueDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { ConsoleDepositList, ConsoleDepositOne, ConsoleDepositsQuery, DecideDepositBody, ConsoleVenueList, ConsoleVenueOne, ConsoleVenuesQuery, IdParams, TakeDownBody, TakeDownResult } from "../halls/contracts.js";
import { decideDeposit, takeDownVenue } from "../halls/orders.js";
import { hallsSettings } from "../halls/rules.js";
import { depositView, vendorVenueView, venueCards } from "../halls/views.js";
import { escapeRegex } from "../pod/shops.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** Function hall venues in the console. Venues go live without review; staff can take one down, which refunds every booking still to come. */
const hallsConsole: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const find = async (id: string) => {
    const venue = await db().hallVenues.findOne({ _id: new ObjectId(id) });
    if (!venue) throw new AppError("NOT_FOUND", "Venue not found.");
    return venue;
  };

  app.get(
    "/halls/venues",
    {
      preHandler: requireRuxstar("businesses.view", "list"),
      schema: { tags: ["ruxstar"], summary: "Every function hall venue, newest first", querystring: ConsoleVenuesQuery, response: { 200: ConsoleVenueList, ...Errors }, security },
    },
    async (request) => {
      const { status, q, cursor, limit } = request.query;
      const filter: Filter<HallVenueDoc> = {};
      if (status) filter.status = status;
      if (q?.trim()) {
        const found = { $regex: escapeRegex(q.trim()), $options: "i" };
        filter.$or = [{ name: found }, { businessName: found }];
      }
      Object.assign(filter, await onlyMine(request));
      const { items, nextCursor } = await findPage(db().hallVenues, { filter, sortField: "createdAt", cursor, limit });
      const cards = await venueCards(db(), items);
      return page(
        request,
        items.map((v, i) => ({
          ...cards[i]!,
          status: v.status,
          vendorId: v.vendorId.toHexString(),
          removal: v.removal ? { reason: v.removal.reason, at: v.removal.at.toISOString() } : null,
          createdAt: v.createdAt.toISOString(),
        })),
        nextCursor,
      );
    },
  );

  app.get(
    "/halls/venues/:id",
    {
      preHandler: requireRuxstar("businesses.view", { in: "hallVenues" }),
      schema: { tags: ["ruxstar"], summary: "One venue, with its halls, packages and booking counts", params: IdParams, response: { 200: ConsoleVenueOne, ...Errors }, security },
    },
    async (request) => {
      const venue = await find(request.params.id);
      const [view, upcoming, total, cancelled] = await Promise.all([
        vendorVenueView(db(), venue, await hallsSettings(db()), venue.status === "removed" ? "Ruxstar took this venue down." : "Seen from the console."),
        db().hallBookings.countDocuments({ venueId: venue._id, status: "confirmed", endAt: { $gt: new Date() } }),
        db().hallBookings.countDocuments({ venueId: venue._id, status: { $ne: "awaiting_payment" } }),
        db().hallBookings.countDocuments({ venueId: venue._id, status: "cancelled" }),
      ]);
      return ok(request, { venue: view, bookings: { upcoming, total, cancelled } });
    },
  );

  const depositRow = (b: HallBookingDoc) => ({
    id: b._id.toHexString(),
    orderNo: b.orderNo,
    venue: { id: b.venueId.toHexString(), name: b.venueName },
    hall: b.hallName,
    business: { id: b.businessId.toHexString(), name: b.businessName },
    customer: { id: b.customerId.toHexString(), name: b.customerName },
    endAt: b.endAt.toISOString(),
    deposit: depositView(b.deposit!),
  });

  app.get(
    "/halls/deposits",
    {
      preHandler: requireRuxstar("orders.view", "list"),
      schema: {
        tags: ["ruxstar"],
        summary: "Hall deposits a venue asked to keep for damage: waiting for a decision, or decided",
        querystring: ConsoleDepositsQuery,
        response: { 200: ConsoleDepositList, ...Errors },
        security,
      },
    },
    async (request) => {
      const open = (request.query.view ?? "open") === "open";
      const docs = await db()
        .hallBookings.find({ "deposit.claim.at": { $type: "date" }, "deposit.state": open ? "claimed" : "returned", ...(await onlyMine(request)) })
        .sort({ "deposit.claim.at": open ? 1 : -1 })
        .limit(100)
        .toArray();
      return page(request, docs.map(depositRow), null);
    },
  );

  app.post(
    "/halls/deposits/:id/decide",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "hallBookings" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Decide a damaged hall's deposit: what the venue keeps, the rest refunded to the customer",
        description: "Once. The venue's part goes to its available balance, with no commission. Both sides are told, with your note.",
        params: IdParams,
        body: DecideDepositBody,
        response: { 200: ConsoleDepositOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await db().hallBookings.findOne({ _id: new ObjectId(request.params.id), deposit: { $exists: true } });
      if (!booking) throw new AppError("NOT_FOUND", "Booking not found.");
      const by = { kind: "staff" as const, actor: actorOf(request), ip: request.ip };
      return ok(request, depositRow(await decideDeposit(app, db(), booking, { keep: request.body.keep, note: request.body.note.trim() }, by)));
    },
  );

  app.post(
    "/halls/venues/:id/take-down",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "hallVenues" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Take a venue down",
        description:
          "It leaves the listings, every booking still to come is cancelled and everything paid on it refunded, platform fee included, and open site " +
          "visits are called off; the owner and customers are told why. Events already over aren't refunded automatically. It can't be undone.",
        params: IdParams,
        body: TakeDownBody,
        response: { 200: TakeDownResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const venue = await find(request.params.id);
      const refunded = await takeDownVenue(app, db(), venue, { kind: "staff", actor: actorOf(request), ip: request.ip }, request.body.reason.trim());
      const after = (await db().hallVenues.findOne({ _id: venue._id }))!;
      return ok(request, { venue: await vendorVenueView(db(), after, await hallsSettings(db())), refunded });
    },
  );
};

export default hallsConsole;
