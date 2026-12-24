import type { FastifyBaseLogger } from "fastify";
import { MongoBulkWriteError, MongoServerError, ObjectId, type AnyBulkWriteOperation, type Filter, type WithId } from "mongodb";
import {
  stamp,
  type AmbassadorPosition,
  type CommunityDoc,
  type CommunityKind,
  type CommunityMemberDoc,
  type Database,
  type InstitutionDoc,
  type InstitutionStudentDoc,
} from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { notifyInstitution } from "../notifications/notify.js";
import { verifiedReps } from "./institution-access.js";

/** Communities made before kinds have none: one with an institution was its club, any other a general one. */
export const kindOf = (c: Pick<CommunityDoc, "kind" | "institutionId">): CommunityKind => c.kind ?? (c.institutionId ? "club" : "general");

/** Communities of one kind, counting those made before kinds. */
export const kindFilter = (kind: CommunityKind): Filter<CommunityDoc> =>
  kind === "college" ? { kind } : { $or: [{ kind }, { kind: { $exists: false }, institutionId: kind === "club" ? { $type: "objectId" } : null }] };

/** The institution's live clubs: its communities other than its college community. */
export const clubFilter = (institutionId: ObjectId): Filter<CommunityDoc> => ({ institutionId, status: "live", kind: { $ne: "college" } });

/** The institution's college community, if Ruxstar has verified it. */
export const collegeOf = (db: Database, institutionId: ObjectId) => db.communities.findOne({ kind: "college", institutionId });

/** Admins of a college community come from the institution's representatives, never from its member and role actions. */
export const REPS_ONLY = "A college community's admins are its verified representatives. Add or remove them as the institution's representatives.";

const isDuplicate = (err: unknown) =>
  (err instanceof MongoServerError && err.code === 11000) ||
  (err instanceof MongoBulkWriteError && [err.writeErrors].flat().every((e) => e.code === 11000));

/** Two syncs at once can both insert the same member; the unique row keeps one. */
export const ignoreDuplicate = (err: unknown) => {
  if (!isDuplicate(err)) throw err;
};

const recount = async (db: Database, communityId: ObjectId) => {
  const memberCount = await db.communityMembers.countDocuments({ communityId });
  await db.communities.updateOne({ _id: communityId }, { $set: { memberCount } });
};

/** Ambassadors in these positions post in the college community and run its events. */
export const POSTER_POSITIONS: AmbassadorPosition[] = ["event_lead", "content_creator"];

/**
 * Brings one person's place in the institution's college community and clubs in line with their links to it: a verified
 * representative is an admin, a linked student a member (a poster stays one, and an event lead or content creator
 * ambassador is one), anyone else is out. Someone no longer a linked student stops being its ambassador. Someone who is
 * neither leaves its clubs too, except clubs they run: a club keeps at least one admin.
 */
export async function syncPerson(db: Database, institutionId: ObjectId, userId: ObjectId): Promise<void> {
  const [rep, student, college] = await Promise.all([
    db.institutionReps.findOne({ institutionId, userId, status: "verified" }, { projection: { _id: 1 } }),
    db.institutionStudents.findOne({ institutionId, userId, status: "active" }, { projection: { startAt: 1 } }),
    collegeOf(db, institutionId),
  ]);
  if (!student) {
    const now = new Date();
    await db.ambassadors.updateMany({ institutionId, userId, status: { $in: ["applied", "approved"] } }, { $set: { status: "ended", endedAt: now, updatedAt: now } });
  }
  if (college) {
    const row = { communityId: college._id, userId };
    if (rep) {
      await db.communityMembers
        .updateOne(row, { $set: { role: "admin" }, $unset: { ambassador: "" }, $setOnInsert: { joinedAt: new Date() } }, { upsert: true })
        .catch(ignoreDuplicate);
    } else if (student) {
      await db.communityMembers.updateOne({ ...row, role: "admin" }, { $set: { role: "member" } });
      await db.communityMembers.updateOne(row, { $setOnInsert: { role: "member", joinedAt: student.startAt ?? new Date() } }, { upsert: true }).catch(ignoreDuplicate);
      const posts = await db.ambassadors.findOne({ institutionId, userId, status: "approved", position: { $in: POSTER_POSITIONS } }, { projection: { _id: 1 } });
      if (posts) await db.communityMembers.updateOne({ ...row, role: "member" }, { $set: { role: "poster", ambassador: true } });
      else await db.communityMembers.updateOne({ ...row, ambassador: true }, { $set: { role: "member" }, $unset: { ambassador: "" } });
    } else {
      await db.communityMembers.deleteOne(row);
    }
    await recount(db, college._id);
  }
  if (rep || student) return;
  const clubs = await db.communities.find(clubFilter(institutionId), { projection: { _id: 1 } }).toArray();
  for (const club of clubs) {
    const removed = await db.communityMembers.deleteOne({ communityId: club._id, userId, role: { $ne: "admin" } });
    if (removed.deletedCount) await db.communities.updateOne({ _id: club._id }, { $inc: { memberCount: -1 } });
  }
}

/** Makes a college community's admins the institution's verified representatives and its members its linked students, and no one else. */
export async function syncCollege(db: Database, college: WithId<CommunityDoc>, institutionId: ObjectId): Promise<void> {
  const [reps, students] = await Promise.all([
    db.institutionReps.find({ institutionId, status: "verified" }, { projection: { userId: 1, decidedAt: 1 } }).toArray(),
    db.institutionStudents.find({ institutionId, status: "active" }, { projection: { userId: 1, startAt: 1 } }).toArray(),
  ]);
  const communityId = college._id;
  const admins = reps.map((r) => r.userId);
  const now = new Date();
  await db.communityMembers.deleteMany({ communityId, userId: { $nin: [...admins, ...students.map((s) => s.userId)] } });
  await db.communityMembers.updateMany({ communityId, role: "admin", userId: { $nin: admins } }, { $set: { role: "member" } });
  const writes: AnyBulkWriteOperation<CommunityMemberDoc>[] = [
    ...reps.map((r) => ({
      updateOne: { filter: { communityId, userId: r.userId }, update: { $set: { role: "admin" as const }, $setOnInsert: { joinedAt: r.decidedAt ?? now } }, upsert: true },
    })),
    ...students
      .filter((s) => !admins.some((a) => a.equals(s.userId)))
      .map((s) => ({
        updateOne: { filter: { communityId, userId: s.userId }, update: { $setOnInsert: { role: "member" as const, joinedAt: s.startAt ?? now } }, upsert: true },
      })),
  ];
  if (writes.length) await db.communityMembers.bulkWrite(writes, { ordered: false }).catch(ignoreDuplicate);
  const posters = await db.ambassadors.find({ institutionId, status: "approved", position: { $in: POSTER_POSITIONS } }, { projection: { userId: 1 } }).toArray();
  const ids = posters.map((a) => a.userId);
  await db.communityMembers.updateMany({ communityId, ambassador: true, userId: { $nin: ids } }, { $set: { role: "member" }, $unset: { ambassador: "" } });
  await db.communityMembers.updateMany({ communityId, role: "member", userId: { $in: ids } }, { $set: { role: "poster", ambassador: true } });
  await recount(db, communityId);
}

/**
 * Ends a student's link: they left, a representative removed them, or they joined another institution. They leave its
 * college community and clubs too, unless they represent it.
 */
export async function endLink(db: Database, link: InstitutionStudentDoc, reason: "left" | "removed", log: FastifyBaseLogger) {
  const now = new Date();
  const ended = await db.institutionStudents.updateOne({ _id: link._id, status: "active" }, { $set: { status: "ended", endAt: now, endReason: reason, updatedAt: now } });
  if (!ended.modifiedCount) throw new AppError("CONFLICT", "This link just changed. Refresh and try again.");
  await syncPerson(db, link.institutionId, link.userId).catch((err: unknown) => log.warn({ err: (err as Error).message }, "College community not left"));
}

const orNull = (text: string | undefined | null) => (text ?? "").trim() || null;

/** Asks the institution's verified representatives to link `me` as its student, and tells them. */
export async function askToJoin(
  db: Database,
  log: FastifyBaseLogger,
  institution: InstitutionDoc,
  me: ObjectId,
  body: { rollNo?: string | undefined; course?: string | undefined; year?: number | undefined },
): Promise<InstitutionStudentDoc> {
  if (await db.institutionStudents.findOne({ institutionId: institution._id, userId: me, status: "active" }, { projection: { _id: 1 } })) {
    throw new AppError("CONFLICT", "You are already its linked student.");
  }
  const now = new Date();
  const doc: InstitutionStudentDoc = {
    _id: new ObjectId(),
    institutionId: institution._id,
    userId: me,
    rollNo: orNull(body.rollNo),
    course: orNull(body.course),
    year: body.year ?? null,
    status: "requested",
    requestedAt: now,
    decidedBy: null,
    decidedAt: null,
    reason: null,
    startAt: null,
    endAt: null,
    endReason: null,
    ...stamp(now),
  };
  try {
    await db.institutionStudents.insertOne(doc);
  } catch (err) {
    if (isDuplicate(err)) throw new AppError("CONFLICT", "You already asked. Its representatives will answer.");
    throw err;
  }
  const user = await db.users.findOne({ _id: me }, { projection: { name: 1 } });
  await notifyInstitution(db, log, {
    actor: me,
    type: "institution.student_request",
    title: `${institution.name}: a student wants to join`,
    body: `${user?.name || "Someone"} asked to be linked as a student.`,
    to: (await verifiedReps(db, institution._id)).map((r) => ({ userId: r.userId, link: { screen: "institution_requests", id: institution._id.toHexString() } })),
  });
  return doc;
}
