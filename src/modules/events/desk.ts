import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { EventStaffPermission, EventTicketDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { findPage } from "../../platform/pagination.js";
import { signingKey } from "../pod/orders.js";
import {
  ByHandBody,
  DeskEventList,
  DeskEventOne,
  EventParams,
  ExitResultOne,
  GuestList,
  GuestsQuery,
  LookupList,
  LookupQuery,
  OfflineList,
  ScanBody,
  ScanResultOne,
  SyncBody,
  SyncResult,
  TicketParams,
} from "./contracts.js";
import {
  ALL_STAFF_PERMISSIONS,
  canSeeGuests,
  checkIn,
  checkOut,
  comeBack,
  deskCounts,
  enter,
  entryDay,
  gateAccess,
  gateOf,
  gateSetup,
  leave,
  scanLog,
  scanTicket,
  syncGate,
  teamCan,
  type Desk,
} from "./gate.js";
import insightRoutes from "./insights.js";
import { auditScope, businessView, daysOf, hostView, lastFour, readQr, sha256 } from "./rules.js";
import staffRoutes from "./staff.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
/**
 * The gate: the owner and people on the team allowed to scan, or a community's admins and posters for its events, check
 * tickets in, online or offline.
 */
const desk: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  /** The organiser, the business's team or someone added to this event sees it; a phone at the gate asking for it counts as signed in. */
  const deskView = async (desk: Desk) => {
    const { event, role, can, staff } = desk;
    const days = daysOf(event);
    const now = new Date();
    return {
      id: event._id.toHexString(),
      title: event.title,
      business: businessView(event),
      host: hostView(event),
      startsAt: event.startsAt.toISOString(),
      endsAt: event.endsAt.toISOString(),
      venueName: event.venue?.name ?? null,
      photo: event.photo ? { url: event.photo.url, width: event.photo.width, height: event.photo.height } : null,
      today: days.includes(entryDay(event, now)) && event.status === "live" && !event.online,
      days,
      counts: await deskCounts(db(), event),
      canSeeGuests: canSeeGuests(desk),
      role,
      can,
      gate: gateSetup(event),
      mine: staff && {
        id: staff._id.toHexString(),
        gateId: staff.gateId,
        from: staff.from?.toISOString() ?? null,
        until: staff.until?.toISOString() ?? null,
        dutySince: staff.dutySince?.toISOString() ?? null,
      },
    };
  };
  const SCAN: EventStaffPermission[] = ["scan.entry", "scan.exit"];

  const ticketOfQr = async (qr: string) => {
    const ticketId = readQr(key, qr);
    return ticketId ? db().eventTickets.findOne({ _id: ticketId }) : null;
  };

  await app.register(staffRoutes);
  await app.register(insightRoutes);

  app.get(
    "/",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Events you can check people in at, soonest first",
        description:
          "Your own events, those of businesses where you're on the team with “Scan tickets”, those of communities where you're an admin or poster, " +
          "and events you were added to as staff. " +
          "Online events have nothing to scan.",
        response: { 200: DeskEventList, ...Errors },
        security,
      },
    },
    async (request) => {
      const userId = request.auth!.userId;
      const now = new Date();
      const [owned, places, runs, added] = await Promise.all([
        db().businesses.find({ ownerId: userId, module: "events", suspension: { $exists: false } }, { projection: { _id: 1 } }).toArray(),
        db().employments.find({ userId, status: "active", current: true, permissions: "tickets.scan" }, { projection: { businessId: 1, permissions: 1 } }).toArray(),
        db().communityMembers.find({ userId, role: { $in: ["admin", "poster"] } }, { projection: { communityId: 1 } }).toArray(),
        db().eventStaff.find({ userId, status: "active", current: true, $or: [{ until: null }, { until: { $gt: now } }] }).toArray(),
      ]);
      const ownedIds = owned.map((b) => b._id);
      const teamIds = places.map((p) => p.businessId);
      const held = await db().businesses.find({ _id: { $in: teamIds }, suspension: { $exists: true } }, { projection: { _id: 1 } }).toArray();
      const ids = [...ownedIds, ...teamIds.filter((id) => !held.some((h) => h._id.equals(id)))];
      const events = await db()
        .events.find({
          $or: [
            { businessId: { $in: ids }, online: null },
            { "community.id": { $in: runs.map((r) => r.communityId) }, online: null },
            { _id: { $in: added.map((a) => a.eventId) } },
          ],
          status: "live",
          endsAt: { $gt: now },
        })
        .sort({ startsAt: 1 })
        .limit(30)
        .toArray();
      const verified = request.auth!.kyc.base === "approved";
      const views = await Promise.all(
        events.map((event) => {
          const mine = event.community
            ? runs.some((r) => r.communityId.equals(event.community!.id))
            : ownedIds.some((id) => id.equals(event.businessId!));
          if (mine) return deskView({ event, role: "owner", can: ALL_STAFF_PERMISSIONS, staff: null, verified: true });
          const staff = added.find((a) => a.eventId.equals(event._id)) ?? null;
          const place = event.businessId ? places.find((p) => p.businessId.equals(event.businessId!)) : null;
          return deskView({ event, role: "team", can: staff?.permissions ?? teamCan(place?.permissions ?? []), staff, verified });
        }),
      );
      return page(request, views, null);
    },
  );

  app.get(
    "/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "One event at the gate, with today's count",
        description: "Poll it every 10 seconds or so for the live count; it's two counts on indexes.",
        params: EventParams,
        response: { 200: DeskEventOne, ...Errors },
        security,
      },
    },
    async (request) => {
      // Someone whose shift hasn't started still sees the event and when it starts.
      const desk = await gateAccess(request, request.params.id, []);
      if (!desk.can.length) throw new AppError("FORBIDDEN", "The organiser hasn't given you this.");
      if (desk.staff) {
        const now = new Date();
        await db().eventStaff.updateOne(
          { _id: desk.staff._id, $or: [{ seenAt: null }, { seenAt: { $lt: new Date(now.getTime() - 60_000) } }] },
          { $set: { seenAt: now } },
        );
      }
      return ok(request, await deskView(desk));
    },
  );

  app.post(
    "/:id/scan",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 600, timeWindow: 60_000 } },
      schema: {
        tags: ["events"],
        summary: "Check in the ticket the camera read",
        params: EventParams,
        body: ScanBody,
        response: { 200: ScanResultOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["scan.entry"]);
      const gateId = gateOf(desk, request.body.gateId);
      const result = await checkIn(db(), desk.event, await ticketOfQr(request.body.qr), { by: request.auth!.userId, manual: false, gateId });
      return ok(request, { ...result, counts: await deskCounts(db(), desk.event) });
    },
  );

  app.post(
    "/:id/scan-out",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 600, timeWindow: 60_000 } },
      schema: {
        tags: ["events"],
        summary: "Record someone leaving",
        description: "Only for events whose organiser turned exits on.",
        params: EventParams,
        body: ScanBody,
        response: { 200: ExitResultOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["scan.exit"]);
      const gateId = gateOf(desk, request.body.gateId);
      const result = await checkOut(db(), desk.event, await ticketOfQr(request.body.qr), { by: request.auth!.userId, manual: false, gateId });
      return ok(request, { ...result, counts: await deskCounts(db(), desk.event) });
    },
  );

  app.get(
    "/:id/lookup",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        tags: ["events"],
        summary: "Find tickets by their six letters or the holder's phone number",
        description: "For a phone that won't scan. Checking someone in from here is recorded as by hand.",
        params: EventParams,
        querystring: LookupQuery,
        response: { 200: LookupList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, [...SCAN, "guests"]);
      const q = request.query.q.trim().toUpperCase().replace(/\s+/g, "");
      const phone = q.replace(/^\+?91/, "");
      const filter: Filter<EventTicketDoc> = /^[6-9]\d{9}$/.test(phone) ? { eventId: event._id, "holder.phone": phone } : { eventId: event._id, code: q };
      const tickets = await db().eventTickets.find(filter).limit(20).toArray();
      const day = entryDay(event, new Date());
      return page(
        request,
        tickets.map((t) => ({
          ...scanTicket(t),
          phone: lastFour(t.holder.phone),
          status: t.status,
          inToday: t.checkIns.find((c) => c.day === day)?.at.toISOString() ?? null,
          inside: Boolean(t.inside?.in),
        })),
        null,
      );
    },
  );

  app.post(
    "/:id/tickets/:ticketId/check-in",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Check a ticket in by hand",
        description: "Recorded with who did it, for the organiser.",
        params: TicketParams,
        body: ByHandBody,
        response: { 200: ScanResultOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["scan.entry"]);
      const { event } = desk;
      const gateId = gateOf(desk, request.body?.gateId);
      const ticket = await db().eventTickets.findOne({ _id: new ObjectId(request.params.ticketId), eventId: event._id });
      const result = await checkIn(db(), event, ticket, { by: request.auth!.userId, manual: true, gateId });
      if (result.result === "ok") {
        await writeAudit(db(), {
          actor: actorOf(request),
          scope: auditScope(event),
          action: "event_ticket.check_in",
          target: { type: "event_ticket", id: ticket!._id },
          diff: { manual: { from: null, to: true } },
          ip: request.ip,
        });
      }
      return ok(request, { ...result, counts: await deskCounts(db(), event) });
    },
  );

  app.post(
    "/:id/tickets/:ticketId/check-out",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Record someone leaving, by hand",
        params: TicketParams,
        body: ByHandBody,
        response: { 200: ExitResultOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["scan.exit"]);
      const gateId = gateOf(desk, request.body?.gateId);
      const ticket = await db().eventTickets.findOne({ _id: new ObjectId(request.params.ticketId), eventId: desk.event._id });
      const result = await checkOut(db(), desk.event, ticket, { by: request.auth!.userId, manual: true, gateId });
      return ok(request, { ...result, counts: await deskCounts(db(), desk.event) });
    },
  );

  app.get(
    "/:id/offline",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        tags: ["events"],
        summary: "Every ticket for checking in without a connection",
        description:
          "About 200 bytes a ticket. Each QR code is matched by its SHA-256, so the codes themselves never leave Ruxstar. " +
          "Send what was scanned to /sync once back online.",
        params: EventParams,
        response: { 200: OfflineList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, SCAN);
      const day = entryDay(event, new Date());
      const tickets = await db()
        .eventTickets.find(
          { eventId: event._id, status: { $in: ["valid", "cancelled"] } },
          { projection: { hash: 1, code: 1, "holder.name": 1, "holder.phone": 1, tierName: 1, status: 1, checkIns: 1, inside: 1 } },
        )
        .limit(50_000)
        .toArray();
      return ok(request, {
        eventId: event._id.toHexString(),
        day,
        at: new Date().toISOString(),
        gate: gateSetup(event),
        tickets: tickets.map((t) => ({
          h: t.hash,
          id: t._id.toHexString(),
          c: t.code,
          n: t.holder.name,
          t: t.tierName,
          p: t.holder.phone ? sha256(t.holder.phone) : "",
          s: t.status === "valid" ? ("v" as const) : ("x" as const),
          i: t.checkIns.find((c) => c.day === day)?.at.toISOString() ?? null,
          o: t.inside?.in === false,
        })),
      });
    },
  );

  app.post(
    "/:id/sync",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        tags: ["events"],
        summary: "Send check-ins made offline",
        description:
          "Up to 500 at once, in the order they happened. A ticket let in as new on two phones comes back as a clash and is flagged for the organiser.",
        params: EventParams,
        body: SyncBody,
        response: { 200: SyncResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, SCAN);
      const { event } = desk;
      const userId = request.auth!.userId;
      const scans = [...request.body.scans].sort((a, b) => a.at.localeCompare(b.at));
      const tickets = await db()
        .eventTickets.find({ eventId: event._id, _id: { $in: scans.map((s) => new ObjectId(s.ticketId)) } })
        .toArray();
      const days = daysOf(event);
      const now = Date.now();
      let saved = 0;
      const clashes: Static<typeof SyncResult>["data"]["clashes"] = [];
      for (const scan of scans) {
        const ticket = tickets.find((t) => t._id.toHexString() === scan.ticketId);
        const at = new Date(Math.min(new Date(scan.at).getTime(), now));
        const day = entryDay(event, at);
        const out = scan.kind === "exit";
        if (!ticket || !days.includes(day) || (!out && ticket.status !== "valid")) continue;
        if (!desk.can.includes(out ? "scan.exit" : "scan.entry")) continue;
        // Sent before, but the phone never heard back.
        if (await db().eventScans.findOne({ eventId: event._id, ticketId: ticket._id, by: userId, at }, { projection: { _id: 1 } })) continue;
        const gateId = syncGate(desk, scan.gateId);
        const how = { by: userId, manual: scan.manual, gateId, at, offline: true };
        const log = (kind: "duplicate" | "refused", reason: string) => db().eventScans.insertOne(scanLog(event, ticket, how, kind, reason));
        if (out) {
          if (!event.gate?.exits) continue;
          if (await leave(db(), event, ticket, how)) saved++;
          else await log("refused", "Scanned out with no entry on record.");
          continue;
        }
        if (await enter(db(), event, ticket, how)) {
          saved++;
          continue;
        }
        if (event.gate?.exits && event.gate.reentry && (await comeBack(db(), event, ticket, how))) {
          saved++;
          continue;
        }
        const first = (await db().eventTickets.findOne({ _id: ticket._id }, { projection: { checkIns: 1 } }))?.checkIns.find((c) => c.day === day);
        if (scan.fresh && first && !(first.by.equals(userId) && Math.abs(first.at.getTime() - at.getTime()) < 60_000)) {
          await db().eventTickets.updateOne({ _id: ticket._id }, { $push: { clashes: { day, at, by: userId } } });
          await log("duplicate", "Let in on two phones while offline.");
          clashes.push({ ticketId: scan.ticketId, name: ticket.holder.name, code: ticket.code, firstAt: first.at.toISOString() });
        }
      }
      return ok(request, { saved, clashes, counts: await deskCounts(db(), event) });
    },
  );

  app.get(
    "/:id/guests",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "The guest list: everyone, who's arrived today, or who hasn't",
        description: "For the owner, and people on the team with “See the guest list”.",
        params: EventParams,
        querystring: GuestsQuery,
        response: { 200: GuestList, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["guests"]);
      const day = entryDay(desk.event, new Date());
      const view = request.query.view ?? "all";
      const filter: Filter<EventTicketDoc> = { eventId: desk.event._id, status: "valid" };
      if (view === "arrived") filter["checkIns.day"] = day;
      if (view === "not_arrived") filter["checkIns.day"] = { $ne: day };
      if (view === "inside") filter["inside.in"] = true;
      if (view === "doubles") filter["clashes.0"] = { $exists: true };
      const { items, nextCursor } = await findPage(db().eventTickets, { filter, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
      const byIds = [...new Set(items.flatMap((t) => t.checkIns.filter((c) => c.day === day).map((c) => c.by.toHexString())))];
      const people = await db()
        .users.find({ _id: { $in: byIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1, username: 1 } })
        .toArray();
      return page(
        request,
        items.map((t) => {
          const today = t.checkIns.find((c) => c.day === day);
          const who = today ? people.find((p) => p._id.equals(today.by)) : null;
          return {
            ...scanTicket(t),
            phone: t.holder.phone,
            inToday: today?.at.toISOString() ?? null,
            by: who ? (who.name ?? (who.username ? `@${who.username}` : null)) : null,
            manual: Boolean(today?.manual),
            clash: view === "doubles" || t.clashes.some((c) => c.day === day),
            inside: Boolean(t.inside?.in),
          };
        }),
        nextCursor,
      );
    },
  );
};

export default desk;
