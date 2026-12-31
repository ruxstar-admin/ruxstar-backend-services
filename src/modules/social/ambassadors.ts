import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import { MongoServerError, ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type AmbassadorDoc, type Database, type InstitutionDoc } from "../../platform/db.js";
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
  AmbassadorPick,
  AmbassadorQuery,
  AmbassadorResult,
  AmbassadorTerm,
  type Ambassador,
} from "./college-contracts.js";
import { beforeCourseEnd, institutionOf, peopleOf, requireRep, verifiedReps } from "./institution-access.js";
import { endOfIndiaDay, syncPerson } from "./college-sync.js";
import { InstitutionParams, ReasonBody } from "./institution-contracts.js";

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
    termEndsAt: r.termEndsAt?.toISOString() ?? null,
    endedAt: r.endedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

/** Ends the terms that are over: the position opens again, and the poster role that came with it goes. Safe to repeat. */
export async function endAmbassadorTerms(db: Database, log: FastifyBaseLogger, institutionId?: ObjectId, now = new Date()): Promise<void> {
  const over = await db.ambassadors.find({ status: "approved", termEndsAt: { $lte: now }, ...(institutionId ? { institutionId } : {}) }).toArray();
  for (const a of over) {
    const { modifiedCount } = await db.ambassadors.updateOne({ _id: a._id, status: "approved" }, { $set: { status: "ended", endedAt: a.termEndsAt!, updatedAt: now } });
    if (modifiedCount) await syncPerson(db, a.institutionId, a.userId).catch((err: unknown) => log.warn({ err: (err as Error).message }, "College community not synced"));
  }
}

const MAX_TERM_DAYS = 3 * 366;
/** The end of the India day a term's last date names. */
function termEnd(until: string): Date {
  const at = endOfIndiaDay(until, "until");
  const days = (at.getTime() - Date.now()) / 86_400_000;
  if (days <= 1 || days > MAX_TERM_DAYS) {
    throw new AppError("VALIDATION_FAILED", "Pick a last day after today, within 3 years.", [{ path: "body/until", message: "Outside the allowed term" }]);
  }
  return at;
}
const dayName = (at: Date) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(at);

type Actor = Parameters<typeof actorOf>[0] & { auth: { userId: ObjectId } | null };

/**
 * Moves an application or ambassador from `from` to `to`, audited, tells them, and keeps their college community role in step.
 * The college's representatives decide; Ruxstar can only remove someone.
 */
export async function decideAmbassador(
  app: FastifyInstance,
  request: Actor,
  before: AmbassadorDoc | null,
  from: AmbassadorDoc["status"],
  to: "approved" | "rejected" | "removed",
  { reason = null, termEndsAt = null }: { reason?: string | null; termEndsAt?: Date | null } = {},
): Promise<AmbassadorDoc> {
  const db = requireDatabase(app.db);
  if (!before) throw new AppError("NOT_FOUND", "That application isn't here.");
  if (before.status !== from) throw new AppError("CONFLICT", `This one is ${before.status}.`);
  const institution = await institutionOf(db, before.institutionId);
  if (to === "approved") {
    if (institution.status !== "verified") throw new AppError("CONFLICT", "The college has to be verified.");
    const link = await db.institutionStudents.findOne({ institutionId: institution._id, userId: before.userId, status: "active", ...beforeCourseEnd() }, { projection: { _id: 1 } });
    if (!link) throw new AppError("CONFLICT", "They are no longer a linked student of the college.");
  }
  const now = new Date();
  let after: AmbassadorDoc;
  try {
    after = await db.transaction(async (session) => {
      const after = await db.ambassadors.findOneAndUpdate(
        { _id: before._id, status: from },
        {
          $set: {
            status: to,
            reason,
            ...(to === "removed" ? { endedAt: now } : { decidedBy: request.auth!.userId, decidedAt: now }),
            ...(to === "approved" ? { termEndsAt } : {}),
            updatedAt: now,
          },
        },
        { session, returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This one just changed. Refresh.");
      await writeAudit(
        db,
        {
          actor: actorOf(request),
          scope: { module: "institutions" },
          action: `institution_ambassador.${to === "approved" ? "approve" : to === "rejected" ? "reject" : "remove"}`,
          target: { type: "institution_ambassador", id: before._id },
          diff: {
            status: { from, to },
            ...(reason ? { reason: { from: before.reason, to: reason } } : {}),
            ...(to === "approved" ? { termEndsAt: { from: null, to: termEndsAt?.toISOString() ?? null } } : {}),
          },
          ip: request.ip,
        },
        session,
      );
      return after;
    });
  } catch (err) {
    throw takenError(err, before.position) ?? err;
  }
  await tellAmbassador(app, request.auth!.userId, institution, after, to);
  return after;
}

/** The unique indexes' refusal in words: the position is taken, or the person holds one already. */
function takenError(err: unknown, position: AmbassadorDoc["position"]): AppError | null {
  if (!(err instanceof MongoServerError) || err.code !== 11000) return null;
  return new AppError(
    "CONFLICT",
    err.message.includes("one_per_position") ? `Someone is already its ${positionName(position)}. Remove them first.` : "They already hold another position.",
  );
}

async function tellAmbassador(app: FastifyInstance, actor: ObjectId, institution: InstitutionDoc, after: AmbassadorDoc, to: "approved" | "rejected" | "removed") {
  const db = requireDatabase(app.db);
  await syncPerson(db, after.institutionId, after.userId).catch((err: unknown) => app.log.warn({ err: (err as Error).message }, "College community not synced"));
  const position = positionName(after.position);
  await notifyInstitution(db, app.log, {
    actor,
    type: to === "approved" ? "institution.ambassador_approved" : to === "rejected" ? "institution.ambassador_rejected" : "institution.ambassador_removed",
    title:
      to === "approved"
        ? `You are ${institution.name}'s ${position}`
        : to === "rejected"
          ? `Your ${position} application wasn't approved`
          : `You are no longer ${institution.name}'s ${position}`,
    body:
      to === "approved"
        ? `Welcome to the campus ambassadors.${after.termEndsAt ? ` Your term is until ${dayName(after.termEndsAt)}.` : ""}${after.position === "event_lead" || after.position === "content_creator" ? " You can post in the college community and run its events now." : ""}`
        : (after.reason ?? "Contact support to know more."),
    to: [{ userId: after.userId, link: { screen: "institution", id: after.institutionId.toHexString() } }],
  });
}

/**
 * Campus ambassadors: an institution's linked students apply for one of five positions, or its verified representatives
 * pick them, and the representatives set each term.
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
      await endAmbassadorTerms(db(), app.log, institution._id);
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
          "One open application at a time, for a position no one holds. Its verified representatives " +
          "approve it with a term, or turn it down. An event lead or content creator can post in its college community and run its events.",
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
      await endAmbassadorTerms(db(), app.log, institution._id);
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
        summary: "Your ambassador applications at the institution, newest first, with the college's answers",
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
        summary: "Back an open ambassador application, for the other representatives to see. Verified representatives only.",
        description: "Backing it again changes nothing.",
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
      if (found.status !== "applied") throw new AppError("CONFLICT", "This application was already answered.");
      await db().ambassadors.updateOne(
        { _id: found._id, status: "applied", "endorsements.userId": { $ne: me } },
        { $push: { endorsements: { userId: me, at: new Date() } }, $set: { updatedAt: new Date() } },
      );
      const after = await db().ambassadors.findOne({ _id: found._id });
      return ok(request, (await ambassadorViews(db(), [after!]))[0]!);
    },
  );

  /** One of the college's applications or ambassadors, for a verified representative of it. */
  async function forRep(request: FastifyRequest, id: string, applicationId: string) {
    const institution = await institutionOf(db(), idOf(id));
    await requireRep(db(), institution, request.auth!.userId);
    await endAmbassadorTerms(db(), app.log, institution._id);
    return db().ambassadors.findOne({ _id: idOf(applicationId), institutionId: institution._id });
  }
  const shown = async (request: FastifyRequest, doc: AmbassadorDoc) => ok(request, (await ambassadorViews(db(), [doc]))[0]!);

  app.post(
    "/institutions/:id/ambassador-applications/:applicationId/approve",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Approve an ambassador application for a term. Verified representatives only.",
        description:
          "Only while they are a linked student and no one holds the position. An event lead or content creator becomes a poster in the " +
          "college community until the term ends. Audited; they are told.",
        params: AmbassadorParams,
        body: AmbassadorTerm,
        response: { 200: AmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const found = await forRep(request, request.params.id, request.params.applicationId);
      return shown(request, await decideAmbassador(app, request, found, "applied", "approved", { termEndsAt: termEnd(request.body.until) }));
    },
  );

  for (const [action, from, to, summary] of [
    ["reject", "applied", "rejected", "Turn down an ambassador application, with the reason they see. Verified representatives only."],
    ["remove", "approved", "removed", "Remove an ambassador from their position, with the reason they see. Verified representatives only."],
  ] as const) {
    app.post(
      `/institutions/:id/ambassador-applications/:applicationId/${action}`,
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags: ["social"],
          summary,
          description: "They can apply again. Audited.",
          params: AmbassadorParams,
          body: ReasonBody,
          response: { 200: AmbassadorResult, ...Errors },
          security,
        },
      },
      async (request) => {
        const found = await forRep(request, request.params.id, request.params.applicationId);
        return shown(request, await decideAmbassador(app, request, found, from, to, { reason: request.body.reason.trim() }));
      },
    );
  }

  app.put(
    "/institutions/:id/ambassador-applications/:applicationId/term",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Change when an ambassador's term ends. Verified representatives only.",
        params: AmbassadorParams,
        body: AmbassadorTerm,
        response: { 200: AmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const found = await forRep(request, request.params.id, request.params.applicationId);
      if (!found) throw new AppError("NOT_FOUND", "That application isn't here.");
      const termEndsAt = termEnd(request.body.until);
      const after = await db().ambassadors.findOneAndUpdate({ _id: found._id, status: "approved" }, { $set: { termEndsAt, updatedAt: new Date() } }, { returnDocument: "after" });
      if (!after) throw new AppError("CONFLICT", "They aren't an ambassador now.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution_ambassador.term",
        target: { type: "institution_ambassador", id: after._id },
        diff: { termEndsAt: { from: found.termEndsAt?.toISOString() ?? null, to: termEndsAt.toISOString() } },
        ip: request.ip,
      });
      return shown(request, after);
    },
  );

  app.post(
    "/institutions/:id/ambassadors",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Pick a linked student as an ambassador, for a term. Verified representatives only.",
        description:
          "No application needed; an open one of theirs is closed. With `replaces`, the position's ambassador hands over to them: " +
          "one term ends as the other starts, or neither changes. Audited; both are told.",
        params: InstitutionParams,
        body: AmbassadorPick,
        response: { 201: AmbassadorResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      await endAmbassadorTerms(db(), app.log, institution._id);
      const userId = idOf(request.body.userId);
      const { position } = request.body;
      const termEndsAt = termEnd(request.body.until);
      const link = await db().institutionStudents.findOne({ institutionId: institution._id, userId, status: "active", ...beforeCourseEnd() }, { projection: { _id: 1 } });
      if (!link) throw new AppError("CONFLICT", "Only the college's linked students can be ambassadors.");
      const { replaces } = request.body;
      const leaving = replaces ? await db().ambassadors.findOne({ _id: idOf(replaces), institutionId: institution._id }) : null;
      if (replaces && !leaving) throw new AppError("NOT_FOUND", "That ambassador isn't here.");
      if (leaving && (leaving.status !== "approved" || leaving.position !== position)) throw new AppError("CONFLICT", "They don't hold this position now. Refresh.");
      if (leaving?.userId.equals(userId)) throw new AppError("CONFLICT", "They already hold it. Change their term instead.");
      const now = new Date();
      const doc: AmbassadorDoc = {
        _id: new ObjectId(),
        institutionId: institution._id,
        userId,
        position,
        pitch: "",
        status: "approved",
        endorsements: [],
        decidedBy: me,
        decidedAt: now,
        reason: null,
        endedAt: null,
        termEndsAt,
        ...stamp(now),
      };
      try {
        await db().transaction(async (session) => {
          if (leaving) {
            const ended = await db().ambassadors.updateOne({ _id: leaving._id, status: "approved" }, { $set: { status: "ended", endedAt: now, updatedAt: now } }, { session });
            if (!ended.modifiedCount) throw new AppError("CONFLICT", "This one just changed. Refresh.");
          }
          await db().ambassadors.insertOne(doc, { session });
          await db().ambassadors.updateMany({ institutionId: institution._id, userId, status: "applied" }, { $set: { status: "withdrawn", endedAt: now, updatedAt: now } }, { session });
          await writeAudit(
            db(),
            {
              actor: actorOf(request),
              scope: { module: "institutions" },
              action: leaving ? "institution_ambassador.handover" : "institution_ambassador.pick",
              target: { type: "institution_ambassador", id: doc._id },
              diff: { position: { from: null, to: position }, ...(leaving ? { holder: { from: leaving.userId.toHexString(), to: userId.toHexString() } } : {}), termEndsAt: { from: null, to: termEndsAt.toISOString() } },
              ip: request.ip,
            },
            session,
          );
        });
      } catch (err) {
        throw takenError(err, position) ?? err;
      }
      if (leaving) {
        const next = (await peopleOf(db(), [userId]))(userId).name;
        await tellAmbassador(app, me, institution, { ...leaving, status: "ended", reason: `${next} takes over from you. Thank you for your time.` }, "removed");
      }
      await tellAmbassador(app, me, institution, doc, "approved");
      return reply.status(201).send(await shown(request, doc));
    },
  );
};

export default ambassadors;
