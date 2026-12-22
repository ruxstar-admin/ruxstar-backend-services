import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type CommunityDoc, type CommunityRole, type Database } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import {
  COMMUNITY_NAME_MIN,
  CommunityCreate,
  CommunityList,
  CommunityListQuery,
  CommunityMemberList,
  CommunityMemberParams,
  CommunityParams,
  CommunityPatch,
  CommunityResult,
  RoleBody,
  type Community,
} from "./community-contracts.js";
import { Done, Page } from "./contracts.js";
import { canJoinClub } from "./institution-access.js";
import { authorsOf, signedInIfPossible } from "./shared.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });

/** "Hyderabad Startups!" becomes "hyderabad-startups". Two names with the same address are the same community. */
export const slugOf = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "community";

const idOf = (hex: string) => new ObjectId(hex);
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const communityView = (c: WithId<CommunityDoc>, myRole: CommunityRole | null): Community => ({
  id: c._id.toHexString(),
  name: c.name,
  slug: c.slug,
  about: c.about,
  memberCount: c.memberCount,
  myRole,
  institutionId: c.institutionId?.toHexString() ?? null,
  createdAt: c.createdAt.toISOString(),
});

/** Starts a community, or an institution's club, with `me` as its admin. */
export async function startCommunity(db: Database, me: ObjectId, body: { name: string; about?: string | undefined }, institutionId: ObjectId | null = null) {
  const name = body.name.trim();
  if (name.length < COMMUNITY_NAME_MIN) {
    throw new AppError("VALIDATION_FAILED", "Use at least 3 letters for the name.", [{ path: "body/name", message: "Too short" }]);
  }
  const now = new Date();
  const doc: CommunityDoc = {
    _id: new ObjectId(),
    name,
    nameKey: name.toLowerCase(),
    slug: slugOf(name),
    about: (body.about ?? "").trim(),
    createdBy: me,
    memberCount: 1,
    status: "live",
    ...(institutionId ? { institutionId } : {}),
    ...stamp(now),
  };
  try {
    await db.communities.insertOne(doc);
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) throw new AppError("COMMUNITY_NAME_TAKEN");
    throw err;
  }
  await db.communityMembers.insertOne({ communityId: doc._id, userId: me, role: "admin", joinedAt: now });
  return communityView(doc as WithId<CommunityDoc>, "admin");
}

const liveCommunity = async (db: Database, id: ObjectId) => {
  const found = await db.communities.findOne({ _id: id, status: "live" });
  if (!found) throw new AppError("NOT_FOUND", "That community isn't here any more.");
  return found;
};

const membershipOf = (db: Database, communityId: ObjectId, userId: ObjectId) => db.communityMembers.findOne({ communityId, userId });
const adminCount = (db: Database, communityId: ObjectId) => db.communityMembers.countDocuments({ communityId, role: "admin" });

/** Only the community's admins. Returns their membership. */
async function requireAdmin(db: Database, communityId: ObjectId, userId: ObjectId) {
  const mine = await membershipOf(db, communityId, userId);
  if (mine?.role !== "admin") throw new AppError("FORBIDDEN", "Only the community's admins can do that.");
  return mine;
}

/** Admins can remove any post in their community. */
export const isCommunityAdmin = async (db: Database, communityId: ObjectId, userId: ObjectId) =>
  (await membershipOf(db, communityId, userId))?.role === "admin";

/** Admins and members granted posting can post in a community. Everyone else can read it only. */
export async function assertCanPost(db: Database, communityId: ObjectId, userId: ObjectId) {
  const community = await liveCommunity(db, communityId);
  const mine = await membershipOf(db, communityId, userId);
  if (mine?.role !== "admin" && mine?.role !== "poster") {
    throw new AppError("FORBIDDEN", "Only admins and members granted posting can post in this community.");
  }
  return community;
}

/** Each community with the signed-in person's role in it, read in one query for the whole list. */
export async function viewsOf(db: Database, communities: WithId<CommunityDoc>[], me: ObjectId | null): Promise<Community[]> {
  const mine =
    me && communities.length > 0
      ? await db.communityMembers
          .find({ userId: me, communityId: { $in: communities.map((c) => c._id) } }, { projection: { communityId: 1, role: 1 } })
          .toArray()
      : [];
  const roles = new Map(mine.map((m) => [m.communityId.toHexString(), m.role]));
  return communities.map((c) => communityView(c, roles.get(c._id.toHexString()) ?? null));
}

/** Public communities: anyone reads and joins; admins run them; posting is for admins and granted posters. */
const communities: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.post(
    "/communities",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 5),
      schema: {
        tags: ["social"],
        summary: "Start a public community. You become its admin.",
        description: "Anyone signed in can start one. Its name works as its address, so no other community can use a name that reads the same once spaces and punctuation are dropped.",
        body: CommunityCreate,
        response: { 201: CommunityResult, ...Errors },
        security,
      },
    },
    async (request, reply) => reply.status(201).send(ok(request, await startCommunity(db(), request.auth!.userId, request.body))),
  );

  app.get(
    "/communities",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "Find public communities by the start of their name, newest first",
        querystring: CommunityListQuery,
        response: { 200: CommunityList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const q = request.query.q?.trim().toLowerCase();
      const { items, nextCursor } = await findPage(db().communities, {
        filter: { status: "live", ...(q ? { nameKey: { $regex: `^${escapeRegex(q)}` } } : {}) },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, await viewsOf(db(), items, request.auth?.userId ?? null), nextCursor);
    },
  );

  app.get(
    "/communities/mine",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The communities you are in, the one you joined last first",
        querystring: Page,
        response: { 200: CommunityList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { items, nextCursor } = await findPage(db().communityMembers, {
        filter: { userId: me },
        sortField: "joinedAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      const found = await db().communities.find({ _id: { $in: items.map((m) => m.communityId) }, status: "live" }).toArray();
      const byId = new Map(found.map((c) => [c._id.toHexString(), c]));
      const rows = items.flatMap((m) => {
        const community = byId.get(m.communityId.toHexString());
        return community ? [communityView(community, m.role)] : [];
      });
      return page(request, rows, nextCursor);
    },
  );

  app.get(
    "/communities/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A community, with your role in it",
        params: CommunityParams,
        response: { 200: CommunityResult, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const found = await liveCommunity(db(), idOf(request.params.id));
      return ok(request, (await viewsOf(db(), [found], request.auth?.userId ?? null))[0]!);
    },
  );

  app.patch(
    "/communities/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Change a community's name or its about text. Admins only.",
        description: "The address (slug) stays as it was made. A new name must not be the name of another community.",
        params: CommunityParams,
        body: CommunityPatch,
        response: { 200: CommunityResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const community = await liveCommunity(db(), idOf(request.params.id));
      await requireAdmin(db(), community._id, me);
      const name = request.body.name?.trim();
      if (name !== undefined) {
        if (name.length < COMMUNITY_NAME_MIN) {
          throw new AppError("VALIDATION_FAILED", "Use at least 3 letters for the name.", [{ path: "body/name", message: "Too short" }]);
        }
        const clash = await db().communities.findOne({ slug: slugOf(name), _id: { $ne: community._id } }, { projection: { _id: 1 } });
        if (clash) throw new AppError("COMMUNITY_NAME_TAKEN");
      }
      await db().communities.updateOne(
        { _id: community._id },
        {
          $set: {
            ...(name !== undefined ? { name, nameKey: name.toLowerCase() } : {}),
            ...(request.body.about !== undefined ? { about: request.body.about.trim() } : {}),
            updatedAt: new Date(),
          },
        },
      );
      const fresh = await liveCommunity(db(), community._id);
      return ok(request, (await viewsOf(db(), [fresh], me))[0]!);
    },
  );

  app.post(
    "/communities/:id/join",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Join a community as a member. Joining again changes nothing.",
        description: "An institution's club is only for its linked students and verified representatives; anyone else is FORBIDDEN.",
        params: CommunityParams,
        response: { 200: CommunityResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const community = await liveCommunity(db(), idOf(request.params.id));
      if (!(await membershipOf(db(), community._id, me))) {
        if (community.institutionId && !(await canJoinClub(db(), community.institutionId, me))) {
          throw new AppError("FORBIDDEN", "This club is for the institution's students and representatives.");
        }
        try {
          await db().communityMembers.insertOne({ communityId: community._id, userId: me, role: "member", joinedAt: new Date() });
          await db().communities.updateOne({ _id: community._id }, { $inc: { memberCount: 1 } });
        } catch (err) {
          // Two taps at once: the unique row keeps one membership, and only the insert that won counts.
          if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
        }
      }
      const fresh = await liveCommunity(db(), community._id);
      return ok(request, (await viewsOf(db(), [fresh], me))[0]!);
    },
  );

  app.post(
    "/communities/:id/leave",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Leave a community. The last admin must make another member an admin first.",
        description: "When the last admin is also the last member, leaving closes the community.",
        params: CommunityParams,
        response: { 200: CommunityResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const community = await db().communities.findOne({ _id: idOf(request.params.id) });
      if (!community) throw new AppError("NOT_FOUND", "That community isn't here any more.");
      const mine = await membershipOf(db(), community._id, me);
      if (mine) {
        if (mine.role === "admin" && (await adminCount(db(), community._id)) === 1) {
          const others = await db().communityMembers.countDocuments({ communityId: community._id, userId: { $ne: me } });
          if (others > 0) throw new AppError("CONFLICT", "Make another member an admin before you leave.");
          // Only while no one else has joined in the meantime.
          const closed = await db().communities.updateOne(
            { _id: community._id, status: "live", memberCount: 1 },
            { $set: { status: "closed", memberCount: 0, updatedAt: new Date() } },
          );
          if (!closed.modifiedCount) throw new AppError("CONFLICT", "Someone just joined. Make them an admin before you leave.");
          await db().communityMembers.deleteOne({ communityId: community._id, userId: me });
        } else {
          const removed = await db().communityMembers.deleteOne({ communityId: community._id, userId: me });
          if (removed.deletedCount) await db().communities.updateOne({ _id: community._id }, { $inc: { memberCount: -1 } });
        }
      }
      const fresh = await db().communities.findOne({ _id: community._id });
      return ok(request, (await viewsOf(db(), [fresh ?? community], me))[0]!);
    },
  );

  app.get(
    "/communities/:id/members",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A community's members, newest first, with their role",
        params: CommunityParams,
        querystring: Page,
        response: { 200: CommunityMemberList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const community = await liveCommunity(db(), idOf(request.params.id));
      const { items, nextCursor } = await findPage(db().communityMembers, {
        filter: { communityId: community._id },
        sortField: "joinedAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      const authors = await authorsOf(db(), items.map((m) => m.userId));
      const rows = items.flatMap((m) => {
        const author = authors.get(m.userId.toHexString());
        return author ? [{ ...author, role: m.role, joinedAt: m.joinedAt.toISOString() }] : [];
      });
      return page(request, rows, nextCursor);
    },
  );

  app.put(
    "/communities/:id/members/:userId/role",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Make a member an admin, a poster or a member. Admins only.",
        description: "A community always keeps at least one admin.",
        params: CommunityMemberParams,
        body: RoleBody,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const community = await liveCommunity(db(), idOf(request.params.id));
      await requireAdmin(db(), community._id, request.auth!.userId);
      const target = await membershipOf(db(), community._id, idOf(request.params.userId));
      if (!target) throw new AppError("NOT_FOUND", "That person is not a member of this community.");
      if (target.role === "admin" && request.body.role !== "admin" && (await adminCount(db(), community._id)) === 1) {
        throw new AppError("CONFLICT", "A community needs at least one admin.");
      }
      await db().communityMembers.updateOne({ communityId: community._id, userId: target.userId }, { $set: { role: request.body.role } });
      return ok(request, { done: true as const });
    },
  );

  app.delete(
    "/communities/:id/members/:userId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Remove a member from a community. Admins only. To leave yourself, use leave.",
        params: CommunityMemberParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const community = await liveCommunity(db(), idOf(request.params.id));
      const me = request.auth!.userId;
      await requireAdmin(db(), community._id, me);
      if (idOf(request.params.userId).equals(me)) throw new AppError("VALIDATION_FAILED", "To leave, use the leave action.", [{ path: "params/userId", message: "This is you" }]);
      const target = await membershipOf(db(), community._id, idOf(request.params.userId));
      if (!target) throw new AppError("NOT_FOUND", "That person is not a member of this community.");
      await db().communityMembers.deleteOne({ communityId: community._id, userId: target.userId });
      await db().communities.updateOne({ _id: community._id }, { $inc: { memberCount: -1 } });
      return ok(request, { done: true as const });
    },
  );
};

export default communities;
