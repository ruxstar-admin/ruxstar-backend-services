import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Type } from "typebox";
import { Errors, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { CoachingCourseDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { escapeRegex } from "../pod/shops.js";
import { ConsoleClassList, CourseCategory, VendorCourseList, VendorCourseOne } from "../coaching/contracts.js";
import { takeDownCourse } from "../coaching/orders.js";
import { vendorCourseViews } from "../coaching/views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Query = Strict({
  ...PageQuery,
  status: Type.Optional(Type.Union([Type.Literal("draft"), Type.Literal("live"), Type.Literal("removed")])),
  category: Type.Optional(CourseCategory),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the title or the institute's name" })),
});
const Params = Strict({ id: ObjectIdString });
const TakeDownBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "The institute and every enrolled student see it" }) });

/** Courses in the console. They go live without review; staff can take one down, which cancels its batches and refunds every student. */
const coaching: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const views = async (docs: CoachingCourseDoc[]) => {
    const live = await db()
      .businesses.find({ _id: { $in: docs.map((d) => d.businessId) }, status: "live" }, { projection: { _id: 1 } })
      .toArray();
    return vendorCourseViews(db(), docs, (id) => live.some((b) => b._id.equals(id)));
  };

  app.get(
    "/coaching/courses",
    {
      preHandler: requireRuxstar("businesses.view", "list"),
      schema: { tags: ["ruxstar"], summary: "Every course, newest first", querystring: Query, response: { 200: VendorCourseList, ...Errors }, security },
    },
    async (request) => {
      const { status, category, q, cursor, limit } = request.query;
      const filter: Filter<CoachingCourseDoc> = {};
      if (status) filter.status = status;
      if (category) filter.category = category;
      if (q?.trim()) {
        const words = { $regex: escapeRegex(q.trim()), $options: "i" };
        filter.$or = [{ title: words }, { businessName: words }];
      }
      Object.assign(filter, await onlyMine(request));
      const { items, nextCursor } = await findPage(db().coachingCourses, { filter, sortField: "createdAt", cursor, limit });
      return page(request, await views(items), nextCursor);
    },
  );

  app.get(
    "/coaching/courses/:id",
    {
      preHandler: requireRuxstar("businesses.view", { in: "coachingCourses" }),
      schema: { tags: ["ruxstar"], summary: "One course, with its batches, students and money", params: Params, response: { 200: VendorCourseOne, ...Errors }, security },
    },
    async (request) => {
      const doc = await db().coachingCourses.findOne({ _id: new ObjectId(request.params.id) });
      if (!doc) throw new AppError("NOT_FOUND", "Course not found.");
      return ok(request, (await views([doc]))[0]!);
    },
  );

  app.get(
    "/coaching/courses/:id/classes",
    {
      preHandler: requireRuxstar("businesses.view", { in: "coachingCourses" }),
      schema: {
        tags: ["ruxstar"],
        summary: "A course's classes that have started, newest first, with how many attended",
        params: Params,
        querystring: Strict(PageQuery),
        response: { 200: ConsoleClassList, ...Errors },
        security,
      },
    },
    async (request) => {
      const courseId = new ObjectId(request.params.id);
      if (!(await db().coachingCourses.findOne({ _id: courseId }, { projection: { _id: 1 } }))) throw new AppError("NOT_FOUND", "Course not found.");
      const { cursor, limit } = request.query;
      const { items, nextCursor } = await findPage(db().coachingSessions, { filter: { courseId, startsAt: { $lte: new Date() } }, sortField: "startsAt", cursor, limit });
      const batchIds = [...new Set(items.map((s) => s.batchId.toHexString()))].map((id) => new ObjectId(id));
      const count = (rows: { _id: ObjectId; n: number }[], id: ObjectId) => rows.find((r) => r._id.equals(id))?.n ?? 0;
      const [batches, students, present] = await Promise.all([
        db().coachingBatches.find({ _id: { $in: batchIds } }, { projection: { name: 1 } }).toArray(),
        db()
          .coachingOrders.aggregate<{ _id: ObjectId; n: number }>([
            { $match: { batchId: { $in: batchIds }, kind: "batch", status: "confirmed" } },
            { $group: { _id: "$batchId", n: { $sum: 1 } } },
          ])
          .toArray(),
        db()
          .coachingAttendance.aggregate<{ _id: ObjectId; n: number }>([
            { $match: { sessionId: { $in: items.map((s) => s._id) }, present: true } },
            { $group: { _id: "$sessionId", n: { $sum: 1 } } },
          ])
          .toArray(),
      ]);
      return page(
        request,
        items.map((s) => ({
          id: s._id.toHexString(),
          batch: { id: s.batchId.toHexString(), name: batches.find((b) => b._id.equals(s.batchId))?.name ?? "" },
          startsAt: s.startsAt.toISOString(),
          endsAt: s.endsAt.toISOString(),
          status: s.status === "cancelled" ? ("cancelled" as const) : ("held" as const),
          marked: s.markedAt !== null,
          present: count(present, s._id),
          students: count(students, s.batchId),
        })),
        nextCursor,
      );
    },
  );

  app.post(
    "/coaching/courses/:id/take-down",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "coachingCourses" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Take a course down",
        description:
          "It leaves the listings and its batches are cancelled: every place not yet settled is refunded in full, and the institute and students are told why. " +
          "Places whose first class has happened are already paid out and aren't refunded automatically. It can't be undone.",
        params: Params,
        body: TakeDownBody,
        response: { 200: VendorCourseOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const doc = await db().coachingCourses.findOne({ _id: new ObjectId(request.params.id) });
      if (!doc) throw new AppError("NOT_FOUND", "Course not found.");
      await takeDownCourse(app, db(), doc, { kind: "staff", actor: actorOf(request), ip: request.ip }, request.body.reason.trim());
      return ok(request, (await views([(await db().coachingCourses.findOne({ _id: doc._id }))!]))[0]!);
    },
  );
};

export default coaching;
