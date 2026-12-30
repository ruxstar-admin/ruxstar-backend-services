import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { EventDoc, EventOrderDoc, EventScanDoc, EventTicketDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyEvent } from "../notifications/notify.js";
import {
  DeskBookingList,
  DeskBookingOne,
  DeskBookingsQuery,
  DeskOrderParams,
  DeskRefundBody,
  EventParams,
  EventSalesOne,
  LiveGatesOne,
  ScanList,
  ScansQuery,
} from "./contracts.js";
import { entryDay, gateAccess } from "./gate.js";
import { cancelTickets } from "./orders.js";
import { ended, lastFour, vendorShare } from "./rules.js";
import { personName, SIGNED_IN_MS } from "./staff.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
/** Someone on duty whose gate wasn't heard from for this long is probably offline. */
const DELAYED_MS = 10 * 60_000;

/** Paid and not with the organiser yet, or free: it can still be cancelled in full. */
const refundable = (order: EventOrderDoc, event: Pick<EventDoc, "endsAt" | "status">) =>
  order.status === "confirmed" && !order.releasedAt && event.status === "live" && !ended(event);

const bookingView = (order: WithId<EventOrderDoc>, event: EventDoc, tickets: EventTicketDoc[]) => ({
  id: order._id.toHexString(),
  orderNo: order.orderNo,
  status: order.status === "confirmed" ? ("confirmed" as const) : ("cancelled" as const),
  total: order.price.total,
  refunded: order.refund?.amount ?? 0,
  reason: order.reason,
  tickets: tickets
    .filter((t) => t.orderId.equals(order._id))
    .map((t) => ({ name: t.holder.name, phone: lastFour(t.holder.phone), tier: t.tierName, in: t.checkIns.length > 0 })),
  canRefund: refundable(order, event),
  createdAt: order.createdAt.toISOString(),
});

/** An event as it happens: its gates now, every scan, the money collected, and single refunds. */
const insightRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/:id/live",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        tags: ["events"],
        summary: "The gates now: entries, exits and how many are inside",
        description: "Inside is counted across the whole venue, because people can leave by another gate. Refused and repeated scans never change it.",
        params: EventParams,
        response: { 200: LiveGatesOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, ["counts"]);
      const now = new Date();
      const day = entryDay(event, now > event.endsAt ? event.endsAt : now < event.startsAt ? event.startsAt : now);
      const [groups, staff, tickets, doubles, notOut, lostExits] = await Promise.all([
        db()
          .eventScans.aggregate<{ _id: { gateId: string | null; kind: EventScanDoc["kind"] }; n: number; last: Date }>([
            { $match: { eventId: event._id, day } },
            { $group: { _id: { gateId: "$gateId", kind: "$kind" }, n: { $sum: 1 }, last: { $max: "$receivedAt" } } },
          ])
          .toArray(),
        db().eventStaff.find({ eventId: event._id, status: "active", current: true }).toArray(),
        db().eventTickets.countDocuments({ eventId: event._id, status: "valid" }),
        db().eventTickets.countDocuments({ eventId: event._id, "clashes.day": day }),
        event.gate?.exits && ended(event) ? db().eventTickets.countDocuments({ eventId: event._id, "inside.in": true }) : 0,
        db().eventScans.countDocuments({ eventId: event._id, day, offline: true, kind: "refused" }),
      ]);
      const tally = (rows: typeof groups) => {
        const of = (kind: EventScanDoc["kind"]) => rows.filter((g) => g._id.kind === kind).reduce((sum, g) => sum + g.n, 0);
        return { first: of("entry"), reentries: of("reentry"), exits: of("exit"), duplicates: of("duplicate"), refused: of("refused") };
      };
      const gateRow = (id: string | null, name: string) => {
        const rows = groups.filter((g) => g._id.gateId === id);
        const people = staff.filter((s) => s.gateId === id);
        const onDuty = people.filter((s) => s.dutySince);
        const synced = Math.max(0, ...rows.map((r) => r.last.getTime()));
        const heard = Math.max(synced, ...people.map((s) => s.seenAt?.getTime() ?? 0));
        return {
          id,
          name,
          ...tally(rows),
          staff: {
            assigned: people.length,
            signedIn: people.filter((s) => s.seenAt && now.getTime() - s.seenAt.getTime() < SIGNED_IN_MS).length,
            onDuty: onDuty.length,
          },
          lastSyncAt: synced ? new Date(synced).toISOString() : null,
          delayed: !ended(event) && onDuty.length > 0 && now.getTime() - heard > DELAYED_MS,
        };
      };
      const gates = (event.gate?.gates ?? []).map((g) => gateRow(g.id, g.name));
      const loose = groups.some((g) => !gates.some((row) => row.id === g._id.gateId)) || staff.some((s) => !s.gateId) || !gates.length;
      if (loose) gates.push(gateRow(null, gates.length ? "No gate picked" : "Entrance"));
      const totals = tally(groups);
      return ok(request, {
        at: now.toISOString(),
        day,
        exits: event.gate?.exits ?? false,
        totals: { ...totals, inside: Math.max(0, totals.first + totals.reentries - totals.exits), tickets },
        gates,
        doubles,
        notOut,
        estimate: gates.some((g) => g.delayed) || doubles > 0 || notOut > 0 || lostExits > 0,
      });
    },
  );

  app.get(
    "/:id/scans",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Every scan, newest first, let in or not",
        description: "Filter by who scanned, the gate or what happened.",
        params: EventParams,
        querystring: ScansQuery,
        response: { 200: ScanList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, ["counts"]);
      const { by, gateId, kind, cursor, limit } = request.query;
      const filter: Filter<EventScanDoc> = { eventId: event._id, ...(by ? { by: new ObjectId(by) } : {}), ...(gateId ? { gateId } : {}), ...(kind ? { kind } : {}) };
      const { items, nextCursor } = await findPage(db().eventScans, { filter, sortField: "at", cursor, limit });
      const people = await db().users.find({ _id: { $in: items.map((s) => s.by) } }, { projection: { name: 1, username: 1 } }).toArray();
      return page(
        request,
        items.map((s) => ({
          id: s._id.toHexString(),
          at: s.at.toISOString(),
          kind: s.kind,
          name: s.name,
          gate: event.gate?.gates.find((g) => g.id === s.gateId)?.name ?? null,
          by: personName(people.find((p) => p._id.equals(s.by))),
          reason: s.reason,
          manual: s.manual,
          offline: s.offline,
        })),
        nextCursor,
      );
    },
  );

  app.get(
    "/:id/sales",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "The money collected for the event, to look at",
        params: EventParams,
        response: { 200: EventSalesOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, ["sales"]);
      const orders = await db()
        .eventOrders.find({ eventId: event._id, status: { $in: ["confirmed", "cancelled"] } }, { projection: { status: 1, price: 1, refund: 1, lines: 1, releasedAt: 1 } })
        .toArray();
      const confirmed = orders.filter((o) => o.status === "confirmed");
      const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
      return ok(request, {
        bookings: confirmed.length,
        tickets: await db().eventTickets.countDocuments({ eventId: event._id, status: "valid" }),
        collected: sum(confirmed.map((o) => o.price.total)),
        refunded: sum(orders.map((o) => o.refund?.amount ?? 0)),
        share: sum(confirmed.map((o) => vendorShare(o))),
        tiers: event.tiers.map((t) => ({
          id: t.id,
          name: t.name,
          price: t.price,
          sold: sum(confirmed.flatMap((o) => o.lines.filter((l) => l.tierId === t.id).map((l) => l.quantity))),
        })),
        released: confirmed.some((o) => o.releasedAt),
      });
    },
  );

  app.get(
    "/:id/bookings",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Bookings to refund, newest first",
        params: EventParams,
        querystring: DeskBookingsQuery,
        response: { 200: DeskBookingList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, ["refunds"]);
      const filter: Filter<EventOrderDoc> = { eventId: event._id, status: { $in: ["confirmed", "cancelled"] } };
      const q = request.query.q?.trim().toUpperCase().replace(/^#|\s+/g, "");
      if (q) {
        const phone = q.replace(/^\+?91(?=\d{10}$)/, "");
        if (/^\d+$/.test(q) && !/^[6-9]\d{9}$/.test(phone)) filter.orderNo = Number(q);
        else {
          const found = await db()
            .eventTickets.find({ eventId: event._id, ...(/^\d+$/.test(phone) ? { "holder.phone": phone } : { code: q }) }, { projection: { orderId: 1 } })
            .limit(50)
            .toArray();
          filter._id = { $in: found.map((t) => t.orderId) };
        }
      }
      const { items, nextCursor } = await findPage(db().eventOrders, { filter, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
      const tickets = await db().eventTickets.find({ orderId: { $in: items.map((o) => o._id) } }).toArray();
      return page(request, items.map((o) => bookingView(o, event, tickets)), nextCursor);
    },
  );

  app.post(
    "/:id/bookings/:orderId/refund",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["events"],
        summary: "Cancel one booking and refund it in full",
        description:
          "Platform fee included. Its tickets stop working, the seats go back on sale and the customer is told why. Only until the event ends, " +
          "when its money goes to the organiser. A free booking is only cancelled.",
        params: DeskOrderParams,
        body: DeskRefundBody,
        response: { 200: DeskBookingOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event, role } = await gateAccess(request, request.params.id, ["refunds"]);
      const order = await db().eventOrders.findOne({ _id: new ObjectId(request.params.orderId), eventId: event._id });
      if (!order || order.status === "awaiting_payment") throw new AppError("NOT_FOUND", "Booking not found.");
      if (order.status === "cancelled") throw new AppError("CONFLICT", "This booking is cancelled already.");
      if (!refundable(order, event)) throw new AppError("CONFLICT", "The event is over and its money was settled, so this can't be refunded here. Contact support.");
      const reason = request.body.reason.trim();
      const done = await cancelTickets(app, db(), order, { kind: "vendor", actor: actorOf(request), ip: request.ip }, { reason });
      if (role === "team" && event.vendorId) {
        const who = await db().users.findOne({ _id: request.auth!.userId }, { projection: { name: 1, username: 1 } });
        await notifyEvent(db(), app.log, {
          actor: request.auth!.userId,
          type: "event.updated",
          title: `${personName(who)} refunded booking #${order.orderNo}`,
          body: reason,
          to: [{ userId: event.vendorId, link: { screen: "vendor_event", id: event._id.toHexString() } }],
        });
      }
      return ok(request, bookingView(done as WithId<EventOrderDoc>, event, await db().eventTickets.find({ orderId: order._id }).toArray()));
    },
  );
};

export default insightRoutes;
