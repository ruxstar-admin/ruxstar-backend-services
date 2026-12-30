import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type CommunityDoc, type CommunityKind, type Database, type InstitutionDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { askToJoin, clubFilter, collegeOf, endLink, ensureLinkFresh, kindFilter, kindOf, REPS_ONLY, syncCollege, syncPerson } from "./college-sync.js";
import {
  COMMUNITY_NAME_MIN,
  CommunityCreate,
  CommunityJoinBody,
  CommunityJoinResult,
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
import { AMBASSADOR_POSITIONS } from "./college-contracts.js";
import { beforeCourseEnd, canJoinClub, institutionOf, keysOf, peopleOf, photoView, requireRep, studentPlace } from "./institution-access.js";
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

type CollegeBlock = NonNullable<Community["college"]>;

const CLUB_ADMINS_SHOWN = 6;

/** The institution behind each college community, by institution id, read in a few queries for the whole list. */
async function collegeBlocks(db: Database, ids: ObjectId[], me: ObjectId | null): Promise<Map<string, CollegeBlock>> {
  if (!ids.length) return new Map();
  const counted = (rows: { _id: ObjectId; n: number }[]) => new Map(rows.map((r) => [r._id.toHexString(), r.n]));
  const [institutions, students, clubs, reps, links] = await Promise.all([
    db.institutions.find({ _id: { $in: ids } }).toArray(),
    db.institutionStudents
      .aggregate<{ _id: ObjectId; n: number }>([{ $match: { institutionId: { $in: ids }, status: "active", ...beforeCourseEnd() } }, { $group: { _id: "$institutionId", n: { $sum: 1 } } }])
      .toArray()
      .then(counted),
    db.communities
      .aggregate<{ _id: ObjectId; n: number }>([{ $match: { institutionId: { $in: ids }, status: "live", kind: { $ne: "college" } } }, { $group: { _id: "$institutionId", n: { $sum: 1 } } }])
      .toArray()
      .then(counted),
    me ? db.institutionReps.find({ institutionId: { $in: ids }, userId: me }, { projection: { institutionId: 1, status: 1 } }).toArray() : [],
    me
      ? db.institutionStudents
          .find({ institutionId: { $in: ids }, userId: me }, { sort: { requestedAt: -1 }, projection: { institutionId: 1, status: 1, reason: 1, decidedAt: 1, updatedAt: 1, courseEndAt: 1 } })
          .toArray()
      : [],
  ]);
  return new Map(
    institutions.map((i) => {
      const key = i._id.toHexString();
      return [
        key,
        {
          institutionId: key,
          type: i.type,
          city: i.cityName,
          address: i.address,
          website: i.website,
          status: i.status,
          logo: photoView(i.logo),
          cover: photoView(i.cover),
          studentCount: students.get(key) ?? 0,
          clubCount: clubs.get(key) ?? 0,
          me: {
            representative: reps.find((r) => r.institutionId.equals(i._id))?.status ?? null,
            ...studentPlace(links.filter((l) => l.institutionId.equals(i._id))),
          },
        },
      ];
    }),
  );
}

/** Each community with the signed-in person's role in it, a club's college and a college's institution, read in a few queries for the whole list. */
export async function viewsOf(db: Database, communities: WithId<CommunityDoc>[], me: ObjectId | null): Promise<Community[]> {
  const institutionsOf = (kind: CommunityKind) => communities.flatMap((c) => (kindOf(c) === kind && c.institutionId ? [c.institutionId] : []));
  const clubOf = institutionsOf("club");
  const collegeIds = institutionsOf("college");
  const clubIds = communities.filter((c) => kindOf(c) === "club").map((c) => c._id);
  const [mine, parents, colleges, admins, ambassadors] = await Promise.all([
    me && communities.length > 0
      ? db.communityMembers.find({ userId: me, communityId: { $in: communities.map((c) => c._id) } }, { projection: { communityId: 1, role: 1 } }).toArray()
      : [],
    clubOf.length ? db.communities.find({ kind: "college", institutionId: { $in: clubOf } }, { projection: { name: 1, slug: 1, institutionId: 1 } }).toArray() : [],
    collegeBlocks(db, collegeIds, me),
    clubIds.length
      ? db.communityMembers.find({ communityId: { $in: clubIds }, role: "admin" }, { sort: { joinedAt: 1 }, projection: { communityId: 1, userId: 1 } }).toArray()
      : [],
    collegeIds.length ? db.ambassadors.find({ institutionId: { $in: collegeIds }, status: "approved", $or: [{ termEndsAt: null }, { termEndsAt: { $gt: new Date() } }] }, { projection: { institutionId: 1, userId: 1, position: 1 } }).toArray() : [],
  ]);
  const person = await peopleOf(db, [...ambassadors, ...admins].map((a) => a.userId));
  const roles = new Map(mine.map((m) => [m.communityId.toHexString(), m.role]));
  return communities.map((c) => {
    const kind = kindOf(c);
    const parent = kind === "club" ? parents.find((p) => p.institutionId?.equals(c.institutionId!)) : undefined;
    return {
      id: c._id.toHexString(),
      name: c.name,
      slug: c.slug,
      about: c.about,
      memberCount: c.memberCount,
      myRole: roles.get(c._id.toHexString()) ?? null,
      kind,
      institutionId: c.institutionId?.toHexString() ?? null,
      parent: parent ? { id: parent._id.toHexString(), name: parent.name, slug: parent.slug } : null,
      college: (kind === "college" && colleges.get(c.institutionId!.toHexString())) || null,
      ambassadors:
        kind === "college"
          ? ambassadors
              .filter((a) => a.institutionId.equals(c.institutionId!))
              .sort((a, b) => AMBASSADOR_POSITIONS.indexOf(a.position) - AMBASSADOR_POSITIONS.indexOf(b.position))
              .map((a) => ({ position: a.position, user: person(a.userId) }))
          : [],
      admins: admins
        .filter((a) => a.communityId.equals(c._id))
        .slice(0, CLUB_ADMINS_SHOWN)
        .map((a) => person(a.userId)),
      createdAt: c.createdAt.toISOString(),
    };
  });
}

const viewOf = async (db: Database, community: WithId<CommunityDoc>, me: ObjectId | null) => (await viewsOf(db, [community], me))[0]!;

/** Starts a community, or a club inside a college community, with `me` as its admin. */
export async function startCommunity(
  db: Database,
  me: ObjectId,
  body: { name: string; about?: string | undefined },
  club: { institutionId: ObjectId; parentId: ObjectId } | null = null,
) {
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
    kind: club ? "club" : "general",
    ...(club ?? { parentId: null }),
    ...stamp(now),
  };
  try {
    await db.communities.insertOne(doc);
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) throw new AppError("COMMUNITY_NAME_TAKEN");
    throw err;
  }
  await db.communityMembers.insertOne({ communityId: doc._id, userId: me, role: "admin", joinedAt: now });
  return viewOf(db, doc as WithId<CommunityDoc>, me);
}

/** Starts a club in the institution's college community. Callers check `me` may. */
export async function startClub(db: Database, institution: InstitutionDoc, me: ObjectId, body: { name: string; about?: string | undefined }) {
  const college = (await collegeOf(db, institution._id)) ?? (await ensureCollegeCommunity(db, institution));
  return startCommunity(db, me, body, { institutionId: institution._id, parentId: college._id });
}

/** Addresses taken by others are tried with -2, -3 and so on. */
const SLUG_TRIES = 20;

/**
 * The institution's college community, made the first time with its name and about and the next free address, its clubs
 * under it, its verified representatives as admins and its linked students as members. Safe to repeat, and to run on two
 * instances at once: the unique index keeps one per institution. The institution points at it once its people are in.
 */
export async function ensureCollegeCommunity(db: Database, institution: InstitutionDoc): Promise<WithId<CommunityDoc>> {
  let college = await collegeOf(db, institution._id);
  const base = slugOf(institution.name);
  for (let n = 1; !college; n++) {
    const doc: CommunityDoc = {
      _id: new ObjectId(),
      name: institution.name,
      nameKey: institution.nameKey,
      slug: n === 1 ? base : `${base.slice(0, 55)}-${n}`,
      about: institution.about,
      createdBy: institution.createdBy,
      memberCount: 0,
      status: "live",
      kind: "college",
      institutionId: institution._id,
      parentId: null,
      ...stamp(),
    };
    try {
      await db.communities.insertOne(doc);
      college = doc as WithId<CommunityDoc>;
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 11000) || n >= SLUG_TRIES) throw err;
      // Another instance made it, or the address is taken and the next one is tried.
      college = await collegeOf(db, institution._id);
    }
  }
  await db.communities.updateMany(
    { institutionId: institution._id, kind: { $ne: "college" }, parentId: { $not: { $type: "objectId" } } },
    { $set: { kind: "club", parentId: college._id } },
  );
  await syncCollege(db, college, institution._id);
  if (!institution.communityId?.equals(college._id)) await db.institutions.updateOne({ _id: institution._id }, { $set: { communityId: college._id } });
  return college;
}

/**
 * Brings communities made before kinds up to date. Runs at every start and is safe to repeat: each community gets its
 * kind, each verified or on-hold institution without a college community gets one with its admins, members and clubs,
 * and each institution gets the keys that find it again by name and city or registration number. Once done, a run finds
 * nothing to change.
 */
export async function migrateCommunities(db: Database): Promise<{ kinds: number; colleges: number; keys: number }> {
  const clubs = await db.communities.updateMany({ kind: { $exists: false }, institutionId: { $type: "objectId" } }, { $set: { kind: "club" } });
  const general = await db.communities.updateMany({ kind: { $exists: false } }, { $set: { kind: "general", parentId: null } });
  const waiting = await db.institutions.find({ status: { $in: ["verified", "suspended"] }, communityId: { $not: { $type: "objectId" } } }).toArray();
  for (const institution of waiting) await ensureCollegeCommunity(db, institution);
  const unkeyed = await db.institutions.find({ matchKey: { $exists: false } }, { projection: { name: 1, cityName: 1, registrationNo: 1 } }).toArray();
  if (unkeyed.length) await db.institutions.bulkWrite(unkeyed.map((i) => ({ updateOne: { filter: { _id: i._id }, update: { $set: keysOf(i) } } })));
  return { kinds: clubs.modifiedCount + general.modifiedCount, colleges: waiting.length, keys: unkeyed.length };
}

export const liveCommunity = async (db: Database, id: ObjectId) => {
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

/** Only a college community, with its institution. */
export async function collegeAndInstitution(db: Database, id: ObjectId) {
  const community = await liveCommunity(db, id);
  if (kindOf(community) !== "college" || !community.institutionId) throw new AppError("NOT_FOUND", "Only a college community has clubs.");
  return { community, institution: await institutionOf(db, community.institutionId) };
}

export const ON_HOLD = "This college is on hold. No one can join it or its clubs for now.";

/**
 * Public communities: anyone reads them. General ones anyone joins; joining a college community asks to be linked as its
 * student, and its clubs are only for its students and representatives. Admins run them; posting is for admins and
 * granted posters.
 */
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
        summary: "Find public communities by the start of their name, newest first, of one kind or all",
        querystring: CommunityListQuery,
        response: { 200: CommunityList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const q = request.query.q?.trim().toLowerCase();
      const { kind } = request.query;
      const { items, nextCursor } = await findPage(db().communities, {
        filter: { status: "live", ...(q ? { nameKey: { $regex: `^${escapeRegex(q)}` } } : {}), ...(kind ? kindFilter(kind) : {}) },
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
      const inOrder = items.flatMap((m) => byId.get(m.communityId.toHexString()) ?? []);
      return page(request, await viewsOf(db(), inOrder, me), nextCursor);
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
      return ok(request, await viewOf(db(), found, request.auth?.userId ?? null));
    },
  );

  app.patch(
    "/communities/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Change a community's name or its about text. Admins only.",
        description:
          "The address (slug) stays as it was made. A new name must not be the name of another community. A college community " +
          "takes both from its institution's page: CONFLICT here, change them with PATCH /institutions/:id.",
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
      if (kindOf(community) === "college") {
        throw new AppError("CONFLICT", "A college community's name and about come from its institution's page. Change them there.");
      }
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
      return ok(request, await viewOf(db(), fresh, me));
    },
  );

  /** Joining a college community asks to be linked as its student. True while that request waits for its representatives. */
  async function joinCollege(community: WithId<CommunityDoc>, me: ObjectId, body: { rollNo?: string; course?: string; year?: number }) {
    const institution = await institutionOf(db(), community.institutionId!);
    if (institution.status !== "verified") throw new AppError("CONFLICT", ON_HOLD);
    const link = await db().institutionStudents.findOne({ institutionId: institution._id, userId: me, status: { $in: ["requested", "active"] } });
    if (link?.status === "active" && (await ensureLinkFresh(db(), link, app.log)).status === "active") {
      await syncPerson(db(), institution._id, me);
      return false;
    }
    if (!link || link.status === "active") await askToJoin(db(), app.log, institution, me, body);
    return true;
  }

  app.post(
    "/communities/:id/join",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Join a community as a member. Joining again changes nothing.",
        description:
          "A club is only for its institution's linked students and verified representatives; anyone else is FORBIDDEN. Joining a " +
          "college community asks its representatives to link you as the institution's student, like POST /institutions/:id/join " +
          "with the same optional details: `requested` is true while they haven't answered, and you are a member once they approve. " +
          "A college or club whose institution is on hold is a CONFLICT. The body is only read for a college community.",
        params: CommunityParams,
        body: CommunityJoinBody,
        response: { 200: CommunityJoinResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const community = await liveCommunity(db(), idOf(request.params.id));
      const kind = kindOf(community);
      let requested = false;
      if (!(await membershipOf(db(), community._id, me))) {
        if (kind === "college") requested = await joinCollege(community, me, request.body ?? {});
        else {
          if (kind === "club") {
            const institution = await institutionOf(db(), community.institutionId!);
            if (institution.status === "suspended") throw new AppError("CONFLICT", ON_HOLD);
            if (!(await canJoinClub(db(), institution._id, me))) throw new AppError("FORBIDDEN", "This club is for the institution's students and representatives.");
          }
          try {
            await db().communityMembers.insertOne({ communityId: community._id, userId: me, role: "member", joinedAt: new Date() });
            await db().communities.updateOne({ _id: community._id }, { $inc: { memberCount: 1 } });
          } catch (err) {
            // Two taps at once: the unique row keeps one membership, and only the insert that won counts.
            if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
          }
        }
      }
      const fresh = await liveCommunity(db(), community._id);
      return ok(request, { ...(await viewOf(db(), fresh, me)), requested });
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
        description:
          "When the last admin is also the last member, leaving closes the community. Leaving a college community ends your link to " +
          "its institution as a student (you leave its clubs too) or takes back your request to join; its admins are its " +
          "representatives and can't leave this way (CONFLICT).",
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
      if (kindOf(community) === "college" && community.institutionId) {
        const institutionId = community.institutionId;
        const link = await db().institutionStudents.findOne({ institutionId, userId: me, status: { $in: ["requested", "correction_requested", "active"] } });
        if (link?.status === "active") await endLink(db(), link, "left", app.log);
        else if (link) await db().institutionStudents.deleteOne({ _id: link._id, status: { $in: ["requested", "correction_requested"] } });
        else if (mine?.role === "admin") {
          throw new AppError("CONFLICT", "You are an admin here as the institution's verified representative. Ruxstar takes that away when you no longer represent it.");
        } else if (mine) await syncPerson(db(), institutionId, me);
      } else if (mine) {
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
      return ok(request, await viewOf(db(), fresh ?? community, me));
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
        description:
          "A community always keeps at least one admin. In a college community the admins are the institution's verified " +
          "representatives: making someone admin there, or an admin anything else, is a CONFLICT.",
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
      const changesAdmin = (target.role === "admin") !== (request.body.role === "admin");
      if (kindOf(community) === "college" && changesAdmin) throw new AppError("CONFLICT", REPS_ONLY);
      if (target.role === "admin" && request.body.role !== "admin" && (await adminCount(db(), community._id)) === 1) {
        throw new AppError("CONFLICT", "A community needs at least one admin.");
      }
      // A role an admin sets is theirs: it no longer goes with an ambassador's position.
      await db().communityMembers.updateOne({ communityId: community._id, userId: target.userId }, { $set: { role: request.body.role }, $unset: { ambassador: "" } });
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
        description:
          "In a college community this removes a linked student from the institution, like DELETE /institutions/:id/students/:userId: " +
          "they leave its clubs too. Its admins are its representatives and can't be removed here (CONFLICT).",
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
      if (kindOf(community) === "college" && community.institutionId) {
        if (target.role === "admin") throw new AppError("CONFLICT", REPS_ONLY);
        const link = await db().institutionStudents.findOne({ institutionId: community.institutionId, userId: target.userId, status: "active" });
        if (link) await endLink(db(), link, "removed", app.log);
        else await syncPerson(db(), community.institutionId, target.userId);
        return ok(request, { done: true as const });
      }
      await db().communityMembers.deleteOne({ communityId: community._id, userId: target.userId });
      await db().communities.updateOne({ _id: community._id }, { $inc: { memberCount: -1 } });
      return ok(request, { done: true as const });
    },
  );

  // Clubs of a college community.

  app.get(
    "/communities/:id/clubs",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A college community's clubs, newest first",
        description: "Only a college community has clubs; for any other this is NOT_FOUND.",
        params: CommunityParams,
        querystring: Page,
        response: { 200: CommunityList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const { institution } = await collegeAndInstitution(db(), idOf(request.params.id));
      const { items, nextCursor } = await findPage(db().communities, {
        filter: clubFilter(institution._id),
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, await viewsOf(db(), items, request.auth?.userId ?? null), nextCursor);
    },
  );

  app.post(
    "/communities/:id/clubs",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 10),
      schema: {
        tags: ["social"],
        summary: "Start a club in a college community. Its admins only; you become the club's admin.",
        description:
          "A club is only for the institution's linked students and verified representatives. CONFLICT while the college is on hold. " +
          "The same as POST /institutions/:id/clubs. Students propose clubs with POST /communities/:id/club-proposals instead.",
        params: CommunityParams,
        body: CommunityCreate,
        response: { 201: CommunityResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const { institution } = await collegeAndInstitution(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      return reply.status(201).send(ok(request, await startClub(db(), institution, me, request.body)));
    },
  );
};

export default communities;
