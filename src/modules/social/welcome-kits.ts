import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { MongoServerError, ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type Database, type InstitutionDoc, type PostDoc, type WelcomeKitDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { qrPng } from "../../platform/qr.js";
import { notifyInstitution } from "../notifications/notify.js";
import { notifyAnnouncement, notifyFollowersOfPost } from "../notifications/notify-posts.js";
import { ChangesBody, WELCOME_TEXT_MAX, WelcomeKitResult } from "./college-contracts.js";
import { institutionOf, peopleOf, photoView, requireRep } from "./institution-access.js";
import { InstitutionParams } from "./institution-contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const idOf = (hex: string) => new ObjectId(hex);

/** The welcome announcement Ruxstar drafts; its team and the college can change it before it is posted. */
export const welcomeText = (name: string, link: string) =>
  (
    `Welcome to ${name} on Ruxstar! This is our college's own community: news from campus, our clubs and our events, all in one ` +
    `place. Students, ask to join with your college details and we will add you. Scan the QR code on campus or open ${link}`
  ).slice(0, WELCOME_TEXT_MAX);

/**
 * The institution's welcome kit, made the first time with a QR code opening its college community and a drafted
 * announcement. Null while it has no college community. Safe to repeat and to run twice at once: the unique index keeps one.
 */
export async function ensureWelcomeKit(app: FastifyInstance, db: Database, institution: InstitutionDoc): Promise<WelcomeKitDoc | null> {
  const found = await db.welcomeKits.findOne({ institutionId: institution._id });
  if (found || !institution.communityId) return found;
  const link = `${app.config.siteUrl}/communities/${institution.communityId.toHexString()}`;
  const png = await qrPng(link);
  const key = `welcome-kits/${app.config.env}/${institution._id.toHexString()}/qr-${randomUUID()}.png`;
  const url = await app.media.save(key, png.data, "image/png");
  const kit: WelcomeKitDoc = {
    _id: new ObjectId(),
    institutionId: institution._id,
    communityId: institution.communityId,
    link,
    qr: { key, url, width: png.width },
    announcement: welcomeText(institution.name, link),
    poster: null,
    reelUrl: null,
    status: "draft",
    note: null,
    sentBy: null,
    sentAt: null,
    decidedBy: null,
    decidedAt: null,
    postId: null,
    ...stamp(),
  };
  try {
    await db.welcomeKits.insertOne(kit);
    return kit;
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    await app.media.remove(key);
    return db.welcomeKits.findOne({ institutionId: institution._id });
  }
}

export async function kitView(db: Database, kit: WelcomeKitDoc) {
  const person = kit.decidedBy ? await peopleOf(db, [kit.decidedBy]) : null;
  return {
    institutionId: kit.institutionId.toHexString(),
    communityId: kit.communityId.toHexString(),
    link: kit.link,
    qr: { url: kit.qr.url, width: kit.qr.width },
    announcement: kit.announcement,
    poster: photoView(kit.poster),
    reelUrl: kit.reelUrl,
    status: kit.status,
    note: kit.note,
    sentAt: kit.sentAt?.toISOString() ?? null,
    decidedBy: kit.decidedBy && person ? person(kit.decidedBy) : null,
    decidedAt: kit.decidedAt?.toISOString() ?? null,
    postId: kit.postId?.toHexString() ?? null,
    updatedAt: kit.updatedAt.toISOString(),
  };
}

/** The welcome kit Ruxstar sent the college's verified representatives to review. */
const welcomeKits: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  /** The kit once Ruxstar sent it. */
  async function sentKit(institutionId: ObjectId) {
    const kit = await db().welcomeKits.findOne({ institutionId });
    if (!kit || kit.status === "draft") throw new AppError("NOT_FOUND", "Ruxstar is still preparing your welcome kit.");
    return kit;
  }

  app.get(
    "/institutions/:id/welcome-kit",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The college's welcome kit from Ruxstar: a QR code to its community, a welcome announcement, a poster and a reel. Verified representatives only.",
        description: "NOT_FOUND until Ruxstar sends it. Print the QR code for the campus; approving the kit posts the announcement in the college community.",
        params: InstitutionParams,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      return ok(request, await kitView(db(), await sentKit(institution._id)));
    },
  );

  app.post(
    "/institutions/:id/welcome-kit/approve",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Approve the welcome kit. Verified representatives only.",
        description:
          "Posts its announcement, with the poster, in the college community as you: a public announcement its members are told " +
          "about (community.announcement). Only a kit waiting for you (`ready`).",
        params: InstitutionParams,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const kit = await sentKit(institution._id);
      if (kit.status !== "ready") throw new AppError("CONFLICT", kit.status === "approved" ? "You already approved it." : "Ruxstar is making the changes you asked for.");
      const now = new Date();
      const post: PostDoc = {
        _id: new ObjectId(),
        authorId: me,
        kind: "personal",
        communityId: kit.communityId,
        visibility: "public",
        announcement: true,
        announcedAt: now,
        text: kit.announcement,
        media: kit.poster ? [kit.poster] : [],
        counts: { likes: 0, comments: 0 },
        status: "live",
        editedAt: null,
        ...stamp(now),
      };
      const after = await db().transaction(async (session) => {
        const after = await db().welcomeKits.findOneAndUpdate(
          { _id: kit._id, status: "ready" },
          { $set: { status: "approved", decidedBy: me, decidedAt: now, postId: post._id, updatedAt: now } },
          { session, returnDocument: "after" },
        );
        if (!after) throw new AppError("CONFLICT", "The kit just changed. Refresh.");
        await db().posts.insertOne(post, { session });
        await db().users.updateOne({ _id: me }, { $inc: { "social.posts": 1 } }, { session });
        return after;
      });
      // After the answer, as for any announcement: the college community's members, then followers not already told.
      void (async () => {
        const community = await db().communities.findOne({ _id: kit.communityId }, { projection: { name: 1 } });
        const hasPhotos = post.media.length > 0;
        const members = community
          ? await notifyAnnouncement(db(), app.log, { actor: me, authorId: me, postId: post._id, communityId: kit.communityId, communityName: community.name, text: post.text, hasPhotos })
          : [];
        await notifyFollowersOfPost(db(), app.log, { authorId: me, businessId: null, postId: post._id, post, text: post.text, hasPhotos, skip: members });
      })();
      return ok(request, await kitView(db(), after));
    },
  );

  app.post(
    "/institutions/:id/welcome-kit/request-changes",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Ask Ruxstar to change the welcome kit. Verified representatives only.",
        description: "Ruxstar changes it and sends it again.",
        params: InstitutionParams,
        body: ChangesBody,
        response: { 200: WelcomeKitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const kit = await sentKit(institution._id);
      if (kit.status !== "ready") throw new AppError("CONFLICT", kit.status === "approved" ? "You already approved it." : "You already asked for changes.");
      const now = new Date();
      const note = request.body.note.trim();
      const after = await db().welcomeKits.findOneAndUpdate(
        { _id: kit._id, status: "ready" },
        { $set: { status: "changes", note, decidedBy: me, decidedAt: now, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "The kit just changed. Refresh.");
      const staff = await db().ruxstarStaff.find({ status: "active", permissions: "institutions.manage" }, { projection: { userId: 1 } }).toArray();
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.welcome_kit_changes",
        title: `${institution.name} wants welcome kit changes`,
        body: note,
        to: [...new Set([...(kit.sentBy ? [kit.sentBy] : []), ...staff.map((s) => s.userId)].map((u) => u.toHexString()))].map((userId) => ({
          userId: new ObjectId(userId),
          link: { screen: "console_institution", id: institution._id.toHexString() },
        })),
      });
      return ok(request, await kitView(db(), after));
    },
  );
};

export default welcomeKits;
