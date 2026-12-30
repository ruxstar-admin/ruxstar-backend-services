import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { DateTime, Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import { ok } from "../../platform/envelope.js";
import { atTime, DAY_MS, dayOf } from "../coaching/rules.js";
import { requireVendor } from "./businesses.js";
import { BusinessModule } from "./contracts.js";
import { BusinessQuery, Day } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const DAYS = 14;
const MAX_ITEMS = 50;

const Upcoming = Strict({
  module: BusinessModule,
  id: ObjectIdString,
  listingId: Type.Union([ObjectIdString, Type.Null()], { description: "The event or course, for its list of people" }),
  business: Type.String(),
  title: Type.String(),
  detail: Type.Union([Type.String(), Type.Null()]),
  day: Day,
  startsAt: Type.Union([DateTime, Type.Null()], { description: "Null for a check-in, which is any time that day" }),
  endsAt: Type.Union([DateTime, Type.Null()]),
});

/** What a vendor's businesses have coming up, in one list. */
const upcoming: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/upcoming",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: `Events, slots, classes, appointments, hall bookings and check-ins from now to ${DAYS} days ahead, the soonest first`,
        description: `Up to ${MAX_ITEMS}. Days are India's. Cancelled ones are left out.`,
        querystring: BusinessQuery,
        response: { 200: Envelope(Type.Array(Upcoming)), ...Errors },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const { business } = request.query;
      const shops = await db().businesses.find({ ownerId: vendorId, ...(business ? { _id: new ObjectId(business) } : {}) }, { projection: { name: 1 } }).toArray();
      const ids = shops.map((b) => b._id);
      const mine = { businessId: { $in: ids } };
      const now = new Date();
      const today = atTime(dayOf(now), "00:00");
      const end = new Date(today.getTime() + DAYS * DAY_MS);
      const soon = { $lt: end };

      const [events, turf, sessions, stays, appts, halls] = await Promise.all([
        db().events.find({ ...mine, status: "live", startsAt: soon, endsAt: { $gt: now } }).sort({ startsAt: 1 }).limit(MAX_ITEMS).toArray(),
        db().turfBookings.find({ ...mine, status: "confirmed", firstAt: soon, lastEndsAt: { $gt: now } }).sort({ firstAt: 1 }).limit(MAX_ITEMS * 2).toArray(),
        db().coachingSessions.find({ ...mine, status: "scheduled", startsAt: soon, endsAt: { $gt: now } }).sort({ startsAt: 1 }).limit(MAX_ITEMS).toArray(),
        db().staysReservations.find({ ...mine, status: "confirmed", from: { $gte: today, $lt: end } }).sort({ from: 1 }).limit(MAX_ITEMS).toArray(),
        db().apptBookings.find({ ...mine, status: "confirmed", startAt: soon, endAt: { $gt: now } }).sort({ startAt: 1 }).limit(MAX_ITEMS).toArray(),
        db().hallBookings.find({ ...mine, status: "confirmed", startAt: soon, endAt: { $gt: now } }).sort({ startAt: 1 }).limit(MAX_ITEMS).toArray(),
      ]);
      const batches = await db().coachingBatches.find({ _id: { $in: sessions.map((s) => s.batchId) }, status: "live" }, { projection: { name: 1, capacity: 1, seatsLeft: 1 } }).toArray();
      const courses = await db().coachingCourses.find({ _id: { $in: sessions.map((s) => s.courseId) } }, { projection: { title: 1 } }).toArray();
      const nameOf = (id: ObjectId | null) => shops.find((b) => id && b._id.equals(id))?.name ?? "";
      const at = (startsAt: Date, endsAt: Date) => ({ day: dayOf(startsAt), startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() });

      const items = [
        ...events.map((e) => {
          const sold = e.tiers.reduce((n, t) => n + t.capacity - t.left, 0);
          return { module: "events" as const, id: e._id.toHexString(), listingId: e._id.toHexString(), business: nameOf(e.businessId), title: e.title, detail: sold === 1 ? "1 ticket sold" : `${sold} tickets sold`, ...at(e.startsAt, e.endsAt) };
        }),
        // A booking can repeat weekly; each week still to come is its own line.
        ...turf.flatMap((b) =>
          b.occurrences
            .filter((o) => o.status === "booked" && o.endAt > now && o.startAt < end)
            .map((o) => ({ module: "turf" as const, id: b._id.toHexString(), listingId: null, business: nameOf(b.businessId), title: b.courtName, detail: b.customerName, ...at(o.startAt, o.endAt) })),
        ),
        ...sessions.flatMap((s) => {
          const batch = batches.find((b) => b._id.equals(s.batchId));
          if (!batch) return [];
          const students = batch.capacity - batch.seatsLeft;
          return [
            {
              module: "coaching" as const,
              id: s._id.toHexString(),
              listingId: s.courseId.toHexString(),
              business: nameOf(s.businessId),
              title: courses.find((c) => c._id.equals(s.courseId))?.title ?? batch.name,
              detail: `${batch.name} · ${students === 1 ? "1 student" : `${students} students`}`,
              ...at(s.startsAt, s.endsAt),
            },
          ];
        }),
        ...stays.map((r) => ({
          module: "stays" as const,
          id: r._id.toHexString(),
          listingId: null,
          business: nameOf(r.businessId),
          title: `${r.customerName} checks in`,
          detail: [r.propertyName, r.roomName, r.bedLabels.join(", ")].filter(Boolean).join(" · "),
          day: dayOf(r.from),
          startsAt: null,
          endsAt: null,
        })),
        ...appts.map((b) => ({
          module: b.module,
          id: b._id.toHexString(),
          listingId: null,
          business: nameOf(b.businessId),
          title: b.customerName,
          detail: `${b.services.map((s) => s.name).join(", ")} · ${b.staffName}`,
          ...at(b.startAt, b.endAt),
        })),
        ...halls.map((b) => ({ module: "halls" as const, id: b._id.toHexString(), listingId: null, business: nameOf(b.businessId), title: b.hallName, detail: b.customerName, ...at(b.startAt, b.endAt) })),
      ];
      const order = (i: (typeof items)[number]) => `${i.day} ${i.startsAt ?? ""}`;
      items.sort((a, b) => order(a).localeCompare(order(b)));
      return ok(request, items.slice(0, MAX_ITEMS));
    },
  );
};

export default upcoming;
