import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { CommunityDoc, EventCommunity, EventDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import {
  BookingList,
  BookingsQuery,
  CancelEventBody,
  CheckInBody,
  CommunityEventBody,
  CommunityEventList,
  CommunityEventParams,
  CommunityEventPatch,
  ScanResultOne,
  VendorEventOne,
} from "../events/contracts.js";
import { checkIn, deskCounts } from "../events/gate.js";
import {
  bookingsOf,
  cancelByOrganiser,
  createEvent,
  deleteDraft,
  hostGaps,
  isPaid,
  paidProblem,
  publishEvent,
  setEventPhoto,
  updateEvent,
  vendorView,
  type By,
} from "../events/manage.js";
import { auditScope, ended, eventCard, managesCommunity, readQr } from "../events/rules.js";
import { signingKey } from "../pod/orders.js";
import { kindOf } from "./college-sync.js";
import { CommunityParams } from "./community-contracts.js";
import { Done } from "./contracts.js";
import { signedInIfPossible } from "./shared.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
const by = (request: FastifyRequest): By => ({ actor: actorOf(request), ip: request.ip });
const idOf = (hex: string) => new ObjectId(hex);

/** The community as an event's host. A general community has no institution, whatever it once had. */
const hostOf = (c: WithId<CommunityDoc>): EventCommunity => {
  const kind = kindOf(c);
  return { id: c._id, kind, name: c.name, slug: c.slug, institutionId: kind === "general" ? null : (c.institutionId ?? null) };
};

/**
 * A community's events, run on Ruxstar's events like a business's: its admins and posters make, change, publish and cancel
 * them, see who booked and check people in. Free events in any community; paid ones only in a college community or its clubs
 * with a verified institution and its bank account, which gets the organiser's share. Customers book through /v1/events.
 */
const communityEvents: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  async function liveCommunity(id: string) {
    const community = await db().communities.findOne({ _id: idOf(id), status: "live" });
    if (!community) throw new AppError("NOT_FOUND", "That community isn't here any more.");
    return community;
  }
  /** Only its admins and posters; with its institution for a college community or club. */
  async function managed(request: FastifyRequest, id: string) {
    const community = await liveCommunity(id);
    if (!(await managesCommunity(db(), community._id, request.auth!.userId))) {
      throw new AppError("FORBIDDEN", "Only the community's admins and posters can run its events.");
    }
    const host = hostOf(community);
    const institution = host.institutionId ? await db().institutions.findOne({ _id: host.institutionId }, { projection: { status: 1, bank: 1 } }) : null;
    return { community, host, institution };
  }
  async function eventOf(community: WithId<CommunityDoc>, id: string, { editing = true } = {}) {
    const event = await db().events.findOne({ _id: idOf(id), "community.id": community._id });
    if (!event) throw new AppError("NOT_FOUND", "Event not found.");
    if (editing && event.status === "cancelled") throw new AppError("CONFLICT", "This event is cancelled.");
    return event;
  }
  function checkPaid(tiers: { price: number }[] | undefined, host: EventCommunity, institution: Awaited<ReturnType<typeof managed>>["institution"]) {
    if (!tiers || !isPaid(tiers)) return;
    const problem = paidProblem(host, institution);
    if (problem) throw new AppError("VALIDATION_FAILED", problem, [{ path: "body/tiers", message: problem }]);
  }
  const view = (event: WithId<EventDoc>) => vendorView(db(), event);

  app.get(
    "/communities/:id/events",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A community's events: upcoming soonest first, then past ones",
        description:
          "Members-only events are listed for its members only, and drafts for its admins and posters only. Up to 100. " +
          "Book with POST /v1/events/:id/tickets.",
        params: CommunityParams,
        response: { 200: CommunityEventList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const community = await liveCommunity(request.params.id);
      const me = request.auth?.userId ?? null;
      const mine = me ? await db().communityMembers.findOne({ communityId: community._id, userId: me }, { projection: { role: 1 } }) : null;
      const runs = mine?.role === "admin" || mine?.role === "poster";
      const filter: Filter<EventDoc> = { "community.id": community._id };
      if (!runs) Object.assign(filter, { status: { $ne: "draft" }, "cancellation.by": { $ne: "staff" } });
      if (!mine) filter.visibility = { $ne: "members" };
      const docs = await db().events.find(filter).sort({ startsAt: -1 }).limit(100).toArray();
      const now = Date.now();
      const upcoming = docs.filter((d) => d.endsAt.getTime() > now).reverse();
      const past = docs.filter((d) => d.endsAt.getTime() <= now);
      const items = [...upcoming, ...past].map((e) => ({ ...eventCard(e), status: e.status === "live" && ended(e) ? ("ended" as const) : e.status }));
      return page(request, items, null);
    },
  );

  app.post(
    "/communities/:id/events",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 30),
      schema: {
        tags: ["social"],
        summary: "Make an event for the community as a draft. Its admins and posters only.",
        description:
          "The same details as an organiser's event (GET /v1/events/rules has the limits), and `visibility`, public unless set. " +
          "Add a poster next if you like, then publish it.",
        params: CommunityParams,
        body: CommunityEventBody,
        response: { 201: VendorEventOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const { community, host, institution } = await managed(request, request.params.id);
      checkPaid(request.body.tiers, host, institution);
      const { visibility, ...fields } = request.body;
      const doc = await createEvent(
        db(),
        { businessId: null, vendorId: null, businessName: community.name, community: host, visibility: visibility ?? "public" },
        fields,
        by(request),
      );
      return reply.status(201).send(ok(request, await view(doc)));
    },
  );

  app.get(
    "/communities/:id/events/:eventId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "One of the community's events, with its sales, as its admins and posters see it",
        params: CommunityEventParams,
        response: { 200: VendorEventOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community } = await managed(request, request.params.id);
      return ok(request, await view(await eventOf(community, request.params.eventId, { editing: false })));
    },
  );

  app.patch(
    "/communities/:id/events/:eventId",
    {
      preHandler: requireAuth,
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Change one of the community's events. Its admins and posters only.",
        params: CommunityEventParams,
        body: CommunityEventPatch,
        response: { 200: VendorEventOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community, host, institution } = await managed(request, request.params.id);
      const before = await eventOf(community, request.params.eventId);
      checkPaid(request.body.tiers, host, institution);
      return ok(request, await view(await updateEvent(app, db(), before, request.body, by(request))));
    },
  );

  app.post(
    "/communities/:id/events/:eventId/photo",
    {
      preHandler: requireAuth,
      config: limit(60, 30),
      schema: {
        tags: ["social"],
        summary: "Set the poster of one of the community's events. Its admins and posters only.",
        description: "Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. It replaces the one there was.",
        consumes: ["image/jpeg", "image/png", "image/webp"],
        params: CommunityEventParams,
        response: { 200: VendorEventOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community } = await managed(request, request.params.id);
      const event = await eventOf(community, request.params.eventId);
      return ok(request, await view(await setEventPhoto(app, db(), event, request.body)));
    },
  );

  app.post(
    "/communities/:id/events/:eventId/publish",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Put one of the community's draft events on sale. Its admins and posters only.",
        description:
          "Needs a start in the future, the venue or online link and a ticket type; paid tickets need a verified college with its bank account; " +
          "and a college or club can't publish while Ruxstar has the college on hold. Everything missing comes back at once (BUSINESS_INCOMPLETE).",
        params: CommunityEventParams,
        response: { 200: VendorEventOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community, host } = await managed(request, request.params.id);
      const event = await eventOf(community, request.params.eventId);
      const gaps = (await hostGaps(db(), [event]))(event);
      const fresh = { businessName: community.name, community: { ...host, institutionId: event.community!.institutionId } };
      return ok(request, await view(await publishEvent(app, db(), event, gaps, fresh, by(request))));
    },
  );

  app.post(
    "/communities/:id/events/:eventId/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Cancel one of the community's events. Its admins and posters only.",
        description: "Every booking is cancelled and refunded in full, platform fee included, and every ticket holder is told why. It can't be undone.",
        params: CommunityEventParams,
        body: CancelEventBody,
        response: { 200: VendorEventOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community } = await managed(request, request.params.id);
      const event = await eventOf(community, request.params.eventId);
      return ok(request, await view(await cancelByOrganiser(app, db(), event, request.body.reason, by(request))));
    },
  );

  app.delete(
    "/communities/:id/events/:eventId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Delete one of the community's draft events. Its admins and posters only.",
        params: CommunityEventParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community } = await managed(request, request.params.id);
      await deleteDraft(app, db(), await eventOf(community, request.params.eventId, { editing: false }));
      return ok(request, { done: true as const });
    },
  );

  app.get(
    "/communities/:id/events/:eventId/attendees",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Who booked one of the community's events, newest first, with each ticket and its answers. Its admins and posters only.",
        description: "Like an organiser's bookings: `share` is the organiser's share of a paid booking, which goes to the institution.",
        params: CommunityEventParams,
        querystring: BookingsQuery,
        response: { 200: BookingList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community } = await managed(request, request.params.id);
      const event = await eventOf(community, request.params.eventId, { editing: false });
      const { bookings, nextCursor } = await bookingsOf(db(), event, request.query);
      return page(request, bookings, nextCursor);
    },
  );

  app.post(
    "/communities/:id/events/:eventId/checkin",
    {
      preHandler: requireAuth,
      config: limit(1, 600),
      schema: {
        tags: ["social"],
        summary: "Check a ticket in at the gate of one of the community's events. Its admins and posters only.",
        description:
          "Send the QR code the camera read, or the ticket's six letters (recorded as by hand). The same answers as the events desk, " +
          "whose /v1/events/desk routes (offline list, sync, lookup, guest list) also work for these events.",
        params: CommunityEventParams,
        body: CheckInBody,
        response: { 200: ScanResultOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { community } = await managed(request, request.params.id);
      const event = await eventOf(community, request.params.eventId, { editing: false });
      if (event.status === "draft") throw new AppError("NOT_FOUND", "Event not found.");
      if (event.online) throw new AppError("CONFLICT", "Online events have no tickets to scan.");
      const { qr, code } = request.body;
      const ticketId = qr ? readQr(key, qr) : null;
      const ticket = qr
        ? ticketId && (await db().eventTickets.findOne({ _id: ticketId }))
        : await db().eventTickets.findOne({ eventId: event._id, code: code!.trim().toUpperCase() });
      const manual = !qr;
      const result = await checkIn(db(), event, ticket || null, { by: request.auth!.userId, manual });
      if (manual && result.result === "ok") {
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
};

export default communityEvents;
