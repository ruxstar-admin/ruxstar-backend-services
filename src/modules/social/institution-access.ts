import { ObjectId } from "mongodb";
import type { Database, InstitutionDoc, InstitutionStudentDoc, PostPhoto } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";

/** The institution, or NOT_FOUND. */
export async function institutionOf(db: Database, id: ObjectId): Promise<InstitutionDoc> {
  const found = await db.institutions.findOne({ _id: id });
  if (!found) throw new AppError("NOT_FOUND", "That institution isn't here.");
  return found;
}

export const repOf = (db: Database, institutionId: ObjectId, userId: ObjectId) => db.institutionReps.findOne({ institutionId, userId });

/** Verified representatives, who hear about join requests, holds and payouts. */
export const verifiedReps = (db: Database, institutionId: ObjectId) =>
  db.institutionReps.find({ institutionId, status: "verified" }, { projection: { userId: 1 } }).toArray();

/** One person's links to one institution, newest request first. */
export const linksOf = (db: Database, institutionId: ObjectId, userId: ObjectId) =>
  db.institutionStudents.find({ institutionId, userId }, { sort: { requestedAt: -1 }, projection: { status: 1, reason: 1, decidedAt: 1, updatedAt: 1, requestedAt: 1 } }).toArray();

/**
 * Where someone stands as a student, from their links to the institution newest first: linked or asking, and their latest
 * request turned down while they are neither.
 */
export function studentPlace(links: Pick<InstitutionStudentDoc, "status" | "reason" | "decidedAt" | "updatedAt">[]) {
  const student = links.find((l) => l.status === "requested" || l.status === "active");
  const latest = links[0];
  const rejected = !student && latest?.status === "rejected" ? latest : null;
  return {
    student: (student?.status as "requested" | "active" | undefined) ?? null,
    studentRejection: rejected ? { reason: rejected.reason, at: (rejected.decidedAt ?? rejected.updatedAt).toISOString() } : null,
  };
}

/** Only verified representatives of a verified institution manage its page, clubs and students. */
export async function requireRep(db: Database, institution: InstitutionDoc, userId: ObjectId, { verifiedOnly = true } = {}) {
  const rep = await repOf(db, institution._id, userId);
  if (rep?.status !== "verified") throw new AppError("FORBIDDEN", "Only the institution's verified representatives can do that.");
  if (verifiedOnly && institution.status !== "verified") throw new AppError("CONFLICT", "The institution has to be verified by Ruxstar first.");
  return rep;
}

/** Its linked students and verified representatives, while it is verified, can join its clubs. */
export async function canJoinClub(db: Database, institutionId: ObjectId, userId: ObjectId): Promise<boolean> {
  const [institution, rep, student] = await Promise.all([
    db.institutions.findOne({ _id: institutionId }, { projection: { status: 1 } }),
    db.institutionReps.findOne({ institutionId, userId, status: "verified" }, { projection: { _id: 1 } }),
    db.institutionStudents.findOne({ institutionId, userId, status: "active" }, { projection: { _id: 1 } }),
  ]);
  return institution?.status === "verified" && Boolean(rep || student);
}

/**
 * Takes photos the person uploaded with POST /social/media and not used yet, in the order given, and marks them used by
 * `owner` so they are kept. Photos `owner` already uses can be sent again; a failed claim lets go of only the new ones.
 */
export async function claimPhotos(db: Database, userId: ObjectId, ids: string[], owner: ObjectId, path: string): Promise<PostPhoto[]> {
  if (!ids.length) return [];
  const wanted = ids.map((id) => new ObjectId(id));
  const held = await db.postMedia.find({ _id: { $in: wanted }, postId: owner }, { projection: { _id: 1 } }).toArray();
  const fresh = wanted.filter((id) => !held.some((h) => h._id.equals(id)));
  const claimed = fresh.length ? (await db.postMedia.updateMany({ _id: { $in: fresh }, userId, postId: null }, { $set: { postId: owner } })).modifiedCount : 0;
  if (claimed !== fresh.length) {
    await db.postMedia.updateMany({ _id: { $in: fresh }, postId: owner }, { $set: { postId: null } });
    throw new AppError("VALIDATION_FAILED", "Some photos are no longer available. Add them again.", [{ path, message: "Unknown or used photo" }]);
  }
  const found = await db.postMedia.find({ _id: { $in: wanted } }).toArray();
  return wanted.map((id) => {
    const { key, url, width, height, smaller } = found.find((m) => m._id.equals(id))!;
    return { key, url, width, height, ...(smaller ? { smaller } : {}) };
  });
}

/**
 * Lets go of the photos `owners` use, or only those of `photos`, so they can be claimed again; unused ones are swept like
 * any upload.
 */
export async function releasePhotos(db: Database, owners: ObjectId[], photos?: PostPhoto[]): Promise<void> {
  if (!owners.length || photos?.length === 0) return;
  await db.postMedia.updateMany({ postId: { $in: owners }, ...(photos ? { key: { $in: photos.map((p) => p.key) } } : {}) }, { $set: { postId: null } });
}

/** The photos of `photos` that aren't among `kept`. */
export const photosNotIn = (photos: PostPhoto[], kept: (PostPhoto | null)[]) => photos.filter((p) => !kept.some((k) => k?.key === p.key));

export const photoView = (p: PostPhoto | null) =>
  p ? { url: p.url, width: p.width, height: p.height, smaller: (p.smaller ?? []).map((s) => ({ url: s.url, width: s.width, height: s.height })) } : null;

/** Name, username and photo of each person, by id. */
export async function peopleOf(db: Database, ids: ObjectId[]) {
  const users = await db.users.find({ _id: { $in: ids } }, { projection: { name: 1, username: 1, avatar: 1 } }).toArray();
  const byId = new Map(users.map((u) => [u._id.toHexString(), u]));
  return (id: ObjectId) => {
    const u = byId.get(id.toHexString());
    return { id: id.toHexString(), name: u?.name || "Deleted account", username: u?.username ?? null, avatarUrl: u?.avatar ?? null };
  };
}
