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
  type InstitutionRosterDoc,
  type InstitutionStudentDoc,
  type PassportConsentScope,
  type StudentDepartureKind,
  type StudentEndReason,
} from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { writeAudit } from "../../platform/audit.js";
import { notifyInstitution, save as saveNotification } from "../notifications/notify.js";
import { beforeCourseEnd, verifiedReps } from "./institution-access.js";

export const DEFAULT_CONSENT_SCOPE: readonly PassportConsentScope[] = ["profile", "academic_records"];

/** What the student agreed to share. Only links from before consent scopes have none and get the default; an empty list grants nothing. */
export function effectiveConsentScope(link: Pick<InstitutionStudentDoc, "consentScope">): PassportConsentScope[] {
  return [...(link.consentScope ?? DEFAULT_CONSENT_SCOPE)];
}

export function assertCalendarDate(value: string, field: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw new AppError("VALIDATION_FAILED", `${field} must be YYYY-MM-DD.`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new AppError("VALIDATION_FAILED", `${field} is not a real calendar date.`);
  }
  return value;
}

/** Converts a verified YYYY-MM-DD course end date to the end of that day in India Standard Time (+05:30). */
export function endOfIndiaDay(dateStr: string, field = "courseEndDate"): Date {
  assertCalendarDate(dateStr, field);
  return new Date(`${dateStr}T23:59:59.999+05:30`);
}

export const normalizeRosterKey = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

export const isCourseEnded = (link: Pick<InstitutionStudentDoc, "courseEndAt">, now = new Date()): boolean =>
  Boolean(link.courseEndAt && link.courseEndAt.getTime() <= now.getTime());

export const isLinkEffectivelyActive = (link: Pick<InstitutionStudentDoc, "status" | "courseEndAt">, now = new Date()): boolean =>
  link.status === "active" && !isCourseEnded(link, now);

/** Live general-access check: active, not past verified courseEndAt, consent not withdrawn, and consent not expired. */
export const hasGeneralAccess = (
  link: Pick<InstitutionStudentDoc, "status" | "courseEndAt" | "consentWithdrawnAt" | "consentExpiresAt">,
  now = new Date(),
): boolean => {
  if (!isLinkEffectivelyActive(link, now)) return false;
  if (link.consentWithdrawnAt) return false;
  if (link.consentExpiresAt && link.consentExpiresAt.getTime() <= now.getTime()) return false;
  return true;
};

/** Live revenue eligibility check: active link that has not ended or passed its verified courseEndAt. */
export const isRevenueEligibleNow = (link: Pick<InstitutionStudentDoc, "status" | "courseEndAt">, now = new Date()): boolean =>
  isLinkEffectivelyActive(link, now);

export interface RosterMatchSummary {
  status: "match" | "mismatch" | "ambiguous" | "no_roster";
  matchedEntryId: string | null;
  studentName: string | null;
  courseEndDate: string | null;
  mismatchedFields: string[];
  candidateCount: number;
  reason: string | null;
}

/**
 * Matches one or more student requests against an institution's private roster in a single batched pass.
 * - Institutions without a roster return `no_roster` (legacy flow stays unobstructed).
 * - Multiple matching rows or a roll number already held by another active student at this institution return `ambiguous`.
 * - Exact match on rollNo + course + batch returns `match`; partial/conflicting fields return `mismatch`.
 */
export async function matchRequestsAgainstRoster(
  db: Database,
  institutionId: ObjectId,
  links: Pick<InstitutionStudentDoc, "_id" | "userId" | "rollNo" | "course" | "batch">[],
  now = new Date(),
): Promise<Map<string, RosterMatchSummary>> {
  const results = new Map<string, RosterMatchSummary>();
  if (!links.length) return results;

  const hasRoster = Boolean(await db.institutionRoster.findOne({ institutionId }, { projection: { _id: 1 } }));
  if (!hasRoster) {
    for (const l of links) {
      results.set(l._id.toHexString(), {
        status: "no_roster",
        matchedEntryId: null,
        studentName: null,
        courseEndDate: null,
        mismatchedFields: [],
        candidateCount: 0,
        reason: null,
      });
    }
    return results;
  }

  const rollKeys = [...new Set(links.map((l) => (l.rollNo ? normalizeRosterKey(l.rollNo) : "")).filter(Boolean))];
  const [rosterRows, activePeers] = await Promise.all([
    rollKeys.length
      ? db.institutionRoster.find({ institutionId, rollNoKey: { $in: rollKeys }, status: { $ne: "inactive" } }).toArray()
      : Promise.resolve([] as InstitutionRosterDoc[]),
    rollKeys.length
      ? db.institutionStudents
          .find(
            {
              institutionId,
              status: "active",
              rollNo: { $ne: null },
              $or: [{ courseEndAt: null }, { courseEndAt: { $exists: false } }, { courseEndAt: { $gt: now } }],
            },
            { projection: { userId: 1, rollNo: 1, course: 1, batch: 1 } },
          )
          .toArray()
      : Promise.resolve([] as Pick<InstitutionStudentDoc, "userId" | "rollNo" | "course" | "batch">[]),
  ]);

  const byRoll = new Map<string, InstitutionRosterDoc[]>();
  for (const row of rosterRows) {
    const arr = byRoll.get(row.rollNoKey) ?? [];
    arr.push(row);
    byRoll.set(row.rollNoKey, arr);
  }

  for (const link of links) {
    const id = link._id.toHexString();
    if (!link.rollNo || !link.rollNo.trim()) {
      results.set(id, {
        status: "mismatch",
        matchedEntryId: null,
        studentName: null,
        courseEndDate: null,
        mismatchedFields: ["rollNo"],
        candidateCount: 0,
        reason: "Roll number is required to match the college roster.",
      });
      continue;
    }

    const rollKey = normalizeRosterKey(link.rollNo);
    const courseKey = link.course ? normalizeRosterKey(link.course) : "";
    const batchKey = link.batch ? normalizeRosterKey(link.batch) : "";
    const candidates = byRoll.get(rollKey) ?? [];

    if (candidates.length === 0) {
      results.set(id, {
        status: "mismatch",
        matchedEntryId: null,
        studentName: null,
        courseEndDate: null,
        mismatchedFields: ["rollNo"],
        candidateCount: 0,
        reason: "Roll number was not found on the college roster.",
      });
      continue;
    }

    // Filter down using any supplied course/batch.
    const exact = candidates.filter((row) => (!row.courseKey || row.courseKey === courseKey) && (!row.batchKey || row.batchKey === batchKey));
    if (exact.length > 1) {
      results.set(id, {
        status: "ambiguous",
        matchedEntryId: null,
        studentName: null,
        courseEndDate: null,
        mismatchedFields: [],
        candidateCount: exact.length,
        reason: "Multiple roster rows match this request. Deduplicate the roster before approving.",
      });
      continue;
    }

    if (exact.length === 1) {
      const row = exact[0]!;
      const conflictPeer = activePeers.find(
        (p) =>
          !p.userId.equals(link.userId) &&
          p.rollNo &&
          normalizeRosterKey(p.rollNo) === rollKey &&
          (!row.courseKey || (p.course && normalizeRosterKey(p.course) === row.courseKey)) &&
          (!row.batchKey || (p.batch && normalizeRosterKey(p.batch) === row.batchKey)),
      );
      if (conflictPeer) {
        results.set(id, {
          status: "ambiguous",
          matchedEntryId: row._id.toHexString(),
          studentName: row.studentName,
          courseEndDate: row.courseEndDate,
          mismatchedFields: [],
          candidateCount: 2,
          reason: "Another active student at this institution is already linked with this roll number.",
        });
        continue;
      }
      results.set(id, {
        status: "match",
        matchedEntryId: row._id.toHexString(),
        studentName: row.studentName,
        courseEndDate: row.courseEndDate,
        mismatchedFields: [],
        candidateCount: 1,
        reason: null,
      });
      continue;
    }

    // No exact match. If multiple candidates remain compatible with supplied fields, it's ambiguous.
    const compatible = candidates.filter(
      (row) => (!courseKey || row.courseKey === courseKey) && (!batchKey || row.batchKey === batchKey),
    );
    if (compatible.length > 1) {
      results.set(id, {
        status: "ambiguous",
        matchedEntryId: null,
        studentName: null,
        courseEndDate: null,
        mismatchedFields: [],
        candidateCount: compatible.length,
        reason: "Multiple roster rows share this roll number. Ask the student to confirm course and batch.",
      });
      continue;
    }

    // Single candidate (either unique rollNo or narrowed to 1) with mismatched/missing course or batch.
    const ref = compatible[0] ?? candidates[0]!;
    const mismatchedFields: string[] = [];
    if (ref.courseKey && courseKey !== ref.courseKey) mismatchedFields.push("course");
    if (ref.batchKey && batchKey !== ref.batchKey) mismatchedFields.push("batch");
    if (mismatchedFields.length === 0) mismatchedFields.push("course", "batch");
    results.set(id, {
      status: "mismatch",
      matchedEntryId: null,
      studentName: ref.studentName,
      courseEndDate: ref.courseEndDate,
      mismatchedFields,
      candidateCount: candidates.length,
      reason: `Does not match the college roster on: ${mismatchedFields.join(", ")}.`,
    });
  }

  return results;
}

export async function matchRequestAgainstRoster(
  db: Database,
  institutionId: ObjectId,
  link: Pick<InstitutionStudentDoc, "_id" | "userId" | "rollNo" | "course" | "batch">,
  now = new Date(),
): Promise<RosterMatchSummary> {
  const map = await matchRequestsAgainstRoster(db, institutionId, [link], now);
  return map.get(link._id.toHexString())!;
}

/**
 * Enforces verified `courseEndAt` automatically on live reads and sweeps: an active link past its course end date is
 * closed atomically as `course_ended` (`former`), its community/club membership synced, and the student notified.
 */
export async function ensureLinkFresh(
  db: Database,
  link: InstitutionStudentDoc,
  log: FastifyBaseLogger,
  now = new Date(),
): Promise<InstitutionStudentDoc> {
  if (link.status !== "active" || !link.courseEndAt || link.courseEndAt.getTime() > now.getTime()) return link;
  const endAt = link.courseEndAt;
  const consentWithdrawnAt = link.consentWithdrawnAt ?? endAt;
  const updated = await db.institutionStudents.findOneAndUpdate(
    { _id: link._id, status: "active", courseEndAt: { $lte: now } },
    {
      $set: {
        status: "ended",
        endAt,
        endReason: "course_ended",
        departureKind: "former",
        consentWithdrawnAt,
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) {
    return (await db.institutionStudents.findOne({ _id: link._id })) ?? link;
  }
  await syncPerson(db, link.institutionId, link.userId).catch((err: unknown) =>
    log.warn({ err: (err as Error).message }, "College community not left after course end"),
  );
  const inst = await db.institutions.findOne({ _id: link.institutionId }, { projection: { name: 1 } });
  await writeAudit(db, {
    actor: { id: null, kind: "system" },
    scope: { module: "institutions" },
    action: "institution.student.auto_ended",
    target: { type: "institution_student", id: link._id },
    diff: {
      status: { from: "active", to: "ended" },
      endReason: { from: link.endReason, to: "course_ended" },
      courseEndAt: { from: null, to: endAt.toISOString() },
    },
  }).catch((err: unknown) => log.warn({ err: (err as Error).message }, "Audit failed for course-end expiry"));
  await saveNotification(db, {
    _id: new ObjectId(),
    userId: link.userId,
    type: "institution.link_expired",
    title: `${inst?.name ?? "Your college"} link ended`,
    body: "Your verified course end date passed, so college access and revenue sharing have stopped.",
    link: { screen: "institution", id: link.institutionId.toHexString() },
    actorId: link.decidedBy ?? link.institutionId,
    readAt: null,
    createdAt: now,
  }).catch((err: unknown) => log.warn({ err: (err as Error).message }, "Notification failed for course-end expiry"));
  return updated;
}

/** Background/periodic sweep to close active student links whose verified courseEndAt has passed. */
export async function sweepExpiredInstitutionLinks(db: Database, log: FastifyBaseLogger, now = new Date()): Promise<number> {
  const expired = await db.institutionStudents
    .find({ status: "active", courseEndAt: { $lte: now } })
    .limit(200)
    .toArray();
  let closed = 0;
  for (const link of expired) {
    const after = await ensureLinkFresh(db, link, log, now);
    if (after.status === "ended") closed++;
  }
  return closed;
}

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
  const now = new Date();
  const [rep, student, college] = await Promise.all([
    db.institutionReps.findOne({ institutionId, userId, status: "verified" }, { projection: { _id: 1 } }),
    db.institutionStudents.findOne(
      {
        institutionId,
        userId,
        status: "active",
        $or: [{ courseEndAt: null }, { courseEndAt: { $exists: false } }, { courseEndAt: { $gt: now } }],
      },
      { projection: { startAt: 1 } },
    ),
    collegeOf(db, institutionId),
  ]);
  if (!student) {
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
    db.institutionStudents.find({ institutionId, status: "active", ...beforeCourseEnd() }, { projection: { userId: 1, startAt: 1 } }).toArray(),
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
 * Ends a student's link: they left, graduated, were removed, reached verified course end, or switched institutions.
 * They leave its college community and clubs too, unless they represent it.
 */
export async function endLink(
  db: Database,
  link: InstitutionStudentDoc,
  reason: StudentEndReason,
  log: FastifyBaseLogger,
  options: { departureKind?: StudentDepartureKind; now?: Date } = {},
): Promise<InstitutionStudentDoc> {
  const now = options.now ?? new Date();
  const departureKind: StudentDepartureKind = options.departureKind ?? (reason === "graduated" ? "alumni" : "former");
  const consentWithdrawnAt = link.consentWithdrawnAt ?? now;
  const updated = await db.institutionStudents.findOneAndUpdate(
    { _id: link._id, status: "active" },
    {
      $set: {
        status: "ended",
        endAt: now,
        endReason: reason,
        departureKind,
        consentWithdrawnAt,
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw new AppError("CONFLICT", "This link just changed. Refresh and try again.");
  await syncPerson(db, link.institutionId, link.userId).catch((err: unknown) => log.warn({ err: (err as Error).message }, "College community not left"));
  return updated;
}

const orNull = (text: string | undefined | null) => (text ?? "").trim() || null;

export interface AskToJoinInput {
  rollNo?: string | undefined;
  course?: string | undefined;
  batch?: string | undefined;
  year?: number | undefined;
  enrollmentStart?: string | undefined;
  enrollmentEnd?: string | undefined;
  consentScope?: PassportConsentScope[] | undefined;
  consentExpiresAt?: string | null | undefined;
}

export function parseConsentAndEnrollment(
  body: Pick<AskToJoinInput, "enrollmentStart" | "enrollmentEnd" | "consentScope" | "consentExpiresAt">,
  now = new Date(),
) {
  const enrollmentStart = body.enrollmentStart ? assertCalendarDate(body.enrollmentStart, "enrollmentStart") : null;
  const enrollmentEnd = body.enrollmentEnd ? assertCalendarDate(body.enrollmentEnd, "enrollmentEnd") : null;
  if (enrollmentStart && enrollmentEnd && enrollmentEnd < enrollmentStart) {
    throw new AppError("VALIDATION_FAILED", "enrollmentEnd cannot be earlier than enrollmentStart.");
  }
  let consentExpiresAt: Date | null = null;
  if (body.consentExpiresAt) {
    const parsed = new Date(body.consentExpiresAt);
    if (Number.isNaN(parsed.getTime())) throw new AppError("VALIDATION_FAILED", "consentExpiresAt must be a valid ISO timestamp.");
    if (parsed.getTime() <= now.getTime()) throw new AppError("VALIDATION_FAILED", "consentExpiresAt must be in the future.");
    consentExpiresAt = parsed;
  }
  if (body.consentScope?.length === 0) throw new AppError("VALIDATION_FAILED", "Choose at least one thing to share.");
  const consentScope: PassportConsentScope[] = [...(body.consentScope ?? DEFAULT_CONSENT_SCOPE)];
  return { enrollmentStart, enrollmentEnd, consentScope, consentExpiresAt };
}

/** Asks the institution's verified representatives to link `me` as its student, and tells them. */
export async function askToJoin(
  db: Database,
  log: FastifyBaseLogger,
  institution: InstitutionDoc,
  me: ObjectId,
  body: AskToJoinInput,
): Promise<InstitutionStudentDoc> {
  const now = new Date();
  const existingActive = await db.institutionStudents.findOne({ institutionId: institution._id, userId: me, status: "active" });
  if (existingActive) {
    const fresh = await ensureLinkFresh(db, existingActive, log, now);
    if (fresh.status === "active") throw new AppError("CONFLICT", "You are already its linked student.");
  }
  const openCorrection = await db.institutionStudents.findOne(
    { institutionId: institution._id, userId: me, status: "correction_requested" },
    { projection: { _id: 1 } },
  );
  if (openCorrection) {
    throw new AppError("CONFLICT", "Your request needs a correction. Update and resubmit it instead of creating a new one.");
  }
  const { enrollmentStart, enrollmentEnd, consentScope, consentExpiresAt } = parseConsentAndEnrollment(body, now);
  const doc: InstitutionStudentDoc = {
    _id: new ObjectId(),
    institutionId: institution._id,
    userId: me,
    rollNo: orNull(body.rollNo),
    course: orNull(body.course),
    batch: orNull(body.batch),
    year: body.year ?? null,
    enrollmentStart,
    enrollmentEnd,
    status: "requested",
    requestedAt: now,
    decidedBy: null,
    decidedAt: null,
    reason: null,
    correctionFields: null,
    startAt: null,
    endAt: null,
    endReason: null,
    departureKind: null,
    consentScope,
    consentGrantedAt: now,
    consentExpiresAt,
    consentWithdrawnAt: null,
    courseEndAt: null,
    courseEndHistory: [],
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
