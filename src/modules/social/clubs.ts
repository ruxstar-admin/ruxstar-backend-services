import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type ClubProposalDoc, type Database } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyClubs } from "../notifications/notify.js";
import { ignoreDuplicate, kindOf } from "./college-sync.js";
import { collegeAndInstitution, liveCommunity, ON_HOLD, slugOf, startCommunity } from "./communities.js";
import {
  ClubHeadsBody,
  ClubHeadsResult,
  ClubProposalApprove,
  ClubProposalList,
  ClubProposalListQuery,
  ClubProposalParams,
  ClubProposalResult,
  COMMUNITY_NAME_MIN,
  CommunityCreate,
  CommunityParams,
  type ClubProposal,
} from "./community-contracts.js";
import { RejectBody } from "./institution-contracts.js";
import { beforeCourseEnd, canJoinClub, institutionOf, peopleOf, repOf, requireRep, verifiedReps } from "./institution-access.js";
import { authorsOf, signedInIfPossible } from "./shared.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });

const idOf = (hex: string) => new ObjectId(hex);

async function proposalViews(db: Database, docs: ClubProposalDoc[]): Promise<ClubProposal[]> {
  const clubIds = docs.flatMap((p) => (p.clubId ? [p.clubId] : []));
  const [person, clubs] = await Promise.all([
    peopleOf(db, docs.flatMap((p) => (p.headId ? [p.proposerId, p.headId] : [p.proposerId]))),
    clubIds.length ? db.communities.find({ _id: { $in: clubIds } }, { projection: { name: 1, slug: 1 } }).toArray() : [],
  ]);
  return docs.map((p) => {
    const club = p.clubId ? clubs.find((c) => c._id.equals(p.clubId!)) : undefined;
    return {
      id: p._id.toHexString(),
      communityId: p.communityId.toHexString(),
      name: p.name,
      about: p.about,
      status: p.status,
      proposer: person(p.proposerId),
      head: p.headId ? person(p.headId) : null,
      club: club ? { id: club._id.toHexString(), name: club.name, slug: club.slug } : null,
      reason: p.reason,
      decidedAt: p.decidedAt?.toISOString() ?? null,
      createdAt: p.createdAt.toISOString(),
    };
  });
}

/** A club's admins, with when each joined, newest first. */
async function headsOf(db: Database, communityId: ObjectId) {
  const rows = await db.communityMembers.find({ communityId, role: "admin" }).sort({ joinedAt: -1, _id: -1 }).toArray();
  const authors = await authorsOf(db, rows.map((m) => m.userId));
  return rows.flatMap((m) => {
    const author = authors.get(m.userId.toHexString());
    return author ? [{ ...author, role: m.role, joinedAt: m.joinedAt.toISOString() }] : [];
  });
}

/**
 * Clubs of a college community: its linked students propose them and its verified representatives answer, approving
 * makes the club with a head as its admin, and the representatives hand a club to new heads whenever they need to.
 */
const clubs: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.post(
    "/communities/:id/club-proposals",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 5),
      schema: {
        tags: ["social"],
        summary: "Propose a club in your college community. Its linked students only.",
        description:
          "Its verified representatives are told and answer. You have one pending proposal per college at a time: another is a " +
          "CONFLICT. A name another community uses is COMMUNITY_NAME_TAKEN. Representatives start clubs themselves with " +
          "POST /communities/:id/clubs (FORBIDDEN here). CONFLICT while the college is on hold.",
        params: CommunityParams,
        body: CommunityCreate,
        response: { 201: ClubProposalResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const { community, institution } = await collegeAndInstitution(db(), idOf(request.params.id));
      if (institution.status !== "verified") throw new AppError("CONFLICT", ON_HOLD);
      const [rep, student] = await Promise.all([
        repOf(db(), institution._id, me),
        db().institutionStudents.findOne({ institutionId: institution._id, userId: me, status: "active", ...beforeCourseEnd() }, { projection: { _id: 1 } }),
      ]);
      if (rep?.status === "verified") throw new AppError("FORBIDDEN", "You represent this college, so start the club yourself.");
      if (!student) throw new AppError("FORBIDDEN", "Only the college's linked students can propose a club.");
      const name = request.body.name.trim();
      if (name.length < COMMUNITY_NAME_MIN) {
        throw new AppError("VALIDATION_FAILED", "Use at least 3 letters for the name.", [{ path: "body/name", message: "Too short" }]);
      }
      if (await db().communities.findOne({ slug: slugOf(name) }, { projection: { _id: 1 } })) throw new AppError("COMMUNITY_NAME_TAKEN");
      const now = new Date();
      const doc: ClubProposalDoc = {
        _id: new ObjectId(),
        institutionId: institution._id,
        communityId: community._id,
        proposerId: me,
        name,
        about: (request.body.about ?? "").trim(),
        status: "pending",
        decidedBy: null,
        decidedAt: null,
        reason: null,
        clubId: null,
        headId: null,
        ...stamp(now),
      };
      try {
        await db().clubProposals.insertOne(doc);
      } catch (err) {
        if (err instanceof MongoServerError && err.code === 11000) {
          throw new AppError("CONFLICT", "You already have a club proposal waiting here. Its representatives will answer.");
        }
        throw err;
      }
      const user = await db().users.findOne({ _id: me }, { projection: { name: 1 } });
      await notifyClubs(db(), app.log, {
        actor: me,
        type: "community.club_proposal",
        title: `${institution.name}: a club proposal`,
        body: `${user?.name || "A student"} proposed ${name}.`,
        to: (await verifiedReps(db(), institution._id)).map((r) => ({ userId: r.userId, link: { screen: "club_proposals", id: community._id.toHexString() } })),
      });
      return reply.status(201).send(ok(request, (await proposalViews(db(), [doc]))[0]!));
    },
  );

  app.get(
    "/communities/:id/club-proposals",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "A college community's club proposals, newest first, of one status or all",
        description: "Its verified representatives see every proposal; anyone else sees only their own.",
        params: CommunityParams,
        querystring: ClubProposalListQuery,
        response: { 200: ClubProposalList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { community, institution } = await collegeAndInstitution(db(), idOf(request.params.id));
      const rep = await repOf(db(), institution._id, me);
      const { status } = request.query;
      const filter: Filter<ClubProposalDoc> = { communityId: community._id, ...(rep?.status === "verified" ? {} : { proposerId: me }), ...(status ? { status } : {}) };
      const { items, nextCursor } = await findPage(db().clubProposals, { filter, sortField: "createdAt", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, await proposalViews(db(), items), nextCursor);
    },
  );

  /** A pending proposal in this college community, for one of its verified representatives to answer. */
  async function proposalFor(params: { id: string; proposalId: string }, me: ObjectId) {
    const { community, institution } = await collegeAndInstitution(db(), idOf(params.id));
    await requireRep(db(), institution, me);
    const found = await db().clubProposals.findOne({ _id: idOf(params.proposalId), communityId: community._id });
    if (!found) throw new AppError("NOT_FOUND", "That proposal isn't here.");
    if (found.status !== "pending") throw new AppError("CONFLICT", "This proposal was already answered.");
    return { community, institution, found };
  }

  app.post(
    "/communities/:id/club-proposals/:proposalId/approve",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Approve a club proposal: the club is made with its head as admin. Verified representatives only.",
        description:
          "The proposer runs it unless you choose `headId`. A head who isn't the institution's linked student or verified " +
          "representative is a VALIDATION_FAILED; a proposer who no longer is, a CONFLICT until you choose someone. The proposer " +
          "is told, and so is a head you chose. A name another community took since is COMMUNITY_NAME_TAKEN, and the proposal waits.",
        params: ClubProposalParams,
        body: ClubProposalApprove,
        response: { 200: ClubProposalResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { community, institution, found } = await proposalFor(request.params, me);
      const chosen = request.body?.headId;
      const headId = chosen ? idOf(chosen) : found.proposerId;
      if (!(await canJoinClub(db(), institution._id, headId))) {
        if (chosen) {
          throw new AppError("VALIDATION_FAILED", "Choose one of the institution's linked students or verified representatives to run the club.", [
            { path: "body/headId", message: "Not its student or representative" },
          ]);
        }
        throw new AppError("CONFLICT", "The student who proposed it is no longer linked to the college. Choose someone else to run the club.");
      }
      const now = new Date();
      const claimed = await db().clubProposals.updateOne({ _id: found._id, status: "pending" }, { $set: { status: "approved", decidedBy: me, decidedAt: now, headId, updatedAt: now } });
      if (!claimed.modifiedCount) throw new AppError("CONFLICT", "This proposal was just answered.");
      let club;
      try {
        club = await startCommunity(db(), headId, { name: found.name, about: found.about }, { institutionId: institution._id, parentId: community._id });
      } catch (err) {
        await db().clubProposals.updateOne(
          { _id: found._id, status: "approved", clubId: null },
          { $set: { status: "pending", decidedBy: null, decidedAt: null, headId: null, updatedAt: new Date() } },
        );
        throw err;
      }
      const after = await db().clubProposals.findOneAndUpdate({ _id: found._id }, { $set: { clubId: idOf(club.id) } }, { returnDocument: "after" });
      const [view] = await proposalViews(db(), [after!]);
      const link = { screen: "community" as const, id: club.id };
      const byProposer = headId.equals(found.proposerId);
      await notifyClubs(db(), app.log, {
        actor: me,
        type: "community.club_approved",
        title: `${found.name} is a club now`,
        body: byProposer ? `${institution.name} approved it, and you run it.` : `${institution.name} approved it, with ${view!.head!.name} running it.`,
        to: [{ userId: found.proposerId, link }],
      });
      if (!byProposer && !headId.equals(me)) {
        await notifyClubs(db(), app.log, {
          actor: me,
          type: "community.club_head",
          title: `You run ${found.name}`,
          body: `${institution.name}'s representatives made you its head.`,
          to: [{ userId: headId, link }],
        });
      }
      return ok(request, view!);
    },
  );

  app.post(
    "/communities/:id/club-proposals/:proposalId/reject",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Turn down a club proposal. Verified representatives only.",
        description: "The proposer is told, with your reason, and can propose again.",
        params: ClubProposalParams,
        body: RejectBody,
        response: { 200: ClubProposalResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { community, institution, found } = await proposalFor(request.params, me);
      const now = new Date();
      const reason = request.body?.reason?.trim() || null;
      const after = await db().clubProposals.findOneAndUpdate(
        { _id: found._id, status: "pending" },
        { $set: { status: "rejected", reason, decidedBy: me, decidedAt: now, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This proposal was just answered.");
      await notifyClubs(db(), app.log, {
        actor: me,
        type: "community.club_rejected",
        title: `${institution.name} didn't approve ${found.name}`,
        body: reason ?? "Its representatives turned down your club proposal.",
        to: [{ userId: found.proposerId, link: { screen: "club_proposals", id: community._id.toHexString() } }],
      });
      return ok(request, (await proposalViews(db(), [after]))[0]!);
    },
  );

  app.put(
    "/communities/:id/heads",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(1, 10),
      schema: {
        tags: ["social"],
        summary: "Choose a club's heads, its admins. Its institution's verified representatives only, member or not.",
        description:
          "The people listed are its heads from now on, joining it if they hadn't; each must be the institution's linked student or " +
          "verified representative (VALIDATION_FAILED otherwise). Other admins become members, or leave if they no longer belong " +
          "to the institution. New heads are told. Heads run only their own club. NOT_FOUND for anything but a club.",
        params: CommunityParams,
        body: ClubHeadsBody,
        response: { 200: ClubHeadsResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const club = await liveCommunity(db(), idOf(request.params.id));
      if (kindOf(club) !== "club" || !club.institutionId) throw new AppError("NOT_FOUND", "Only a club has heads.");
      const institution = await institutionOf(db(), club.institutionId);
      await requireRep(db(), institution, me);
      const heads = request.body.userIds.map(idOf);
      const allowed = await Promise.all(heads.map((userId) => canJoinClub(db(), institution._id, userId)));
      const refused = allowed.indexOf(false);
      if (refused >= 0) {
        throw new AppError("VALIDATION_FAILED", "Each head must be one of the institution's linked students or verified representatives.", [
          { path: `body/userIds/${refused}`, message: "Not its student or representative" },
        ]);
      }
      const communityId = club._id;
      const before = await db().communityMembers.find({ communityId, role: "admin" }, { projection: { userId: 1 } }).toArray();
      const now = new Date();
      await db()
        .communityMembers.bulkWrite(
          heads.map((userId) => ({ updateOne: { filter: { communityId, userId }, update: { $set: { role: "admin" as const }, $setOnInsert: { joinedAt: now } }, upsert: true } })),
          { ordered: false },
        )
        .catch(ignoreDuplicate);
      for (const { userId } of before.filter((m) => !heads.some((h) => h.equals(m.userId)))) {
        if (await canJoinClub(db(), institution._id, userId)) await db().communityMembers.updateOne({ communityId, userId, role: "admin" }, { $set: { role: "member" } });
        else await db().communityMembers.deleteOne({ communityId, userId });
      }
      const memberCount = await db().communityMembers.countDocuments({ communityId });
      await db().communities.updateOne({ _id: communityId }, { $set: { memberCount, updatedAt: now } });

      const fresh = heads.filter((h) => !h.equals(me) && !before.some((m) => m.userId.equals(h)));
      await notifyClubs(db(), app.log, {
        actor: me,
        type: "community.club_head",
        title: `You run ${club.name}`,
        body: `${institution.name}'s representatives made you its head.`,
        to: fresh.map((userId) => ({ userId, link: { screen: "community", id: communityId.toHexString() } })),
      });

      return ok(request, await headsOf(db(), communityId));
    },
  );

  app.get(
    "/communities/:id/heads",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A club's heads, its admins, the one made head last first",
        description: "Anyone can read them, like the club. NOT_FOUND for anything but a club.",
        params: CommunityParams,
        response: { 200: ClubHeadsResult, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const club = await liveCommunity(db(), idOf(request.params.id));
      if (kindOf(club) !== "club") throw new AppError("NOT_FOUND", "Only a club has heads.");
      return ok(request, await headsOf(db(), club._id));
    },
  );
};

export default clubs;
