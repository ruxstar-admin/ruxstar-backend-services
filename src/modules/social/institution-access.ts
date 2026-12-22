import { ObjectId } from "mongodb";
import type { Database, InstitutionDoc, PostPhoto } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";

/** The institution, or NOT_FOUND. */
export async function institutionOf(db: Database, id: ObjectId): Promise<InstitutionDoc> {
  const found = await db.institutions.findOne({ _id: id });
  if (!found) throw new AppError("NOT_FOUND", "That institution isn't here.");
  return found;
}

export const repOf = (db: Database, institutionId: ObjectId, userId: ObjectId) => db.institutionReps.findOne({ institutionId, userId });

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
 * `owner` so they are kept.
 */
export async function claimPhotos(db: Database, userId: ObjectId, ids: string[], owner: ObjectId, path: string): Promise<PostPhoto[]> {
  if (!ids.length) return [];
  const wanted = ids.map((id) => new ObjectId(id));
  const claimed = await db.postMedia.updateMany({ _id: { $in: wanted }, userId, postId: null }, { $set: { postId: owner } });
  if (claimed.modifiedCount !== wanted.length) {
    await db.postMedia.updateMany({ _id: { $in: wanted }, postId: owner }, { $set: { postId: null } });
    throw new AppError("VALIDATION_FAILED", "Some photos are no longer available. Add them again.", [{ path, message: "Unknown or used photo" }]);
  }
  const found = await db.postMedia.find({ _id: { $in: wanted } }).toArray();
  return wanted.map((id) => {
    const { key, url, width, height, smaller } = found.find((m) => m._id.equals(id))!;
    return { key, url, width, height, ...(smaller ? { smaller } : {}) };
  });
}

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
