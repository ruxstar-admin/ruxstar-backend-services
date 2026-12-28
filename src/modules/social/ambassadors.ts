import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type AmbassadorDoc, type Database } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyInstitution } from "../notifications/notify.js";
import {
  AMBASSADOR_POSITIONS,
  AmbassadorApply,
  AmbassadorCardList,
  AmbassadorList,
  AmbassadorParams,
  AmbassadorQuery,
  AmbassadorResult,
  type Ambassador,
} from "./college-contracts.js";
import { beforeCourseEnd, institutionOf, peopleOf, requireRep, verifiedReps } from "./institution-access.js";
import { InstitutionParams } from "./institution-contracts.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
const idOf = (hex: string) => new ObjectId(hex);

/** "campus_lead" reads "campus lead". */
export const positionName = (position: AmbassadorDoc["position"]) => position.replace("_", " ");

export async function ambassadorViews(db: Database, rows: AmbassadorDoc[]): Promise<Ambassador[]> {
  const person = await peopleOf(db, rows.flatMap((r) => [r.userId, ...r.endorsements.map((e) => e.userId)]));
  return rows.map((r) => ({
    id: r._id.toHexString(),
    position: r.position,
    user: person(r.userId),
    pitch: r.pitch,
    status: r.status,
    endorsements: r.endorsements.map((e) => ({ user: person(e.userId), at: e.at.toISOString() })),
    reason: r.reason,
    decidedAt: r.decidedAt?.toISOString() ?? null,
    endedAt: r.endedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * Campus ambassadors: an institution's linked students apply for one of five positions, its verified representatives may
 * back an application, and Ruxstar decides in the console.
 */
const ambassadors: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/institutions/:id/ambassadors",
    {
      schema: {
        tags: ["social"],
        summary: "A verified institution's campus ambassadors, in position order",
        params: InstitutionParams,
        response: { 200: AmbassadorCardList, ...Errors },
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      if (institution.status !== "verified") throw new AppError("NOT_FOUND", "That institution isn't here.");
      const rows = await db().ambassadors.find({ institutionId: institution._id, status: "approved" }).toArray();
      const person = await peopleOf(db(), rows.map((r) => r.userId));
      rows.sort((a, b) => AMBASSADOR_POSITIONS.indexOf(a.position) - AMBASSADOR_POSITIONS.indexOf(b.position));
      return page(request, rows.map((r) => ({ position: r.position, user: person(r.userId) })), null);
    },
  );

  app.post(
    "/institutions/:id/ambassadors/apply",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 10),
      schema: {
        tags: ["social"],
        summary: "Apply to be one of the institution's campus ambassadors. Its linked students only.",
        description:
          "One open application at a time, for a position no one holds. Its verified representatives see it and can back it; Ruxstar " +
          "approves or turns it down. An event lead or content creator can post in its college community and run its events.",
        params: InstitutionParams,
        body: AmbassadorApply,
        response: { 201: AmbassadorResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      if (institution.status !== "verified") throw new AppError("CONFLICT", "This college isn't taking ambassadors right now.");
      const { position } = request.body;
      const [link, held, taken] = await Promise.all([
        db().institutionStudents.findOne({ institutionId: institution._id, userId: me, status: "active", ...beforeCourseEnd() }, { projection: { _id: 1 } }),
        db().ambassadors.findOne({ userId: me, status: "approved" }, { projection: { _id: 1 } }),
        db().ambassadors.findOne({ institutionId: institution._id, position, status: "approved" }, { projection: { _id: 1 } }),
      ]);
      if (!link) throw new AppError("FORBIDDEN", "Only the institution's linked students can apply.");
      if (held) throw new AppError("CONFLICT", "You are already a campus ambassador.");
      if (taken) throw new AppError("CONFLICT", `Someone is already its ${positionName(position)}.`);
      const doc: AmbassadorDoc = {
        _id: new ObjectId(),
        institutionId: institution._id,
        userId: me,
        position,
        pitch: request.body.pitch.trim(),
        status: "applied",
        endorsements: [],
        decidedBy: null,
        decidedAt: null,
        reason: null,
        endedAt: null,
        ...stamp(),
      };
      try {
        await db().ambassadors.insertOne(doc);
      } catch (err) {
        if (err instanceof MongoServerError && err.code === 11000) throw new AppError("CONFLICT", "You already applied. Withdraw it to apply for another position.");
        throw err;
      }
      const user = await db().users.findOne({ _id: me }, { projection: { name: 1 } });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.ambassador_applied",
        title: `${institution.name}: an ambassador application`,
        body: `${user?.name || "A student"} applied to be its ${positionName(position)}.`,
        to: (await verifiedReps(db(), institution._id)).map((r) => ({ userId: r.userId, link: { screen: "institution_ambassadors", id: institution._id.toHexString() } })),
      });
      return reply.status(201).send(ok(request, (await ambassadorViews(db(), [doc]))[0]!));
    },
  );

  app.get(
    "/institutions/:id/ambassadors/me",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your ambassador applications at the institution, newest first, with Ruxstar's answers",
        params: InstitutionParams,
        response: { 200: AmbassadorList, ...Errors },
        security,
      },
    },
    async (request) => {
      const rows = await db()
        .ambassadors.find({ institutionId: idOf(request.params.id), userId: request.auth!.userId })
        .sort({ createdAt: -1 })
        .limit(20)
        .toArray();
      return page(request, await ambassadorViews(db(), rows), null);
    },
  );

  app.post(
    "/institutions/:id/ambassadors/withdraw",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Take back your open ambassador application",
        params: InstitutionParams,
        response: { 200: AmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const now = new Date();
      const after = await db().ambassadors.findOneAndUpdate(
        { institutionId: idOf(request.params.id), userId: request.auth!.userId, status: "applied" },
        { $set: { status: "withdrawn", endedAt: now, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("NOT_FOUND", "You have no open application here.");
      return ok(request, (await ambassadorViews(db(), [after]))[0]!);
    },
  );

  app.get(
    "/institutions/:id/ambassador-applications",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Ambassador applications and ambassadors, newest first: open applications by default. Verified representatives only.",
        params: InstitutionParams,
        querystring: AmbassadorQuery,
        response: { 200: AmbassadorList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const { status = "applied", cursor, limit: size } = request.query;
      const { items, nextCursor } = await findPage(db().ambassadors, { filter: { institutionId: institution._id, status }, sortField: "createdAt", cursor, limit: size });
      return page(request, await ambassadorViews(db(), items), nextCursor);
    },
  );

  app.post(
    "/institutions/:id/ambassador-applications/:applicationId/endorse",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Back an open ambassador application, for Ruxstar to see. Verified representatives only.",
        description: "Backing it again changes nothing. Ruxstar decides either way.",
        params: AmbassadorParams,
        response: { 200: AmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const found = await db().ambassadors.findOne({ _id: idOf(request.params.applicationId), institutionId: institution._id });
      if (!found) throw new AppError("NOT_FOUND", "That application isn't here.");
      if (found.status !== "applied") throw new AppError("CONFLICT", "Ruxstar has already decided on this application.");
      await db().ambassadors.updateOne(
        { _id: found._id, status: "applied", "endorsements.userId": { $ne: me } },
        { $push: { endorsements: { userId: me, at: new Date() } }, $set: { updatedAt: new Date() } },
      );
      const after = await db().ambassadors.findOne({ _id: found._id });
      return ok(request, (await ambassadorViews(db(), [after!]))[0]!);
    },
  );
};

export default ambassadors;
