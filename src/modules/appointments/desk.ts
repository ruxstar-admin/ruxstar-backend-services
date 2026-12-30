import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { ApptBookingDoc, ApptModule, ApptPlaceDoc, TeamPermission } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { addDays, atTime, dayOf } from "../coaching/rules.js";
import { teamAccess } from "../team/team.js";
import {
  ArrivalBody,
  BlockBody,
  BlockResult,
  Board,
  BoardQuery,
  DeskBookingList,
  DeskBookingOne,
  DeskBookingsQuery,
  DeskPlaceList,
  IdParams,
  OwnerCancelBody,
  UnblockBody,
} from "./contracts.js";
import { blockTime, cancelAppt, cancellable, freshAppts, markArrival, permissionOf, unblockTime, type By } from "./orders.js";
import { queueDesk } from "./queue.js";
import { WORDS } from "./rules.js";
import { clockFor, momentOf, runsOf, standing, windowOf } from "./times.js";
import { deskBookingViews } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** The place's desk: its owner, and team members with the module's permissions. Board, blocks, bookings and arrivals. */
export function apptDesk(module: ApptModule): FastifyPluginAsyncTypebox {
  const words = WORDS[module];
  const tags = [module];
  const PERMISSIONS: TeamPermission[] = (["bookings", "block", "cancel", "arrivals"] as const).map((p) => permissionOf(module, p));
  const perm = (what: "bookings" | "block" | "cancel" | "arrivals") => permissionOf(module, what);

  return async (app) => {
    const db = () => requireDatabase(app.db);
    const byOf = (request: FastifyRequest): By => ({ kind: "vendor", actor: actorOf(request), ip: request.ip });

    async function access(request: FastifyRequest, placeId: ObjectId, permission: TeamPermission): Promise<{ place: WithId<ApptPlaceDoc> }> {
      const place = await db().apptPlaces.findOne({ _id: placeId, module });
      const business = place ? await db().businesses.findOne({ _id: place.businessId }, { projection: { ownerId: 1, suspension: 1 } }) : null;
      if (!place || !business) throw new AppError("NOT_FOUND", `${words.place[0]!.toUpperCase()}${words.place.slice(1)} not found.`);
      if (business.ownerId.equals(request.auth!.userId)) {
        if (business.suspension) throw new AppError("BUSINESS_SUSPENDED");
        return { place };
      }
      await teamAccess(db(), request.auth!, { businessId: place.businessId }, permission);
      return { place };
    }
    async function staffAccess(request: FastifyRequest, staffId: string, permission: TeamPermission) {
      const staff = await db().apptStaff.findOne({ _id: new ObjectId(staffId), module, status: { $ne: "removed" } });
      if (!staff) throw new AppError("NOT_FOUND", `${words.staff[0]!.toUpperCase()}${words.staff.slice(1)} not found.`);
      await access(request, staff.placeId, permission);
      return staff;
    }
    async function bookingAccess(request: FastifyRequest, id: string, permission: TeamPermission) {
      const booking = await db().apptBookings.findOne({ _id: new ObjectId(id), module });
      if (!booking) throw new AppError("NOT_FOUND", "Appointment not found.");
      await access(request, booking.placeId, permission);
      return booking;
    }
    const one = async (booking: ApptBookingDoc) => (await deskBookingViews(db(), [booking]))[0]!;
    await app.register(queueDesk(module, access));

    app.get(
      "/places",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: `${words.label} you run: your own, and those whose team gave you ${module} permissions`,
          description: "Team members need to be verified to see them.",
          response: { 200: DeskPlaceList, ...Errors },
          security,
        },
      },
      async (request) => {
        const userId = request.auth!.userId;
        const [owned, jobs] = await Promise.all([
          db().businesses.find({ ownerId: userId, module, suspension: { $exists: false } }, { projection: { _id: 1 } }).toArray(),
          db().employments.find({ userId, status: "active", current: true, permissions: { $in: PERMISSIONS } }, { projection: { businessId: 1, permissions: 1 } }).toArray(),
        ]);
        const held = await db().businesses.find({ _id: { $in: jobs.map((p) => p.businessId) }, suspension: { $exists: true } }, { projection: { _id: 1 } }).toArray();
        const team = request.auth!.kyc.base === "approved" ? jobs.filter((p) => !held.some((h) => h._id.equals(p.businessId))) : [];
        const places = await db()
          .apptPlaces.find({ module, businessId: { $in: [...owned.map((b) => b._id), ...team.map((p) => p.businessId)] }, status: { $ne: "removed" } })
          .sort({ createdAt: 1 })
          .limit(100)
          .toArray();
        const counts = await db()
          .apptStaff.aggregate<{ _id: ObjectId; n: number }>([{ $match: { placeId: { $in: places.map((p) => p._id) }, status: "live" } }, { $group: { _id: "$placeId", n: { $sum: 1 } } }])
          .toArray();
        return page(
          request,
          places.map((p) => {
            const mine = owned.some((b) => b._id.equals(p.businessId));
            return {
              id: p._id.toHexString(),
              module,
              name: p.name,
              business: { id: p.businessId.toHexString(), name: p.businessName },
              status: p.status,
              staff: counts.find((c) => c._id.equals(p._id))?.n ?? 0,
              owner: mine,
              permissions: mine ? PERMISSIONS : (team.find((t) => t.businessId.equals(p.businessId))?.permissions.filter((x) => x.startsWith(`${module}.`)) ?? []),
            };
          }),
          null,
        );
      },
    );

    app.get(
      "/places/:id/board",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: `The day's board: each ${words.staff}'s hours, appointments and blocked time`,
          description: `Today in India when \`date\` is left out. Team members need ${perm("bookings")}.`,
          params: IdParams,
          querystring: BoardQuery,
          response: { 200: Board, ...Errors },
          security,
        },
      },
      async (request) => {
        const { place } = await access(request, new ObjectId(request.params.id), perm("bookings"));
        const now = new Date();
        const date = request.query.date ?? dayOf(now);
        const from = atTime(date, "00:00");
        const to = atTime(addDays(date, 1), "00:00");
        const [staff, bookings, blocks] = await Promise.all([
          db().apptStaff.find({ placeId: place._id, status: { $ne: "removed" } }).sort({ order: 1, _id: 1 }).toArray(),
          db()
            .apptBookings.find({
              placeId: place._id,
              startAt: { $gte: from, $lt: to },
              $or: [{ status: "confirmed" }, { status: "awaiting_payment", holdUntil: { $gt: now } }],
            })
            .sort({ startAt: 1 })
            .toArray(),
          db().apptSlots.find({ placeId: place._id, status: "blocked", seat: { $exists: false }, startAt: { $gte: from, $lt: to } }).toArray(),
        ]);
        const people = await db()
          .users.find({ _id: { $in: [...bookings.map((b) => b.customerId), ...blocks.flatMap((d) => (d.by ? [d.by] : []))] } }, { projection: { phone: 1, name: 1 } })
          .toArray();
        const person = (id: ObjectId | null) => (id ? people.find((u) => u._id.equals(id)) : undefined);
        const totals = { booked: 0, arrived: 0, noShow: 0, blockedMinutes: blocks.filter((b) => standing(b, now)).length * 15 };
        for (const b of bookings) {
          if (b.status !== "confirmed") continue;
          totals.booked++;
          if (b.arrival?.status === "arrived") totals.arrived++;
          if (b.arrival?.status === "no_show") totals.noShow++;
        }
        return ok(request, {
          place: { id: place._id.toHexString(), name: place.name },
          date,
          staff: staff.map((p) => {
            const window = windowOf(place.hours, p.hours, date);
            return {
              id: p._id.toHexString(),
              name: p.name,
              title: p.title,
              status: p.status === "live" ? ("live" as const) : ("paused" as const),
              seats: p.seats ?? 1,
              window: window
                ? { open: clockFor(window.open), close: clockFor(window.close), startAt: momentOf(date, window.open).toISOString(), endAt: momentOf(date, window.close).toISOString() }
                : null,
              bookings: bookings
                .filter((b) => b.staffId.equals(p._id))
                .map((b) => ({
                  id: b._id.toHexString(),
                  orderNo: b.orderNo,
                  customerName: b.customerName,
                  customerPhone: b.status === "confirmed" ? (person(b.customerId)?.phone ?? null) : null,
                  status: b.status,
                  arrival: b.arrival?.status ?? null,
                  services: b.services.map((s) => s.name),
                  startAt: b.startAt.toISOString(),
                  endAt: b.endAt.toISOString(),
                  heldUntil: b.heldUntil.toISOString(),
                  seat: (b.seat ?? 0) + 1,
                  payBy: b.status === "awaiting_payment" && b.holdUntil ? b.holdUntil.toISOString() : null,
                  patient: b.patient ? { name: b.patient.name, age: b.patient.age, gender: b.patient.gender } : null,
                })),
              blocks: runsOf(
                blocks.filter((d) => d.staffId.equals(p._id)),
                (a, b) => a.note === b.note && String(a.by) === String(b.by),
              ).map((r) => ({ startAt: r.startAt.toISOString(), endAt: r.endAt.toISOString(), note: r.first.note, by: person(r.first.by)?.name?.trim() || null })),
            };
          }),
          totals,
        });
      },
    );

    app.post(
      "/time/block",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: `Block a ${words.staff}'s free time, with a note, so nobody can book it`,
          description: `Quarter hours, up to a day at a time. All or none: time that's booked, held or blocked already stops the lot with a CONFLICT naming it. Team members need ${perm("block")}.`,
          body: BlockBody,
          response: { 200: BlockResult, ...Errors },
          security,
        },
      },
      async (request) => {
        const staff = await staffAccess(request, request.body.staffId, perm("block"));
        const done = await blockTime(app, db(), staff, { startAt: request.body.startAt, endAt: request.body.endAt, note: request.body.note?.trim() || null }, byOf(request), module);
        return ok(request, { done });
      },
    );

    app.post(
      "/time/unblock",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: `Unblock a ${words.staff}'s time`,
          description: `Time that isn't blocked is left as it is; \`done\` counts the quarter hours freed. Team members need ${perm("block")}.`,
          body: UnblockBody,
          response: { 200: BlockResult, ...Errors },
          security,
        },
      },
      async (request) => {
        const staff = await staffAccess(request, request.body.staffId, perm("block"));
        return ok(request, { done: await unblockTime(db(), staff, request.body, byOf(request), module) });
      },
    );

    app.get(
      "/places/:id/bookings",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: `A ${words.place}'s appointments: upcoming ones soonest first, or past and all newest first`,
          description: `Team members need ${perm("bookings")}.`,
          params: IdParams,
          querystring: DeskBookingsQuery,
          response: { 200: DeskBookingList, ...Errors },
          security,
        },
      },
      async (request) => {
        const { place } = await access(request, new ObjectId(request.params.id), perm("bookings"));
        const now = new Date();
        const view = request.query.view ?? "upcoming";
        if (view === "upcoming") {
          const docs = await db().apptBookings.find({ placeId: place._id, status: "confirmed", endAt: { $gt: now } }).sort({ startAt: 1, _id: 1 }).limit(200).toArray();
          return page(request, await deskBookingViews(db(), await freshAppts(app, db(), docs)), null);
        }
        const filter: Filter<ApptBookingDoc> =
          view === "past"
            ? { placeId: place._id, status: { $ne: "awaiting_payment" }, $or: [{ endAt: { $lte: now } }, { status: "cancelled" }] }
            : { placeId: place._id };
        const { items, nextCursor } = await findPage(db().apptBookings, { filter, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
        return page(request, await deskBookingViews(db(), await freshAppts(app, db(), items)), nextCursor);
      },
    );

    app.get(
      "/orders/:id",
      {
        preHandler: requireAuth,
        schema: {
          tags,
          summary: `One appointment at your ${words.place}, with the customer's phone`,
          description: `Team members need ${perm("bookings")}.`,
          params: IdParams,
          response: { 200: DeskBookingOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await bookingAccess(request, request.params.id, perm("bookings"));
        const [fresh] = await freshAppts(app, db(), [booking]);
        return ok(request, await one(fresh!));
      },
    );

    app.post(
      "/orders/:id/cancel",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: "Cancel an appointment, refunding the customer in full",
          description: `The platform fee comes back too, and the time is freed. Not once it has ended. Team members need ${perm("cancel")}.`,
          params: IdParams,
          body: OwnerCancelBody,
          response: { 200: DeskBookingOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await bookingAccess(request, request.params.id, perm("cancel"));
        if (booking.status !== "confirmed") throw new AppError("ORDER_STATE", booking.status === "cancelled" ? "This appointment is cancelled already." : "This appointment isn't paid yet.");
        if (!cancellable(booking, "vendor")) throw new AppError("ORDER_STATE", "This appointment is over, so it can't be cancelled.");
        return ok(request, await one(await cancelAppt(app, db(), booking, byOf(request), { reason: request.body.reason.trim() })));
      },
    );

    app.post(
      "/orders/:id/arrival",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: "Mark whether the customer came",
          description: `Arrived from 30 minutes before the start; no-show from the start; until a day after it ends. Marking again changes it. Team members need ${perm("arrivals")}.`,
          params: IdParams,
          body: ArrivalBody,
          response: { 200: DeskBookingOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const booking = await bookingAccess(request, request.params.id, perm("arrivals"));
        return ok(request, await one(await markArrival(db(), booking, request.body.status, byOf(request))));
      },
    );
  };
}
