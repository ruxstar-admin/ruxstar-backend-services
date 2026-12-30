import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type, type Static } from "typebox";
import { Envelope, Errors, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessModule as Module } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { atTime, DAY_MS, dayOf } from "../coaching/rules.js";
import { requireVendor } from "./businesses.js";
import { BusinessModule } from "./contracts.js";
import { BusinessQuery } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

const Line = Strict({ label: Type.String(), value: Type.Integer(), of: Type.Union([Type.Integer(), Type.Null()], { description: "Out of how many" }) });
type Line = Static<typeof Line>;
const line = (label: string, value: number, of: number | null = null): Line => ({ label, value, of });

/** The numbers that matter for each kind of business a vendor runs. */
const highlights: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/highlights",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "What matters now for each kind of business you have live: prints to make, tickets sold, beds, slots, batches and orders to pack",
        querystring: BusinessQuery,
        response: { 200: Envelope(Type.Array(Strict({ module: BusinessModule, lines: Type.Array(Line) }))), ...Errors },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const { business } = request.query;
      const live = await db()
        .businesses.find({ ownerId: vendorId, status: "live", ...(business ? { _id: new ObjectId(business) } : {}) }, { projection: { module: 1 } })
        .sort({ createdAt: 1 })
        .toArray();
      const now = new Date();
      const today = atTime(dayOf(now), "00:00");
      const tomorrow = new Date(today.getTime() + DAY_MS);
      const paid = { "payment.paidAt": { $type: "date" as const } };

      const count: Record<Module, (ids: ObjectId[]) => Promise<Line[]>> = {
        pod: async (ids) => {
          const at = (status: ("accepted" | "printing" | "ready")[]) => db().podOrders.countDocuments({ vendorId, shopId: { $in: ids }, ...paid, status: { $in: status } });
          const [make, ready] = await Promise.all([at(["accepted", "printing"]), at(["ready"])]);
          return [line("To print", make), line("Ready to hand over", ready)];
        },
        shop: (ids) => fulfil(ids),
        grocery: (ids) => fulfil(ids),
        events: async (ids) => {
          const events = await db().events.find({ businessId: { $in: ids }, status: "live", endsAt: { $gt: now } }, { projection: { tiers: 1 } }).toArray();
          const tiers = events.flatMap((e) => e.tiers);
          return [line("Upcoming events", events.length), line("Tickets sold", tiers.reduce((n, t) => n + t.capacity - t.left, 0), tiers.reduce((n, t) => n + t.capacity, 0))];
        },
        coaching: async (ids) => {
          const batches = await db().coachingBatches.find({ businessId: { $in: ids }, status: "live", lastEndsAt: { $gt: now } }, { projection: { capacity: 1, seatsLeft: 1 } }).toArray();
          return [line("Running batches", batches.length), line("Seats taken", batches.reduce((n, b) => n + b.capacity - b.seatsLeft, 0), batches.reduce((n, b) => n + b.capacity, 0))];
        },
        stays: async (ids) => {
          const rooms = await db().staysRooms.find({ businessId: { $in: ids }, status: { $ne: "removed" } }, { projection: { _id: 1 } }).toArray();
          const beds = await db().staysBeds.find({ roomId: { $in: rooms.map((r) => r._id) }, status: "open" }, { projection: { _id: 1 } }).toArray();
          const held = await db()
            .staysReservations.find(
              { bedIds: { $in: beds.map((b) => b._id) }, status: { $in: ["confirmed", "moved_in"] }, from: { $lt: tomorrow }, $or: [{ until: null }, { until: { $gt: now } }] },
              { projection: { bedIds: 1 } },
            )
            .toArray();
          const taken = new Set(held.flatMap((r) => r.bedIds.map((b) => b.toHexString())));
          const occupied = beds.filter((b) => taken.has(b._id.toHexString())).length;
          return [line("Beds occupied", occupied, beds.length), line("Beds available", beds.length - occupied)];
        },
        turf: async (ids) => {
          const slots = (from: Date, to: Date) => db().turfSlots.countDocuments({ businessId: { $in: ids }, status: "booked", startAt: { $gte: from, $lt: to } });
          const [day, week] = await Promise.all([slots(today, tomorrow), slots(today, new Date(today.getTime() + 7 * DAY_MS))]);
          return [line("Slots booked today", day), line("Slots booked in 7 days", week)];
        },
        gigs: async (ids) => {
          const at = (status: "paid" | "in_progress") => db().gigOrders.countDocuments({ vendorId, businessId: { $in: ids }, status });
          const [fresh, active] = await Promise.all([at("paid"), at("in_progress")]);
          return [line("To accept", fresh), line("In progress", active)];
        },
        salon: (ids) => appointments(ids),
        clinic: (ids) => appointments(ids),
        halls: async (ids) => {
          const [bookings, visits] = await Promise.all([
            db().hallBookings.countDocuments({ vendorId, businessId: { $in: ids }, status: "confirmed", startAt: { $gte: today, $lt: new Date(today.getTime() + 30 * DAY_MS) } }),
            db().hallVisits.countDocuments({ vendorId, businessId: { $in: ids }, status: "requested" }),
          ]);
          return [line("Bookings in 30 days", bookings), line("Visits to answer", visits)];
        },
        gym: async (ids) => [
          line("Active members", (await db().gymMemberships.distinct("customerId", { vendorId, businessId: { $in: ids }, status: "confirmed", startAt: { $lte: now }, endAt: { $gt: now } })).length),
        ],
      };
      async function fulfil(ids: ObjectId[]) {
        const at = (status: ("accepted" | "packed" | "ready_for_pickup")[]) => db().shopOrders.countDocuments({ vendorId, businessId: { $in: ids }, ...paid, status: { $in: status } });
        const [pack, ready] = await Promise.all([at(["accepted"]), at(["packed", "ready_for_pickup"])]);
        return [line("To pack", pack), line("Ready to hand over", ready)];
      }
      async function appointments(ids: ObjectId[]) {
        const at = (from: Date, to: Date) => db().apptBookings.countDocuments({ vendorId, businessId: { $in: ids }, status: "confirmed", startAt: { $gte: from, $lt: to } });
        const [day, week] = await Promise.all([at(today, tomorrow), at(today, new Date(today.getTime() + 7 * DAY_MS))]);
        return [line("Appointments today", day), line("Appointments in 7 days", week)];
      }

      const modules = [...new Set(live.map((b) => b.module))];
      return ok(
        request,
        await Promise.all(modules.map(async (module) => ({ module, lines: await count[module](live.filter((b) => b.module === module).map((b) => b._id)) }))),
      );
    },
  );
};

export default highlights;
