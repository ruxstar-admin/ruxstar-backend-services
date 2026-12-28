import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { AmbassadorDoc, PostPhoto, WelcomeKitDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyInstitution } from "../notifications/notify.js";
import { ambassadorViews, positionName } from "../social/ambassadors.js";
import { syncPerson } from "../social/college-sync.js";
import {
  ConsoleAmbassadorList,
  ConsoleAmbassadorParams,
  ConsoleAmbassadorQuery,
  ConsoleAmbassadorResult,
  WelcomeKitPoster,
  WelcomeKitPut,
  WelcomeKitReel,
  WelcomeKitResult,
} from "../social/college-contracts.js";
import { beforeCourseEnd, claimPhotos, institutionOf, releasePhotos, verifiedReps } from "../social/institution-access.js";
import { InstitutionParams, ReasonBody } from "../social/institution-contracts.js";
import { ensureWelcomeKit, kitView } from "../social/welcome-kits.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** Ruxstar's college programmes in the console: deciding campus ambassadors, and preparing each college's welcome kit. */
const colleges: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function consoleViews(rows: AmbassadorDoc[]) {
    const [views, found] = await Promise.all([
      ambassadorViews(db(), rows),
      db()
        .institutions.find({ _id: { $in: rows.map((r) => r.institutionId) } }, { projection: { name: 1 } })
        .toArray(),
    ]);
    return rows.map((r, i) => ({
      ...views[i]!,
      institution: { id: r.institutionId.toHexString(), name: found.find((x) => x._id.equals(r.institutionId))?.name ?? "Deleted institution" },
    }));
  }

  // Campus ambassadors.

  app.get(
    "/ambassadors",
    {
      preHandler: requireRuxstar("institutions.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Campus ambassador applications and ambassadors, newest first: open applications by default",
        querystring: ConsoleAmbassadorQuery,
        response: { 200: ConsoleAmbassadorList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { status = "applied", institutionId, cursor, limit } = request.query;
      const filter: Filter<AmbassadorDoc> = { status, ...(institutionId ? { institutionId: new ObjectId(institutionId) } : {}) };
      const { items, nextCursor } = await findPage(db().ambassadors, { filter, sortField: "createdAt", cursor, limit });
      return page(request, await consoleViews(items), nextCursor);
    },
  );

  /** Moves an application or ambassador from `from` to `to`, audited, and keeps their college community role in step. */
  async function decide(
    request: Parameters<typeof actorOf>[0] & { auth: { userId: ObjectId } | null },
    id: string,
    from: AmbassadorDoc["status"],
    to: "approved" | "rejected" | "removed",
    reason: string | null,
  ) {
    const before = await db().ambassadors.findOne({ _id: new ObjectId(id) });
    if (!before) throw new AppError("NOT_FOUND", "That application isn't here.");
    if (before.status !== from) throw new AppError("CONFLICT", `This one is ${before.status}.`);
    const institution = await institutionOf(db(), before.institutionId);
    if (to === "approved") {
      if (institution.status !== "verified") throw new AppError("CONFLICT", "The college has to be verified.");
      const link = await db().institutionStudents.findOne({ institutionId: institution._id, userId: before.userId, status: "active", ...beforeCourseEnd() }, { projection: { _id: 1 } });
      if (!link) throw new AppError("CONFLICT", "They are no longer a linked student of the college.");
    }
    const now = new Date();
    let after: AmbassadorDoc;
    try {
      after = await db().transaction(async (session) => {
        const after = await db().ambassadors.findOneAndUpdate(
          { _id: before._id, status: from },
          {
            $set: {
              status: to,
              reason,
              ...(to === "removed" ? { endedAt: now } : { decidedBy: request.auth!.userId, decidedAt: now }),
              updatedAt: now,
            },
          },
          { session, returnDocument: "after" },
        );
        if (!after) throw new AppError("CONFLICT", "This one just changed. Refresh.");
        await writeAudit(
          db(),
          {
            actor: actorOf(request),
            scope: { module: "institutions" },
            action: `institution_ambassador.${to === "approved" ? "approve" : to === "rejected" ? "reject" : "remove"}`,
            target: { type: "institution_ambassador", id: before._id },
            diff: { status: { from, to }, ...(reason ? { reason: { from: before.reason, to: reason } } : {}) },
            ip: request.ip,
          },
          session,
        );
        return after;
      });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) {
        throw new AppError(
          "CONFLICT",
          err.message.includes("one_per_position") ? `Someone is already its ${positionName(before.position)}. Remove them first.` : "They already hold another position.",
        );
      }
      throw err;
    }
    await syncPerson(db(), after.institutionId, after.userId).catch((err: unknown) => app.log.warn({ err: (err as Error).message }, "College community not synced"));
    const position = positionName(after.position);
    await notifyInstitution(db(), app.log, {
      actor: request.auth!.userId,
      type: to === "approved" ? "institution.ambassador_approved" : to === "rejected" ? "institution.ambassador_rejected" : "institution.ambassador_removed",
      title:
        to === "approved"
          ? `You are ${institution.name}'s ${position}`
          : to === "rejected"
            ? `Your ${position} application wasn't approved`
            : `You are no longer ${institution.name}'s ${position}`,
      body:
        to === "approved"
          ? `Welcome to the campus ambassadors.${after.position === "event_lead" || after.position === "content_creator" ? " You can post in the college community and run its events now." : ""}`
          : (reason ?? "Contact support to know more."),
      to: [{ userId: after.userId, link: { screen: "institution", id: after.institutionId.toHexString() } }],
    });
    return (await consoleViews([after]))[0]!;
  }

  app.post(
    "/ambassadors/:id/approve",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Approve an ambassador application: they take the position",
        description:
          "Only while they are a linked student and no one holds the position. An event lead or content creator becomes a poster in the " +
          "college community. Audited; they are told.",
        params: ConsoleAmbassadorParams,
        response: { 200: ConsoleAmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await decide(request, request.params.id, "applied", "approved", null)),
  );

  app.post(
    "/ambassadors/:id/reject",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Turn down an ambassador application, with the reason they see",
        description: "They can apply again. Audited.",
        params: ConsoleAmbassadorParams,
        body: ReasonBody,
        response: { 200: ConsoleAmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await decide(request, request.params.id, "applied", "rejected", request.body.reason.trim())),
  );

  app.post(
    "/ambassadors/:id/remove",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Remove an ambassador from their position, with the reason they see",
        description: "A poster role that came with the position goes back to member; admins stay admins. Audited.",
        params: ConsoleAmbassadorParams,
        body: ReasonBody,
        response: { 200: ConsoleAmbassadorResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await decide(request, request.params.id, "approved", "removed", request.body.reason.trim())),
  );

  // Welcome kits.

  /** The college's kit, made now for one verified before kits. */
  async function kitOf(id: string) {
    const institution = await institutionOf(db(), new ObjectId(id));
    const kit = await ensureWelcomeKit(app, db(), institution);
    if (!kit) throw new AppError("NOT_FOUND", "The college gets its welcome kit when Ruxstar verifies it.");
    return { institution, kit };
  }

  /** Changes a kit Ruxstar can still change, audited. */
  async function changeKit(request: Parameters<typeof actorOf>[0], kit: WelcomeKitDoc, set: Partial<WelcomeKitDoc>, diff: Record<string, { from: unknown; to: unknown }>) {
    if (kit.status === "approved") throw new AppError("CONFLICT", "The college approved this kit and its announcement is posted.");
    return db().transaction(async (session) => {
      const after = await db().welcomeKits.findOneAndUpdate(
        { _id: kit._id, status: { $ne: "approved" } },
        { $set: { ...set, updatedAt: new Date() } },
        { session, returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "The college just approved this kit.");
      await writeAudit(
        db(),
        { actor: actorOf(request), scope: { module: "institutions" }, action: "institution.welcome_kit", target: { type: "institution", id: kit.institutionId }, diff, ip: request.ip },
        session,
      );
      return after;
    });
  }

  app.get(
    "/institutions/:id/welcome-kit",
    {
      preHandler: requireRuxstar("institutions.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "A verified college's welcome kit",
        description: "Made when Ruxstar verifies the college, with a QR code opening its college community and a drafted announcement.",
        params: InstitutionParams,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await kitView(db(), (await kitOf(request.params.id)).kit)),
  );

  app.put(
    "/institutions/:id/welcome-kit",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Change the welcome announcement",
        description: "Until the college approves the kit. Audited.",
        params: InstitutionParams,
        body: WelcomeKitPut,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { kit } = await kitOf(request.params.id);
      const announcement = request.body.announcement.trim();
      return ok(request, await kitView(db(), await changeKit(request, kit, { announcement }, { announcement: { from: kit.announcement, to: announcement } })));
    },
  );

  app.post(
    "/institutions/:id/welcome-kit/poster",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Put a poster in the welcome kit, or take it off",
        description: "Upload it first with POST /social/media. It is posted with the announcement. Until the college approves the kit. Audited.",
        params: InstitutionParams,
        body: WelcomeKitPoster,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { kit } = await kitOf(request.params.id);
      const { photoId } = request.body;
      let claimed: PostPhoto[] = [];
      let after: WelcomeKitDoc;
      try {
        claimed = photoId ? await claimPhotos(db(), request.auth!.userId, [photoId], kit._id, "body/photoId") : [];
        const poster = claimed[0] ?? null;
        after = await changeKit(request, kit, { poster }, { poster: { from: kit.poster?.url ?? null, to: poster?.url ?? null } });
      } catch (err) {
        await releasePhotos(db(), [kit._id], claimed.filter((p) => p.key !== kit.poster?.key));
        throw err;
      }
      if (kit.poster && kit.poster.key !== after.poster?.key) await releasePhotos(db(), [kit._id], [kit.poster]);
      return ok(request, await kitView(db(), after));
    },
  );

  app.post(
    "/institutions/:id/welcome-kit/reel",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Put a link to a reel in the welcome kit, or take it off",
        description: "Videos aren't uploaded to Ruxstar: link to where the reel is. Until the college approves the kit. Audited.",
        params: InstitutionParams,
        body: WelcomeKitReel,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { kit } = await kitOf(request.params.id);
      const reelUrl = request.body.url?.trim() || null;
      return ok(request, await kitView(db(), await changeKit(request, kit, { reelUrl }, { reelUrl: { from: kit.reelUrl, to: reelUrl } })));
    },
  );

  app.post(
    "/institutions/:id/welcome-kit/send",
    {
      preHandler: [requireRuxstar("institutions.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Send the welcome kit to the college's verified representatives to review",
        description: "A draft, or after they asked for changes. They approve it, which posts the announcement, or ask for changes. Audited; they are told.",
        params: InstitutionParams,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { institution, kit } = await kitOf(request.params.id);
      if (kit.status === "ready") throw new AppError("CONFLICT", "It is already with the college.");
      const after = await changeKit(request, kit, { status: "ready", sentBy: request.auth!.userId, sentAt: new Date() }, { status: { from: kit.status, to: "ready" } });
      await notifyInstitution(db(), app.log, {
        actor: request.auth!.userId,
        type: "institution.welcome_kit_ready",
        title: `${institution.name}'s welcome kit is ready`,
        body: "A QR code for the campus and a welcome post for your college community. Approve it, or ask for changes.",
        to: (await verifiedReps(db(), institution._id)).map((r) => ({ userId: r.userId, link: { screen: "institution_welcome_kit", id: institution._id.toHexString() } })),
      });
      return ok(request, await kitView(db(), after));
    },
  );
};

export default colleges;
