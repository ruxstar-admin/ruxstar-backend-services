import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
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
import { ambassadorViews, decideAmbassador } from "../social/ambassadors.js";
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
import { claimPhotos, institutionOf, releasePhotos, verifiedReps } from "../social/institution-access.js";
import { InstitutionParams, ReasonBody } from "../social/institution-contracts.js";
import { ensureWelcomeKit, kitView } from "../social/welcome-kits.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** Ruxstar's college programmes in the console: campus ambassadors, and preparing each college's welcome kit. */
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
      preHandler: requireRuxstar("institutions.view", "people"),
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

  const collegePicks = () => new AppError("CONFLICT", "The college picks its own campus ambassadors now. You can still remove one.");
  // Kept so console screens from before colleges decided get a clear answer.
  for (const action of ["approve", "reject"] as const) {
    app.post(
      `/ambassadors/:id/${action}`,
      {
        preHandler: [requireRuxstar("institutions.manage"), idempotent],
        schema: {
          tags: ["ruxstar"],
          summary: "No longer Ruxstar's to decide: always CONFLICT",
          description: "The college's verified representatives approve and turn down applications.",
          deprecated: true,
          params: ConsoleAmbassadorParams,
          ...(action === "reject" ? { body: ReasonBody } : {}),
          response: { 200: ConsoleAmbassadorResult, ...Errors },
          security,
        },
      },
      async () => {
        throw collegePicks();
      },
    );
  }

  app.post(
    "/ambassadors/:id/remove",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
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
    async (request) => {
      const before = await db().ambassadors.findOne({ _id: new ObjectId(request.params.id) });
      const after = await decideAmbassador(app, request, before, "approved", "removed", { reason: request.body.reason.trim() });
      return ok(request, (await consoleViews([after]))[0]!);
    },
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
      preHandler: requireRuxstar("institutions.view", { in: "institutions" }),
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
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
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
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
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
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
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
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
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
