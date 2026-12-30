import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { HallBookingDoc, HallHalf, HallVenueDoc, HallVisitDoc, TeamPermission } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { dayOf } from "../coaching/rules.js";
import { teamAccess } from "../team/team.js";
import {
  AcceptVisitBody,
  BlockBody,
  BlockResult,
  CalendarQuery,
  DeclineVisitBody,
  DepositClaimBody,
  DeskBookingList,
  DeskBookingOne,
  DeskBookingsQuery,
  DeskCalendar,
  DeskVenueList,
  IdParams,
  OwnerCancelBody,
  UnblockBody,
  UnpaidCancelBody,
  VisitList,
  VisitOne,
  VisitsQuery,
} from "./contracts.js";
import { blockSession, cancelHall, cancellable, claimDeposit, dueOf, freshHalls, overdue, permissionOf, unblockSession, type By } from "./orders.js";
import { daysOf, standing } from "./sessions.js";
import { acceptVisit, declineVisit } from "./visits.js";
import { bookableHall, deskBookingViews, hallView, visitView } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const tags = ["halls"];
const PERMISSIONS: TeamPermission[] = (["bookings", "block", "cancel", "visits"] as const).map(permissionOf);
const perm = permissionOf;

/** The venue's desk: its owner, and team members with the halls permissions. Calendar, blocks, bookings and site visits. */
const hallsDesk: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const byOf = (request: FastifyRequest): By => ({ kind: "vendor", actor: actorOf(request), ip: request.ip });

  async function access(request: FastifyRequest, venueId: ObjectId, permission: TeamPermission): Promise<{ venue: WithId<HallVenueDoc> }> {
    const venue = await db().hallVenues.findOne({ _id: venueId });
    const business = venue ? await db().businesses.findOne({ _id: venue.businessId }, { projection: { ownerId: 1, suspension: 1 } }) : null;
    if (!venue || !business) throw new AppError("NOT_FOUND", "Venue not found.");
    if (business.ownerId.equals(request.auth!.userId)) {
      if (business.suspension) throw new AppError("BUSINESS_SUSPENDED");
      return { venue };
    }
    await teamAccess(db(), request.auth!, { businessId: venue.businessId }, permission);
    return { venue };
  }
  async function hallAccess(request: FastifyRequest, hallId: string, permission: TeamPermission) {
    const hall = await db().halls.findOne({ _id: new ObjectId(hallId), status: { $ne: "removed" } });
    if (!hall) throw new AppError("NOT_FOUND", "Hall not found.");
    await access(request, hall.venueId, permission);
    return hall;
  }
  async function bookingAccess(request: FastifyRequest, id: string, permission: TeamPermission) {
    const booking = await db().hallBookings.findOne({ _id: new ObjectId(id) });
    if (!booking) throw new AppError("NOT_FOUND", "Booking not found.");
    await access(request, booking.venueId, permission);
    return booking;
  }
  async function visitAccess(request: FastifyRequest, id: string): Promise<WithId<HallVisitDoc>> {
    const visit = await db().hallVisits.findOne({ _id: new ObjectId(id) });
    if (!visit) throw new AppError("NOT_FOUND", "Visit not found.");
    await access(request, visit.venueId, perm("visits"));
    return visit;
  }
  const one = async (booking: HallBookingDoc) => (await deskBookingViews(db(), [booking]))[0]!;

  app.get(
    "/venues",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Venues you run: your own, and those whose team gave you halls permissions",
        description: "Team members need to be verified to see them.",
        response: { 200: DeskVenueList, ...Errors },
        security,
      },
    },
    async (request) => {
      const userId = request.auth!.userId;
      const [owned, jobs] = await Promise.all([
        db().businesses.find({ ownerId: userId, module: "halls", suspension: { $exists: false } }, { projection: { _id: 1 } }).toArray(),
        db().employments.find({ userId, status: "active", current: true, permissions: { $in: PERMISSIONS } }, { projection: { businessId: 1, permissions: 1 } }).toArray(),
      ]);
      const held = await db().businesses.find({ _id: { $in: jobs.map((p) => p.businessId) }, suspension: { $exists: true } }, { projection: { _id: 1 } }).toArray();
      const team = request.auth!.kyc.base === "approved" ? jobs.filter((p) => !held.some((h) => h._id.equals(p.businessId))) : [];
      const venues = await db()
        .hallVenues.find({ businessId: { $in: [...owned.map((b) => b._id), ...team.map((p) => p.businessId)] }, status: { $ne: "removed" } })
        .sort({ createdAt: 1 })
        .limit(100)
        .toArray();
      const counts = await db()
        .halls.aggregate<{ _id: ObjectId; n: number }>([{ $match: { venueId: { $in: venues.map((v) => v._id) }, status: "live" } }, { $group: { _id: "$venueId", n: { $sum: 1 } } }])
        .toArray();
      return page(
        request,
        venues.map((v) => {
          const mine = owned.some((b) => b._id.equals(v.businessId));
          return {
            id: v._id.toHexString(),
            name: v.name,
            business: { id: v.businessId.toHexString(), name: v.businessName },
            status: v.status,
            halls: counts.find((c) => c._id.equals(v._id))?.n ?? 0,
            owner: mine,
            permissions: mine ? PERMISSIONS : (team.find((t) => t.businessId.equals(v.businessId))?.permissions.filter((x) => x.startsWith("halls.")) ?? []),
          };
        }),
        null,
      );
    },
  );

  app.get(
    "/venues/:id/calendar",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "A venue's month: each hall's mornings and evenings, free, held, booked or blocked",
        description: `This month in India when \`month\` is left out. A full day takes both halves. Team members need ${perm("bookings")}.`,
        params: IdParams,
        querystring: CalendarQuery,
        response: { 200: DeskCalendar, ...Errors },
        security,
      },
    },
    async (request) => {
      const { venue } = await access(request, new ObjectId(request.params.id), perm("bookings"));
      const now = new Date();
      const month = request.query.month ?? dayOf(now).slice(0, 7);
      const days = daysOf(month);
      const [halls, slots] = await Promise.all([
        db().halls.find({ venueId: venue._id, status: { $ne: "removed" } }).sort({ order: 1, _id: 1 }).toArray(),
        db().hallSlots.find({ venueId: venue._id, day: { $gte: days[0]!, $lte: days[days.length - 1]! } }).toArray(),
      ]);
      const live = slots.filter((s) => standing(s, now));
      const ids = [...new Set(live.flatMap((s) => (s.bookingId ? [s.bookingId.toHexString()] : [])))].map((id) => new ObjectId(id));
      const [bookings, people] = await Promise.all([
        ids.length ? db().hallBookings.find({ _id: { $in: ids } }).toArray() : Promise.resolve([]),
        db()
          .users.find({ _id: { $in: live.flatMap((s) => (s.by ? [s.by] : [])) } }, { projection: { name: 1 } })
          .toArray(),
      ]);
      const totals = { booked: bookings.filter((b) => b.status === "confirmed").length, blocked: live.filter((s) => s.status === "blocked").length };
      const half = (hallId: ObjectId, day: string, which: HallHalf) => {
        const s = live.find((x) => x.hallId.equals(hallId) && x.day === day && x.half === which);
        if (!s) return { state: "free" as const, session: null, booking: null, note: null, by: null };
        const b = s.bookingId ? bookings.find((x) => x._id.equals(s.bookingId!)) : undefined;
        return {
          state: s.status,
          session: s.session,
          booking: b ? { id: b._id.toHexString(), orderNo: b.orderNo, customerName: b.customerName, guests: b.guests, status: b.status, due: dueOf(b), overdue: overdue(b, now) } : null,
          note: s.status === "blocked" ? s.note : null,
          by: s.status === "blocked" && s.by ? (people.find((u) => u._id.equals(s.by!))?.name?.trim() || null) : null,
        };
      };
      return ok(request, {
        venue: { id: venue._id.toHexString(), name: venue.name },
        month,
        halls: halls.map((h) => ({
          id: h._id.toHexString(),
          name: h.name,
          status: h.status === "live" ? ("live" as const) : ("paused" as const),
          sessions: hallView(h).sessions,
          days: days.map((date) => ({ date, am: half(h._id, date, "am"), pm: half(h._id, date, "pm") })),
        })),
        totals,
      });
    },
  );

  app.post(
    "/block",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Block a hall's free date and session, with a note, so nobody can book it",
        description: `A full day blocks both halves, or neither: a half that's booked, held or blocked stops it with a CONFLICT. Team members need ${perm("block")}.`,
        body: BlockBody,
        response: { 200: BlockResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const hall = await hallAccess(request, request.body.hallId, perm("block"));
      if (!bookableHall({ status: "live", sessions: hall.sessions })) throw new AppError("CONFLICT", `${hall.name} has no sessions to block.`);
      const done = await blockSession(app, db(), hall, { date: request.body.date, session: request.body.session, note: request.body.note?.trim() || null }, byOf(request));
      return ok(request, { done });
    },
  );

  app.post(
    "/unblock",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Unblock a hall's date and session",
        description: `Halves that aren't blocked are left as they are; \`done\` counts the halves freed. Team members need ${perm("block")}.`,
        body: UnblockBody,
        response: { 200: BlockResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const hall = await hallAccess(request, request.body.hallId, perm("block"));
      return ok(request, { done: await unblockSession(db(), hall, request.body, byOf(request)) });
    },
  );

  app.get(
    "/venues/:id/bookings",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "A venue's bookings: upcoming ones soonest first, or past and all newest first",
        description: `Team members need ${perm("bookings")}.`,
        params: IdParams,
        querystring: DeskBookingsQuery,
        response: { 200: DeskBookingList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { venue } = await access(request, new ObjectId(request.params.id), perm("bookings"));
      const now = new Date();
      const view = request.query.view ?? "upcoming";
      if (view === "upcoming") {
        const docs = await db().hallBookings.find({ venueId: venue._id, status: "confirmed", endAt: { $gt: now } }).sort({ startAt: 1, _id: 1 }).limit(200).toArray();
        return page(request, await deskBookingViews(db(), await freshHalls(app, db(), docs)), null);
      }
      const filter: Filter<HallBookingDoc> =
        view === "past" ? { venueId: venue._id, status: { $ne: "awaiting_payment" }, $or: [{ endAt: { $lte: now } }, { status: "cancelled" }] } : { venueId: venue._id };
      const { items, nextCursor } = await findPage(db().hallBookings, { filter, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, await deskBookingViews(db(), await freshHalls(app, db(), items)), nextCursor);
    },
  );

  app.get(
    "/orders/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "One booking at your venue",
        description: `The customer's phone shows once the advance is paid. Team members need ${perm("bookings")}.`,
        params: IdParams,
        response: { 200: DeskBookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await bookingAccess(request, request.params.id, perm("bookings"));
      const [fresh] = await freshHalls(app, db(), [booking]);
      return ok(request, await one(fresh!));
    },
  );

  app.post(
    "/orders/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Cancel a booking, refunding everything paid",
        description: `The platform fee comes back too, and the date is freed. Not once the event has ended. Team members need ${perm("cancel")}.`,
        params: IdParams,
        body: OwnerCancelBody,
        response: { 200: DeskBookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await bookingAccess(request, request.params.id, perm("cancel"));
      if (booking.status !== "confirmed") throw new AppError("ORDER_STATE", booking.status === "cancelled" ? "This booking is cancelled already." : "This booking isn't paid yet.");
      if (!cancellable(booking, "vendor")) throw new AppError("ORDER_STATE", "This event is over, so it can't be cancelled.");
      return ok(request, await one(await cancelHall(app, db(), booking, byOf(request), { reason: request.body.reason.trim() })));
    },
  );

  app.post(
    "/orders/:id/deposit-claim",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Report damage, to keep some or all of the deposit",
        description: `Once, in the 48 hours after the event. The customer is told, and Ruxstar decides what you keep; the rest goes back. Team members need ${perm("cancel")}.`,
        params: IdParams,
        body: DepositClaimBody,
        response: { 200: DeskBookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await bookingAccess(request, request.params.id, perm("cancel"));
      return ok(request, await one(await claimDeposit(app, db(), booking, { amount: request.body.amount, reason: request.body.reason.trim() }, byOf(request))));
    },
  );

  app.post(
    "/orders/:id/cancel-unpaid",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Cancel a booking whose balance wasn't paid by its due date",
        description:
          "The customer gets back what cancelling it themselves today would give, by the booking's refund rule; the rest stays with the venue " +
          `as for a customer's cancellation. Only once the balance is overdue, and before the event ends. Team members need ${perm("cancel")}.`,
        params: IdParams,
        body: UnpaidCancelBody,
        response: { 200: DeskBookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const booking = await bookingAccess(request, request.params.id, perm("cancel"));
      if (booking.status !== "confirmed") throw new AppError("ORDER_STATE", booking.status === "cancelled" ? "This booking is cancelled already." : "This booking isn't paid yet.");
      if (!overdue(booking)) throw new AppError("ORDER_STATE", dueOf(booking) ? "The balance isn't overdue yet." : "Nothing is left to pay on this booking.");
      const reason = request.body.reason?.trim() || "The balance wasn't paid by its due date.";
      return ok(request, await one(await cancelHall(app, db(), booking, byOf(request), { reason, unpaidBalance: true })));
    },
  );

  app.get(
    "/venues/:id/visits",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "A venue's site visit requests: open ones soonest first, or all newest first",
        description: `Open: waiting for an answer, or accepted and still to come. Team members need ${perm("visits")}.`,
        params: IdParams,
        querystring: VisitsQuery,
        response: { 200: VisitList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { venue } = await access(request, new ObjectId(request.params.id), perm("visits"));
      const now = new Date();
      if ((request.query.view ?? "open") === "open") {
        const docs = await db().hallVisits.find({ venueId: venue._id, open: true, day: { $gte: dayOf(now) } }).sort({ day: 1, from: 1, _id: 1 }).limit(200).toArray();
        return page(request, docs.map((v) => visitView(v, now)), null);
      }
      const { items, nextCursor } = await findPage(db().hallVisits, { filter: { venueId: venue._id }, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, items.map((v) => visitView(v, now)), nextCursor);
    },
  );

  app.post(
    "/visits/:id/accept",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Accept a site visit, at the time asked or another",
        description: `Send \`date\`, \`from\` or \`to\` to move it; the customer is told. Team members need ${perm("visits")}.`,
        params: IdParams,
        body: AcceptVisitBody,
        response: { 200: VisitOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const visit = await visitAccess(request, request.params.id);
      return ok(request, visitView(await acceptVisit(app, db(), visit, request.body, byOf(request))));
    },
  );

  app.post(
    "/visits/:id/decline",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Decline a site visit, with a note for the customer",
        description: `Requested or accepted. Team members need ${perm("visits")}.`,
        params: IdParams,
        body: DeclineVisitBody,
        response: { 200: VisitOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const visit = await visitAccess(request, request.params.id);
      return ok(request, visitView(await declineVisit(app, db(), visit, request.body.note.trim(), byOf(request))));
    },
  );
};

export default hallsDesk;
