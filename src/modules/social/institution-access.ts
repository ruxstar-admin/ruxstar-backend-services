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

const FILLER = new Set(["the", "of", "and"]);
const wordsOf = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** "The Sri Chaitanya Jr. College", Hyderabad reads the same as "sri chaitanya jr college", HYDERABAD. Null when the name is only filler. */
export function matchKeyOf(name: string, city: string): string | null {
  const words = wordsOf(name).filter((w) => !FILLER.has(w));
  return words.length ? `${words.join("")}|${wordsOf(city).join("")}` : null;
}

/** "TSBIE-1234" reads the same as "tsbie 1234". */
export const registrationKeyOf = (registrationNo: string | null) => (registrationNo ? wordsOf(registrationNo).join("") || null : null);

export const keysOf = (i: Pick<InstitutionDoc, "name" | "cityName" | "registrationNo">) => ({
  matchKey: matchKeyOf(i.name, i.cityName),
  registrationKey: registrationKeyOf(i.registrationNo),
});

/**
 * Refuses a second page for an institution already on Ruxstar, waiting, verified or on hold: the same name in the same city,
 * or the same registration number. One Ruxstar turned down doesn't count. The CONFLICT's detail names the one found.
 */
export async function assertNotOnRuxstar(db: Database, keys: Pick<InstitutionDoc, "matchKey" | "registrationKey">, self: ObjectId | null = null): Promise<void> {
  const same = [...(keys.matchKey ? [{ matchKey: keys.matchKey }] : []), ...(keys.registrationKey ? [{ registrationKey: keys.registrationKey }] : [])];
  if (!same.length) return;
  const found = await db.institutions.findOne(
    { status: { $in: ["pending", "verified", "suspended"] }, $or: same, ...(self ? { _id: { $ne: self } } : {}) },
    { projection: { name: 1, status: 1, communityId: 1, matchKey: 1 } },
  );
  if (!found) return;
  const byName = !!keys.matchKey && found.matchKey === keys.matchKey;
  throw new AppError("CONFLICT", "This institution is already on Ruxstar, or waiting for Ruxstar to check it. Ask its representatives to add you.", [
    {
      path: byName ? "body/name" : "body/registrationNo",
      message: byName ? "Same name and city as an institution on Ruxstar" : "Same registration number as an institution on Ruxstar",
      existing: { id: found._id.toHexString(), name: found.name, status: found.status, communityId: found.communityId?.toHexString() ?? null },
    },
  ]);
}

/** Verified representatives, who hear about join requests, holds and payouts. */
export const verifiedReps = (db: Database, institutionId: ObjectId) =>
  db.institutionReps.find({ institutionId, status: "verified" }, { projection: { userId: 1 } }).toArray();

/** An active link counts only until its verified course end, even before the daily job closes it. */
export const beforeCourseEnd = (now = new Date()) => ({ $or: [{ courseEndAt: null }, { courseEndAt: { $gt: now } }] });

/** One person's links to one institution, newest request first. */
export const linksOf = (db: Database, institutionId: ObjectId, userId: ObjectId) =>
  db.institutionStudents
    .find(
      { institutionId, userId },
      { sort: { requestedAt: -1 }, projection: { status: 1, reason: 1, decidedAt: 1, updatedAt: 1, requestedAt: 1, courseEndAt: 1 } },
    )
    .toArray();

/**
 * Where someone stands as a student, from their links to the institution newest first: linked or asking, and their latest
 * request turned down while they are neither.
 */
export function studentPlace(links: Pick<InstitutionStudentDoc, "status" | "reason" | "decidedAt" | "updatedAt" | "courseEndAt">[], now = new Date()) {
  const active = links.find((l) => l.status === "active" && (!l.courseEndAt || l.courseEndAt.getTime() > now.getTime()));
  const asking = !active ? links.find((l) => l.status === "requested" || l.status === "correction_requested") : null;
  const student: "requested" | "active" | null = active ? "active" : asking ? "requested" : null;
  const latest = links[0];
  const rejected = !student && latest?.status === "rejected" ? latest : null;
  return {
    student,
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

/** Its linked students (with an active, non-expired link) and verified representatives, while it is verified, can join its clubs. */
export async function canJoinClub(db: Database, institutionId: ObjectId, userId: ObjectId, now = new Date()): Promise<boolean> {
  const [institution, rep, student] = await Promise.all([
    db.institutions.findOne({ _id: institutionId }, { projection: { status: 1 } }),
    db.institutionReps.findOne({ institutionId, userId, status: "verified" }, { projection: { _id: 1 } }),
    db.institutionStudents.findOne(
      {
        institutionId,
        userId,
        status: "active",
        $or: [{ courseEndAt: null }, { courseEndAt: { $exists: false } }, { courseEndAt: { $gt: now } }],
      },
      { projection: { _id: 1 } },
    ),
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
