import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { MongoServerError, ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type Database, type InstitutionDoc, type InstitutionRepDoc, type InstitutionRosterDoc, type InstitutionStudentDoc, type PostPhoto } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { seal } from "../../platform/sealed.js";
import { notifyInstitution } from "../notifications/notify.js";
import {
  assertCalendarDate,
  askToJoin,
  clubFilter,
  effectiveConsentScope,
  endLink,
  endOfIndiaDay,
  ensureLinkFresh,
  hasGeneralAccess,
  isRevenueEligibleNow,
  matchRequestAgainstRoster,
  matchRequestsAgainstRoster,
  normalizeRosterKey,
  syncPerson,
  type RosterMatchSummary,
} from "./college-sync.js";
import { startClub, viewsOf } from "./communities.js";
import { CommunityCreate, CommunityList, CommunityResult } from "./community-contracts.js";
import { Done, Page } from "./contracts.js";
import {
  assertNotOnRuxstar,
  claimPhotos,
  institutionOf,
  keysOf,
  linksOf,
  matchKeyOf,
  peopleOf,
  photosNotIn,
  photoView,
  registrationKeyOf,
  releasePhotos,
  repOf,
  requireRep,
  studentPlace,
} from "./institution-access.js";
import {
  ApproveRequestBody,
  BankBody,
  CourseEndPatch,
  DEFAULT_SHARE_PERCENT,
  DEFAULT_WINDOW_DAYS,
  EarningsResult,
  InstitutionCreate,
  InstitutionList,
  InstitutionListQuery,
  InstitutionMonthParams,
  InstitutionParams,
  InstitutionPatch,
  InstitutionRequestParams,
  InstitutionResult,
  InstitutionStudentParams,
  JoinBody,
  ManageInstitutionLink,
  ManageInstitutionsResult,
  MyInstitutions,
  MyRepResult,
  PaidOutList,
  RejectBody,
  RepAdd,
  RepList,
  RepProof,
  RepResult,
  RequestCorrectionBody,
  RequestListQuery,
  RosterEntryList,
  RosterEntryParams,
  RosterEntryPatch,
  RosterEntryResult,
  RosterListQuery,
  RosterUploadBody,
  RosterUploadResult,
  Statement,
  StatementMonthList,
  StudentAccessDetail,
  StudentExitBody,
  StudentExitResult,
  StudentLinkList,
  StudentLinkResult,
  StudentListQuery,
  StudentRequestPatch,
  ConsentBody,
  WithdrawConsentBody,
  type Institution,
  type InstitutionCard,
  type Rep,
  type StudentLink,
} from "./institution-contracts.js";
import { Envelope } from "../../contracts/common.js";
import { balancesOf, statementMonths, statementOf } from "./institution-shares.js";
import { signedInIfPossible } from "./shared.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
const idOf = (hex: string) => new ObjectId(hex);
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tidy = (text: string | undefined | null) => (text ?? "").trim();
const orNull = (text: string | undefined | null) => tidy(text) || null;
/** Institutions one person can have waiting for Ruxstar at once. */
const MAX_PENDING = 3;
const DUPLICATE =
  "An institution already on Ruxstar (waiting, verified or on hold, not turned down) with the same name in the same city, ignoring case, " +
  "spaces, punctuation and the words the, of and and, or with the same registration number, is a CONFLICT: its one detail has `path` " +
  "body/name or body/registrationNo and `existing: { id, name, status, communityId }`, the institution found.";

export const cardView = (i: InstitutionDoc): InstitutionCard => ({
  id: i._id.toHexString(),
  name: i.name,
  type: i.type,
  city: i.cityName,
  logo: photoView(i.logo),
  status: i.status,
  communityId: i.communityId?.toHexString() ?? null,
});

export async function institutionView(db: Database, i: InstitutionDoc, me: ObjectId | null): Promise<Institution> {
  const now = new Date();
  const [studentCount, clubCount, rep, links] = await Promise.all([
    db.institutionStudents.countDocuments({
      institutionId: i._id,
      status: "active",
      $or: [{ courseEndAt: null }, { courseEndAt: { $exists: false } }, { courseEndAt: { $gt: now } }],
    }),
    db.communities.countDocuments(clubFilter(i._id)),
    me ? repOf(db, i._id, me) : null,
    me ? linksOf(db, i._id, me) : [],
  ]);
  return {
    ...cardView(i),
    address: i.address,
    about: i.about,
    website: i.website,
    registrationNo: i.registrationNo,
    cover: photoView(i.cover),
    reason: i.reason,
    studentCount,
    clubCount,
    me: { representative: rep?.status ?? null, ...studentPlace(links, now) },
    createdAt: i.createdAt.toISOString(),
  };
}

export async function repViews(db: Database, reps: InstitutionRepDoc[]): Promise<Rep[]> {
  const person = await peopleOf(db, reps.map((r) => r.userId));
  return reps.map((r) => ({
    id: r._id.toHexString(),
    user: person(r.userId),
    designation: r.designation,
    officialEmail: r.officialEmail,
    status: r.status,
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
  }));
}

async function linkViews(
  db: Database,
  links: InstitutionStudentDoc[],
  options: { includeRosterMatch?: boolean; institutionId?: ObjectId; now?: Date } = {},
): Promise<StudentLink[]> {
  const now = options.now ?? new Date();
  const [person, rosterMatches] = await Promise.all([
    peopleOf(db, links.map((l) => l.userId)),
    options.includeRosterMatch && options.institutionId
      ? matchRequestsAgainstRoster(db, options.institutionId, links, now)
      : Promise.resolve(new Map<string, RosterMatchSummary>()),
  ]);
  // A linked student's details need live consent to their profile. Requests are shown in full: they are what is being checked.
  const details = (l: InstitutionStudentDoc) =>
    l.status !== "active" || (hasGeneralAccess(l, now) && effectiveConsentScope(l).includes("profile"))
      ? {
          rollNo: l.rollNo,
          course: l.course,
          batch: l.batch ?? null,
          year: l.year,
          enrollmentStart: l.enrollmentStart ?? null,
          enrollmentEnd: l.enrollmentEnd ?? null,
        }
      : { rollNo: null, course: null, batch: null, year: null, enrollmentStart: null, enrollmentEnd: null };
  return links.map((l) => ({
    id: l._id.toHexString(),
    user: person(l.userId),
    ...details(l),
    status: l.status,
    requestedAt: l.requestedAt.toISOString(),
    startAt: l.startAt?.toISOString() ?? null,
    endAt: l.endAt?.toISOString() ?? null,
    endReason: l.endReason,
    departureKind: l.departureKind ?? null,
    reason: l.reason,
    correctionFields: l.correctionFields ?? [],
    consentScope: effectiveConsentScope(l),
    consentGrantedAt: (l.consentGrantedAt ?? l.requestedAt).toISOString(),
    consentExpiresAt: l.consentExpiresAt?.toISOString() ?? null,
    consentWithdrawnAt: l.consentWithdrawnAt?.toISOString() ?? null,
    courseEndAt: l.courseEndAt?.toISOString() ?? null,
    accessActive: hasGeneralAccess(l, now),
    revenueEligible: isRevenueEligibleNow(l, now),
    rosterMatch: rosterMatches.get(l._id.toHexString()) ?? null,
  }));
}

function manageLinkView(l: InstitutionStudentDoc, institution: InstitutionCard, now = new Date()) {
  return {
    id: l._id.toHexString(),
    institution,
    rollNo: l.rollNo,
    course: l.course,
    batch: l.batch ?? null,
    year: l.year,
    enrollmentStart: l.enrollmentStart ?? null,
    enrollmentEnd: l.enrollmentEnd ?? null,
    status: l.status,
    requestedAt: l.requestedAt.toISOString(),
    startAt: l.startAt?.toISOString() ?? null,
    endAt: l.endAt?.toISOString() ?? null,
    endReason: l.endReason,
    departureKind: l.departureKind ?? null,
    reason: l.reason,
    correctionFields: l.correctionFields ?? [],
    consentScope: effectiveConsentScope(l),
    consentGrantedAt: (l.consentGrantedAt ?? l.requestedAt).toISOString(),
    consentExpiresAt: l.consentExpiresAt?.toISOString() ?? null,
    consentWithdrawnAt: l.consentWithdrawnAt?.toISOString() ?? null,
    courseEndAt: l.courseEndAt?.toISOString() ?? null,
    accessActive: hasGeneralAccess(l, now),
    revenueEligible: isRevenueEligibleNow(l, now),
  };
}

const ManageInstitutionLinkResult = Envelope(ManageInstitutionLink);

const rosterView = (r: {
  _id: ObjectId;
  rollNo: string;
  course: string;
  batch: string;
  studentName: string | null;
  courseEndDate: string | null;
  status: "active" | "graduated" | "inactive";
  createdAt: Date;
  updatedAt: Date;
}) => ({
  id: r._id.toHexString(),
  rollNo: r.rollNo,
  course: r.course,
  batch: r.batch,
  studentName: r.studentName,
  courseEndDate: r.courseEndDate,
  status: r.status,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

/**
 * Institution pages: anyone asks for one and Ruxstar checks it; verified representatives run it, its clubs and its
 * students; a student is linked to one institution at a time.
 */
const institutions: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  /** Verified institutions for anyone; one waiting, turned down or on hold only for its own representatives. */
  async function visible(id: ObjectId, me: ObjectId | null) {
    const found = await db().institutions.findOne({ _id: id });
    if (found && (found.status === "verified" || (me && (await repOf(db(), found._id, me))))) return found;
    throw new AppError("NOT_FOUND", "That institution isn't here.");
  }

  app.post(
    "/institutions",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 5),
      schema: {
        tags: ["social"],
        summary: "Ask for an institution's page. You become its first representative once Ruxstar checks you.",
        description:
          "The page stays hidden until Ruxstar verifies it. Send your designation and proof (an official email, an ID card number or a " +
          "letter, and photos of it uploaded with POST /social/media); only the Ruxstar team sees the proof. Up to 3 waiting at once. " +
          DUPLICATE,
        body: InstitutionCreate,
        response: { 201: InstitutionResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const body = request.body;
      const waiting = await db().institutions.countDocuments({ createdBy: me, status: "pending" });
      if (waiting >= MAX_PENDING) throw new AppError("CONFLICT", "You already have 3 institutions waiting for Ruxstar.");
      const now = new Date();
      const id = new ObjectId();
      const repId = new ObjectId();
      const name = tidy(body.name);
      const doc: InstitutionDoc = {
        _id: id,
        name,
        nameKey: name.toLowerCase(),
        type: body.type,
        city: tidy(body.city).toLowerCase(),
        cityName: tidy(body.city),
        address: tidy(body.address),
        about: tidy(body.about),
        website: orNull(body.website),
        registrationNo: orNull(body.registrationNo),
        matchKey: matchKeyOf(name, tidy(body.city)),
        registrationKey: registrationKeyOf(orNull(body.registrationNo)),
        logo: null,
        cover: null,
        status: "pending",
        reason: null,
        createdBy: me,
        verifiedAt: null,
        verifiedSpans: [],
        sharePercent: DEFAULT_SHARE_PERCENT,
        windowDays: DEFAULT_WINDOW_DAYS,
        bank: null,
        ...stamp(now),
      };
      await assertNotOnRuxstar(db(), doc);
      const rep: InstitutionRepDoc = {
        _id: repId,
        institutionId: id,
        userId: me,
        addedBy: me,
        designation: tidy(body.designation),
        officialEmail: orNull(body.officialEmail)?.toLowerCase() ?? null,
        proof: tidy(body.proof),
        proofPhotos: [],
        status: "pending",
        reason: null,
        decidedBy: null,
        decidedAt: null,
        ...stamp(now),
      };
      try {
        doc.logo = (await claimPhotos(db(), me, body.logoId ? [body.logoId] : [], id, "body/logoId"))[0] ?? null;
        doc.cover = (await claimPhotos(db(), me, body.coverId ? [body.coverId] : [], id, "body/coverId"))[0] ?? null;
        rep.proofPhotos = await claimPhotos(db(), me, body.proofPhotoIds ?? [], repId, "body/proofPhotoIds");
        await db().transaction(async (session) => {
          await db().institutions.insertOne(doc, { session });
          await db().institutionReps.insertOne(rep, { session });
        });
      } catch (err) {
        await releasePhotos(db(), [id, repId]);
        throw err;
      }
      return reply.status(201).send(ok(request, await institutionView(db(), doc, me)));
    },
  );

  app.get(
    "/institutions",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "Find verified institutions by the start of their name, city or type, newest first",
        querystring: InstitutionListQuery,
        response: { 200: InstitutionList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const { q, city, type, cursor, limit: size } = request.query;
      const filter: Filter<InstitutionDoc> = {
        status: "verified",
        ...(q?.trim() ? { nameKey: { $regex: `^${escapeRegex(q.trim().toLowerCase())}` } } : {}),
        ...(city?.trim() ? { city: city.trim().toLowerCase() } : {}),
        ...(type ? { type } : {}),
      };
      const { items, nextCursor } = await findPage(db().institutions, { filter, sortField: "createdAt", cursor, limit: size });
      return page(request, items.map(cardView), nextCursor);
    },
  );

  app.get(
    "/institutions/me",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your institution as a student, your open and turned-down join requests and the institutions you represent",
        response: { 200: MyInstitutions, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const now = new Date();
      const [rawLinks, reps, history] = await Promise.all([
        db().institutionStudents.find({ userId: me, status: { $in: ["requested", "correction_requested", "active"] } }).sort({ requestedAt: -1 }).limit(20).toArray(),
        db().institutionReps.find({ userId: me }).sort({ createdAt: -1 }).limit(20).toArray(),
        db().institutionStudents.find({ userId: me }).sort({ requestedAt: -1 }).limit(50).toArray(),
      ]);
      const links: InstitutionStudentDoc[] = [];
      for (const l of rawLinks) {
        links.push(l.status === "active" ? await ensureLinkFresh(db(), l, app.log, now) : l);
      }
      const latest = new Map<string, InstitutionStudentDoc>();
      for (const l of history) if (!latest.has(l.institutionId.toHexString())) latest.set(l.institutionId.toHexString(), l);
      const rejected = [...latest.values()]
        .filter((l) => l.status === "rejected")
        .sort((a, b) => (b.decidedAt ?? b.updatedAt).getTime() - (a.decidedAt ?? a.updatedAt).getTime())
        .slice(0, 5);
      const found = await db()
        .institutions.find({ _id: { $in: [...links, ...reps, ...rejected].map((x) => x.institutionId) } })
        .toArray();
      const card = (id: ObjectId) => {
        const i = found.find((x) => x._id.equals(id));
        return i ? cardView(i) : null;
      };
      const active = links.find((l) => l.status === "active");
      const activeCard = active ? card(active.institutionId) : null;
      return ok(request, {
        student:
          active && activeCard
            ? { institution: activeCard, since: active.startAt!.toISOString(), rollNo: active.rollNo, course: active.course, year: active.year }
            : null,
        requests: links
          .filter((l) => l.status === "requested" || l.status === "correction_requested")
          .flatMap((l) => {
            const institution = card(l.institutionId);
            return institution ? [{ id: l._id.toHexString(), institution, requestedAt: l.requestedAt.toISOString() }] : [];
          }),
        representing: reps.flatMap((r) => {
          const institution = card(r.institutionId);
          return institution ? [{ institution, status: r.status }] : [];
        }),
        turnedDown: rejected.flatMap((l) => {
          const institution = card(l.institutionId);
          return institution ? [{ id: l._id.toHexString(), institution, reason: l.reason, decidedAt: (l.decidedAt ?? l.updatedAt).toISOString() }] : [];
        }),
      });
    },
  );

  app.get(
    "/institutions/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "An institution's page, with your place in it",
        description: "Only verified institutions are public; one waiting, turned down or on hold is shown to its own representatives only.",
        params: InstitutionParams,
        response: { 200: InstitutionResult, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const me = request.auth?.userId ?? null;
      return ok(request, await institutionView(db(), await visible(idOf(request.params.id), me), me));
    },
  );

  app.patch(
    "/institutions/:id",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Change an institution's page. Its verified representatives, or the person who asked for it while it waits.",
        description:
          "Changing one Ruxstar turned down sends it back to Ruxstar to check again. Photos come from POST /social/media; null removes one. " +
          "A new name, city or registration number, or sending one back, is checked like asking: " +
          DUPLICATE,
        params: InstitutionParams,
        body: InstitutionPatch,
        response: { 200: InstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      const rep = await repOf(db(), institution._id, me);
      const asker = institution.createdBy.equals(me) && (institution.status === "pending" || institution.status === "rejected");
      if (rep?.status !== "verified" && !asker) throw new AppError("FORBIDDEN", "Only the institution's verified representatives can change its page.");
      const body = request.body;
      const set: Partial<InstitutionDoc> = { updatedAt: new Date() };
      if (body.name !== undefined) Object.assign(set, { name: tidy(body.name), nameKey: tidy(body.name).toLowerCase() });
      if (body.type !== undefined) set.type = body.type;
      if (body.city !== undefined) Object.assign(set, { city: tidy(body.city).toLowerCase(), cityName: tidy(body.city) });
      if (body.address !== undefined) set.address = tidy(body.address);
      if (body.about !== undefined) set.about = tidy(body.about);
      if (body.website !== undefined) set.website = orNull(body.website);
      if (body.registrationNo !== undefined) set.registrationNo = orNull(body.registrationNo);
      if (institution.status === "rejected") Object.assign(set, { status: "pending", reason: null });
      if (body.name !== undefined || body.city !== undefined || body.registrationNo !== undefined || set.status === "pending") {
        const keys = keysOf({ ...institution, ...set });
        await assertNotOnRuxstar(db(), keys, institution._id);
        Object.assign(set, keys);
      }
      const before = [institution.logo, institution.cover];
      const claimed: PostPhoto[] = [];
      const photo = async (id: string | null, path: string) => {
        const [p] = id ? await claimPhotos(db(), me, [id], institution._id, path) : [];
        if (p) claimed.push(p);
        return p ?? null;
      };
      let after: InstitutionDoc | null;
      try {
        if (body.logoId !== undefined) set.logo = await photo(body.logoId, "body/logoId");
        if (body.coverId !== undefined) set.cover = await photo(body.coverId, "body/coverId");
        after = await db().institutions.findOneAndUpdate({ _id: institution._id }, { $set: set }, { returnDocument: "after" });
      } catch (err) {
        await releasePhotos(db(), [institution._id], photosNotIn(claimed, before));
        throw err;
      }
      const replaced = before.filter((p): p is PostPhoto => p !== null);
      await releasePhotos(db(), [institution._id], photosNotIn(replaced, [after!.logo, after!.cover]));
      if (body.name !== undefined || body.about !== undefined) {
        // Its college community carries its name and about; the community's address stays as it was made.
        await db().communities.updateOne(
          { kind: "college", institutionId: institution._id },
          { $set: { name: after!.name, nameKey: after!.nameKey, about: after!.about, updatedAt: new Date() } },
        );
      }
      return ok(request, await institutionView(db(), after!, me));
    },
  );

  // Clubs.

  app.get(
    "/institutions/:id/clubs",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "An institution's clubs, newest first",
        description: "The same list as GET /communities/:communityId/clubs for its college community.",
        params: InstitutionParams,
        querystring: Page,
        response: { 200: CommunityList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const me = request.auth?.userId ?? null;
      const institution = await visible(idOf(request.params.id), me);
      const { items, nextCursor } = await findPage(db().communities, {
        filter: clubFilter(institution._id),
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, await viewsOf(db(), items, me), nextCursor);
    },
  );

  app.post(
    "/institutions/:id/clubs",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 10),
      schema: {
        tags: ["social"],
        summary: "Start a club for the institution. Verified representatives only; you become its admin.",
        description:
          "A club is a community inside the institution's college community that only its linked students and verified representatives " +
          "can join. The same as POST /communities/:communityId/clubs for its college community.",
        params: InstitutionParams,
        body: CommunityCreate,
        response: { 201: CommunityResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      return reply.status(201).send(ok(request, await startClub(db(), institution, me, request.body)));
    },
  );

  // Representatives.

  app.get(
    "/institutions/:id/representatives",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Everyone who represents the institution or is waiting to. Its verified representatives only.",
        params: InstitutionParams,
        response: { 200: RepList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const reps = await db().institutionReps.find({ institutionId: institution._id }).sort({ createdAt: 1 }).limit(100).toArray();
      return page(request, await repViews(db(), reps), null);
    },
  );

  app.post(
    "/institutions/:id/representatives",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 20),
      schema: {
        tags: ["social"],
        summary: "Add someone as a representative. Verified representatives only; Ruxstar checks them before they can act.",
        description:
          "Send their designation and proof. They can change their own proof while they wait with PUT .../representatives/me. Someone " +
          "Ruxstar turned down or took access away from can be added again; they wait for Ruxstar once more.",
        params: InstitutionParams,
        body: RepAdd,
        response: { 201: RepResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const userId = idOf(request.body.userId);
      const user = await db().users.findOne({ _id: userId, status: "active" }, { projection: { _id: 1 } });
      if (!user) throw new AppError("NOT_FOUND", "That person isn't on Ruxstar.");
      const taken = () => new AppError("CONFLICT", "They already represent this institution or are waiting to.");
      // One row per person and institution: someone turned down or revoked before is asked for again on theirs.
      const before = await repOf(db(), institution._id, userId);
      if (before?.status === "pending" || before?.status === "verified") throw taken();
      const now = new Date();
      const repId = before?._id ?? new ObjectId();
      const proofPhotos = await claimPhotos(db(), me, request.body.proofPhotoIds ?? [], repId, "body/proofPhotoIds");
      const asked = {
        addedBy: me,
        designation: tidy(request.body.designation),
        officialEmail: orNull(request.body.officialEmail)?.toLowerCase() ?? null,
        proof: tidy(request.body.proof),
        proofPhotos,
        status: "pending" as const,
        reason: null,
        decidedBy: null,
        decidedAt: null,
      };
      let rep: InstitutionRepDoc;
      try {
        if (before) {
          const after = await db().institutionReps.findOneAndUpdate(
            { _id: before._id, status: before.status },
            { $set: { ...asked, updatedAt: now } },
            { returnDocument: "after" },
          );
          if (!after) throw taken();
          rep = after;
        } else {
          rep = { _id: repId, institutionId: institution._id, userId, ...asked, ...stamp(now) };
          await db().institutionReps.insertOne(rep);
        }
      } catch (err) {
        await releasePhotos(db(), [repId], photosNotIn(proofPhotos, before?.proofPhotos ?? []));
        if (err instanceof MongoServerError && err.code === 11000) throw taken();
        throw err;
      }
      if (before) await releasePhotos(db(), [repId], photosNotIn(before.proofPhotos, proofPhotos));
      return reply.status(201).send(ok(request, (await repViews(db(), [rep]))[0]!));
    },
  );

  app.get(
    "/institutions/:id/representatives/me",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your own place among the institution's representatives, with the proof you sent",
        description: "Whatever Ruxstar decided: `reason` says why it turned you down or took your access away.",
        params: InstitutionParams,
        response: { 200: MyRepResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      const rep = await repOf(db(), institution._id, request.auth!.userId);
      if (!rep) throw new AppError("NOT_FOUND", "You don't represent this institution.");
      return ok(request, { ...(await repViews(db(), [rep]))[0]!, proof: rep.proof, proofPhotos: rep.proofPhotos.map((p) => photoView(p)!) });
    },
  );

  app.put(
    "/institutions/:id/representatives/me",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Send your own proof as a representative, while Ruxstar hasn't verified you",
        description: "Sending it again after Ruxstar turned you down asks Ruxstar to check again.",
        params: InstitutionParams,
        body: RepProof,
        response: { 200: RepResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      const rep = await repOf(db(), institution._id, me);
      if (!rep) throw new AppError("NOT_FOUND", "You don't represent this institution.");
      if (rep.status !== "pending" && rep.status !== "rejected") throw new AppError("CONFLICT", "Ruxstar has already decided on you.");
      const proofPhotos =
        request.body.proofPhotoIds !== undefined ? await claimPhotos(db(), me, request.body.proofPhotoIds, rep._id, "body/proofPhotoIds") : rep.proofPhotos;
      let after: InstitutionRepDoc | null;
      try {
        after = await db().institutionReps.findOneAndUpdate(
          { _id: rep._id, status: { $in: ["pending", "rejected"] } },
          {
            $set: {
              designation: tidy(request.body.designation),
              ...(request.body.officialEmail !== undefined ? { officialEmail: orNull(request.body.officialEmail)?.toLowerCase() ?? null } : {}),
              proof: tidy(request.body.proof),
              proofPhotos,
              status: "pending",
              reason: null,
              updatedAt: new Date(),
            },
          },
          { returnDocument: "after" },
        );
        if (!after) throw new AppError("CONFLICT", "Ruxstar has just decided on you. Refresh.");
      } catch (err) {
        await releasePhotos(db(), [rep._id], photosNotIn(proofPhotos, rep.proofPhotos));
        throw err;
      }
      await releasePhotos(db(), [rep._id], photosNotIn(rep.proofPhotos, after.proofPhotos));
      return ok(request, (await repViews(db(), [after]))[0]!);
    },
  );

  // Students.

  app.post(
    "/institutions/:id/join",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 20),
      schema: {
        tags: ["social"],
        summary: "Ask to be linked to the institution as its student",
        description:
          "Its representatives approve or turn it down. You can be the linked student of one institution at a time: being approved " +
          "here ends your link to any other. Joining its college community asks the same way.",
        params: InstitutionParams,
        body: JoinBody,
        response: { 201: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      if (institution.status !== "verified") throw new AppError("NOT_FOUND", "That institution isn't here.");
      const doc = await askToJoin(db(), app.log, institution, request.auth!.userId, request.body);
      return reply.status(201).send(ok(request, (await linkViews(db(), [doc]))[0]!));
    },
  );

  app.post(
    "/institutions/:id/leave",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Stop being the institution's linked student, or take back your join request",
        description: "Your link is kept as history with its dates. You leave its college community and clubs too, unless you represent it.",
        params: InstitutionParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institutionId = idOf(request.params.id);
      const active = await db().institutionStudents.findOne({ institutionId, userId: me, status: "active" });
      if (active) {
        const fresh = await ensureLinkFresh(db(), active, app.log);
        if (fresh.status === "active") await endLink(db(), fresh, "left", app.log, { departureKind: "former" });
      } else {
        await db().institutionStudents.deleteMany({ institutionId, userId: me, status: { $in: ["requested", "correction_requested"] } });
      }
      return ok(request, { done: true as const });
    },
  );

  // Private institution student roster (verified representatives only; never public).

  app.get(
    "/institutions/:id/roster",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "List the institution's private student roster. Verified representatives only.",
        params: InstitutionParams,
        querystring: RosterListQuery,
        response: { 200: RosterEntryList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const { q, course, batch, status, cursor, limit: size } = request.query;
      const filter: Filter<InstitutionRosterDoc> = { institutionId: institution._id };
      if (course?.trim()) filter.courseKey = normalizeRosterKey(course);
      if (batch?.trim()) filter.batchKey = normalizeRosterKey(batch);
      if (status) filter.status = status;
      if (q?.trim()) {
        const pattern = { $regex: escapeRegex(q.trim()), $options: "i" };
        filter.$or = [{ rollNo: pattern }, { studentName: pattern }];
      }
      const { items, nextCursor } = await findPage(db().institutionRoster, {
        filter,
        sortField: "createdAt",
        cursor,
        limit: size,
      });
      return page(request, items.map(rosterView), nextCursor);
    },
  );

  app.post(
    "/institutions/:id/roster",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 20),
      schema: {
        tags: ["social"],
        summary: "Upload or update rows in the institution's private student roster (up to 500 rows). Verified representatives only.",
        params: InstitutionParams,
        body: RosterUploadBody,
        response: { 200: RosterUploadResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const now = new Date();
      let added = 0;
      let updated = 0;
      let errors = 0;
      const results: { rowIndex: number; status: "added" | "updated" | "error"; id: string | null; rollNo: string | null; errors: string[] }[] = [];

      for (let i = 0; i < request.body.rows.length; i++) {
        const raw = request.body.rows[i]!;
        const rowErrors: string[] = [];
        const rollNo = tidy(raw.rollNo);
        const course = tidy(raw.course);
        const batch = tidy(raw.batch);
        const studentName = orNull(raw.studentName);
        if (!rollNo || rollNo.length > 40) rowErrors.push("rollNo is required (1–40 chars).");
        if (!course || course.length > 80) rowErrors.push("course is required (1–80 chars).");
        if (!batch || batch.length > 40) rowErrors.push("batch is required (1–40 chars).");
        let courseEndDate: string | null = null;
        if (raw.courseEndDate) {
          const trimmed = tidy(raw.courseEndDate);
          if (trimmed) {
            try {
              courseEndDate = assertCalendarDate(trimmed, "courseEndDate");
            } catch {
              rowErrors.push("courseEndDate must be a valid YYYY-MM-DD calendar date.");
            }
          }
        }
        const rawStatus = tidy(raw.status) || "active";
        if (rawStatus !== "active" && rawStatus !== "graduated" && rawStatus !== "inactive") {
          rowErrors.push("status must be active, graduated, or inactive.");
        }
        if (rowErrors.length) {
          errors++;
          results.push({ rowIndex: i, status: "error", id: null, rollNo: rollNo || null, errors: rowErrors });
          continue;
        }
        const status = rawStatus as "active" | "graduated" | "inactive";
        const key = {
          institutionId: institution._id,
          rollNoKey: normalizeRosterKey(rollNo),
          courseKey: normalizeRosterKey(course),
          batchKey: normalizeRosterKey(batch),
        };
        const existing = await db().institutionRoster.findOne(key, { projection: { _id: 1 } });
        if (existing) {
          await db().institutionRoster.updateOne(
            { _id: existing._id },
            { $set: { rollNo, course, batch, studentName, courseEndDate, status, uploadedBy: me, updatedAt: now } },
          );
          updated++;
          results.push({ rowIndex: i, status: "updated", id: existing._id.toHexString(), rollNo, errors: [] });
        } else {
          const docId = new ObjectId();
          await db().institutionRoster.insertOne({
            _id: docId,
            ...key,
            rollNo,
            course,
            batch,
            studentName,
            courseEndDate,
            status,
            uploadedBy: me,
            ...stamp(now),
          });
          added++;
          results.push({ rowIndex: i, status: "added", id: docId.toHexString(), rollNo, errors: [] });
        }
      }

      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.roster.upload",
        target: { type: "institution", id: institution._id },
        diff: {
          added: { from: 0, to: added },
          updated: { from: 0, to: updated },
          errors: { from: 0, to: errors },
        },
        ip: request.ip,
      });

      return ok(request, {
        summary: { total: request.body.rows.length, added, updated, errors },
        rows: results,
      });
    },
  );

  app.patch(
    "/institutions/:id/roster/:entryId",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Update a row in the institution's private student roster. Verified representatives only.",
        params: RosterEntryParams,
        body: RosterEntryPatch,
        response: { 200: RosterEntryResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const entryId = idOf(request.params.entryId);
      const current = await db().institutionRoster.findOne({ _id: entryId, institutionId: institution._id });
      if (!current) throw new AppError("NOT_FOUND", "That roster entry isn't here.");
      const body = request.body;
      const rollNo = body.rollNo !== undefined ? tidy(body.rollNo) : current.rollNo;
      const course = body.course !== undefined ? tidy(body.course) : current.course;
      const batch = body.batch !== undefined ? tidy(body.batch) : current.batch;
      const courseEndDate =
        body.courseEndDate !== undefined
          ? body.courseEndDate
            ? assertCalendarDate(body.courseEndDate, "courseEndDate")
            : null
          : current.courseEndDate;
      const now = new Date();
      try {
        const after = await db().institutionRoster.findOneAndUpdate(
          { _id: entryId, institutionId: institution._id },
          {
            $set: {
              rollNo,
              rollNoKey: normalizeRosterKey(rollNo),
              course,
              courseKey: normalizeRosterKey(course),
              batch,
              batchKey: normalizeRosterKey(batch),
              ...(body.studentName !== undefined ? { studentName: orNull(body.studentName) } : {}),
              courseEndDate,
              ...(body.status !== undefined ? { status: body.status } : {}),
              uploadedBy: me,
              updatedAt: now,
            },
          },
          { returnDocument: "after" },
        );
        if (!after) throw new AppError("NOT_FOUND", "That roster entry isn't here.");
        return ok(request, rosterView(after));
      } catch (err) {
        if (err instanceof MongoServerError && err.code === 11000) {
          throw new AppError("CONFLICT", "Another roster row already exists with the same roll number, course and batch.");
        }
        throw err;
      }
    },
  );

  app.delete(
    "/institutions/:id/roster/:entryId",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Delete a row from the institution's private student roster. Verified representatives only.",
        params: RosterEntryParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId);
      const removed = await db().institutionRoster.deleteOne({ _id: idOf(request.params.entryId), institutionId: institution._id });
      if (!removed.deletedCount) throw new AppError("NOT_FOUND", "That roster entry isn't here.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.roster.delete",
        target: { type: "institution_roster", id: idOf(request.params.entryId) },
        diff: { deleted: { from: false, to: true } },
        ip: request.ip,
      });
      return ok(request, { done: true as const });
    },
  );

  /**
   * The institution's links of these statuses, newest request first, for its representatives. `q` matches part of the
   * student's name or username, or of the roll number they gave, ignoring case.
   */
  async function linkList(
    request: FastifyRequest,
    statuses: InstitutionStudentDoc["status"][],
    options: { includeRosterMatch?: boolean; sweepExpired?: boolean } = {},
  ) {
    // `params` and `query` are checked by the route schemas.
    const params = request.params as { id: string };
    const query = request.query as { cursor?: string; limit?: number; q?: string };
    const institution = await institutionOf(db(), idOf(params.id));
    await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
    const now = new Date();
    if (options.sweepExpired) {
      const expired = await db()
        .institutionStudents.find({ institutionId: institution._id, status: "active", courseEndAt: { $lte: now } })
        .limit(100)
        .toArray();
      for (const link of expired) await ensureLinkFresh(db(), link, app.log, now);
    }
    const filter: Filter<InstitutionStudentDoc> = { institutionId: institution._id, status: statuses.length === 1 ? statuses[0]! : { $in: statuses } };
    const q = query.q?.trim();
    if (q) {
      const pattern = { $regex: escapeRegex(q), $options: "i" };
      const linked = await db().institutionStudents.distinct("userId", filter);
      const people = linked.length
        ? await db().users.find({ _id: { $in: linked }, $or: [{ name: pattern }, { username: pattern }] }, { projection: { _id: 1 } }).toArray()
        : [];
      // A roll number that linkViews hides must not be findable either.
      const rollNoShown: Filter<InstitutionStudentDoc> = {
        $or: [
          { status: { $ne: "active" } },
          {
            consentWithdrawnAt: null,
            $and: [
              { $or: [{ consentExpiresAt: null }, { consentExpiresAt: { $gt: now } }] },
              { $or: [{ consentScope: "profile" }, { consentScope: { $exists: false } }] },
            ],
          },
        ],
      };
      filter.$or = [{ userId: { $in: people.map((p) => p._id) } }, { $and: [{ rollNo: pattern }, rollNoShown] }];
    }
    const { items, nextCursor } = await findPage(db().institutionStudents, {
      filter,
      sortField: "requestedAt",
      cursor: query.cursor,
      limit: query.limit,
    });
    return page(
      request,
      await linkViews(db(), items, { includeRosterMatch: Boolean(options.includeRosterMatch), institutionId: institution._id, now }),
      nextCursor,
    );
  }

  app.get(
    "/institutions/:id/requests",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Students waiting for an answer (and those asked for corrections), newest first, with roster match checks. Verified representatives only.",
        description: "`q` finds them by part of their name, username or roll number, in any case. `status` filters requested, correction_requested or all.",
        params: InstitutionParams,
        querystring: RequestListQuery,
        response: { 200: StudentLinkList, ...Errors },
        security,
      },
    },
    async (request) => {
      const s = request.query.status ?? "all";
      const statuses: InstitutionStudentDoc["status"][] =
        s === "requested" ? ["requested"] : s === "correction_requested" ? ["correction_requested"] : ["requested", "correction_requested"];
      return linkList(request, statuses, { includeRosterMatch: true });
    },
  );

  app.patch(
    "/institutions/:id/requests/:requestId",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Update and resubmit your own pending or correction-requested college join request",
        params: InstitutionRequestParams,
        body: StudentRequestPatch,
        response: { 200: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      if (institution.status !== "verified") throw new AppError("NOT_FOUND", "That institution isn't here.");
      const found = await db().institutionStudents.findOne({ _id: idOf(request.params.requestId), institutionId: institution._id, userId: me });
      if (!found) throw new AppError("NOT_FOUND", "That request isn't here.");
      if (found.status !== "requested" && found.status !== "correction_requested") {
        throw new AppError("CONFLICT", "Only open or correction-requested join requests can be updated.");
      }
      const now = new Date();
      const body = request.body;
      const nextEnrollmentStart =
        body.enrollmentStart !== undefined
          ? body.enrollmentStart
            ? assertCalendarDate(body.enrollmentStart, "enrollmentStart")
            : null
          : (found.enrollmentStart ?? null);
      const nextEnrollmentEnd =
        body.enrollmentEnd !== undefined
          ? body.enrollmentEnd
            ? assertCalendarDate(body.enrollmentEnd, "enrollmentEnd")
            : null
          : (found.enrollmentEnd ?? null);
      if (nextEnrollmentStart && nextEnrollmentEnd && nextEnrollmentEnd < nextEnrollmentStart) {
        throw new AppError("VALIDATION_FAILED", "enrollmentEnd cannot be earlier than enrollmentStart.");
      }
      let nextConsentExpiresAt = found.consentExpiresAt ?? null;
      if (body.consentExpiresAt !== undefined) {
        if (body.consentExpiresAt === null) {
          nextConsentExpiresAt = null;
        } else {
          const parsed = new Date(body.consentExpiresAt);
          if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= now.getTime()) {
            throw new AppError("VALIDATION_FAILED", "consentExpiresAt must be a future ISO timestamp.");
          }
          nextConsentExpiresAt = parsed;
        }
      }
      const nextConsentScope = body.consentScope !== undefined ? [...body.consentScope] : effectiveConsentScope(found);
      const after = await db().institutionStudents.findOneAndUpdate(
        { _id: found._id, userId: me, status: { $in: ["requested", "correction_requested"] } },
        {
          $set: {
            ...(body.rollNo !== undefined ? { rollNo: orNull(body.rollNo) } : {}),
            ...(body.course !== undefined ? { course: orNull(body.course) } : {}),
            ...(body.batch !== undefined ? { batch: orNull(body.batch) } : {}),
            ...(body.year !== undefined ? { year: body.year } : {}),
            enrollmentStart: nextEnrollmentStart,
            enrollmentEnd: nextEnrollmentEnd,
            consentScope: nextConsentScope,
            consentGrantedAt: now,
            consentExpiresAt: nextConsentExpiresAt,
            status: "requested",
            reason: null,
            correctionFields: null,
            requestedAt: now,
            updatedAt: now,
          },
        },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This request was just answered. Refresh and try again.");
      const user = await db().users.findOne({ _id: me }, { projection: { name: 1 } });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.student_request",
        title: `${institution.name}: updated student request`,
        body: `${user?.name || "A student"} updated and resubmitted their join request.`,
        to: (await db().institutionReps.find({ institutionId: institution._id, status: "verified" }, { projection: { userId: 1 } }).toArray()).map((r) => ({
          userId: r.userId,
          link: { screen: "institution_requests", id: institution._id.toHexString() },
        })),
      });
      return ok(request, (await linkViews(db(), [after]))[0]!);
    },
  );

  app.get(
    "/institutions/:id/students",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The institution's linked students, newest first, or its former ones/alumni. Verified representatives only.",
        description:
          "`status` picks linked students (the default), former ones/alumni whose link ended, or both; `q` finds them by part of their " +
          "name, username or roll number, in any case. Certificates can go to either.",
        params: InstitutionParams,
        querystring: StudentListQuery,
        response: { 200: StudentLinkList, ...Errors },
        security,
      },
    },
    async (request) => {
      const status = request.query.status ?? "active";
      return linkList(request, status === "all" ? ["active", "ended"] : [status], { sweepExpired: true });
    },
  );

  app.get(
    "/institutions/:id/students/:userId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read one linked student's consented details. Verified representatives only; re-checked live on every request.",
        description:
          "Enforces live active enrollment, course end date, consent withdrawal, and consent expiry on every read, returning only fields " +
          "covered by the student's consentScope.",
        params: InstitutionStudentParams,
        response: { 200: StudentAccessDetail, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId);
      const userId = idOf(request.params.userId);
      const now = new Date();
      const raw = await db().institutionStudents.findOne(
        { institutionId: institution._id, userId },
        { sort: { requestedAt: -1 } },
      );
      if (!raw) {
        throw new AppError("FORBIDDEN", "This user is not an active linked student of this institution.");
      }
      const link = raw.status === "active" ? await ensureLinkFresh(db(), raw, app.log, now) : raw;
      if (!hasGeneralAccess(link, now)) {
        const why =
          link.status === "requested" || link.status === "correction_requested"
            ? "Enrollment request has not been approved."
            : link.status === "rejected"
              ? "Enrollment request was rejected."
              : link.status === "ended"
                ? "Student is no longer actively linked to this institution."
                : link.consentWithdrawnAt
                  ? "Student has withdrawn general access consent."
                  : "Student consent has expired.";
        throw new AppError("FORBIDDEN", why);
      }

      const scope = new Set(effectiveConsentScope(link));
      const [personMap, academicRecordsCount, achievementsCount, reviewsCount] = await Promise.all([
        scope.has("profile") ? peopleOf(db(), [userId]) : null,
        scope.has("academic_records")
          ? db().certificates.countDocuments({
              institutionId: institution._id,
              userId,
              revokedAt: null,
              $or: [{ kind: { $in: ["certificate", "marksheet"] } }, { kind: { $exists: false } }],
            })
          : null,
        scope.has("achievements")
          ? db().certificates.countDocuments({ institutionId: institution._id, userId, revokedAt: null, kind: "achievement" })
          : null,
        scope.has("reviews")
          ? db().certificates.countDocuments({ institutionId: institution._id, userId, revokedAt: null, kind: "academic_review" })
          : null,
      ]);
      const person = personMap ? personMap(userId) : null;
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.student.viewed",
        target: { type: "institution_student", id: link._id },
        ip: request.ip,
      });

      return ok(request, {
        link: (await linkViews(db(), [link], { now }))[0]!,
        consentedData: {
          profile:
            scope.has("profile") && person
              ? {
                  id: person.id,
                  name: person.name,
                  username: person.username,
                  avatarUrl: person.avatarUrl,
                  rollNo: link.rollNo,
                  course: link.course,
                  batch: link.batch ?? null,
                  year: link.year,
                  enrollmentStart: link.enrollmentStart ?? null,
                  enrollmentEnd: link.enrollmentEnd ?? null,
                }
              : null,
          academicRecordsCount,
          achievementsCount,
          reviewsCount,
        },
      });
    },
  );

  /** A waiting request at this institution, for one of its verified representatives to answer. */
  async function requestFor(params: { id: string; requestId: string }, me: ObjectId) {
    const institution = await institutionOf(db(), idOf(params.id));
    await requireRep(db(), institution, me);
    const found = await db().institutionStudents.findOne({ _id: idOf(params.requestId), institutionId: institution._id });
    if (!found) throw new AppError("NOT_FOUND", "That request isn't here.");
    if (found.status !== "requested") throw new AppError("CONFLICT", "This request was already answered.");
    return { institution, found };
  }

  app.post(
    "/institutions/:id/requests/:requestId/approve",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Link the student to the institution. Verified representatives only.",
        description:
          "Blocks ambiguous roster matches. Atomically ends the student's active link to any other institution (at most one active college " +
          "at a time) and sets the verified course end date when provided or matched from the roster.",
        params: InstitutionRequestParams,
        body: ApproveRequestBody,
        response: { 200: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { institution, found } = await requestFor(request.params, me);
      const now = new Date();
      const match = await matchRequestAgainstRoster(db(), institution._id, found, now);
      if (match.status === "ambiguous") {
        throw new AppError("CONFLICT", match.reason ?? "This request is ambiguous against the college roster and cannot be approved until resolved.");
      }
      const requestedEndDate = request.body?.courseEndDate;
      let courseEndAt: Date | null = null;
      if (requestedEndDate !== undefined) {
        courseEndAt = requestedEndDate ? endOfIndiaDay(requestedEndDate, "courseEndDate") : null;
      } else if (match.status === "match" && match.courseEndDate) {
        courseEndAt = endOfIndiaDay(match.courseEndDate, "courseEndDate");
      }
      if (courseEndAt && courseEndAt.getTime() <= now.getTime()) {
        throw new AppError("VALIDATION_FAILED", "courseEndDate must be today or in the future.");
      }

      let result: { after: InstitutionStudentDoc; before: InstitutionStudentDoc | null };
      try {
        result = await db().transaction(async (session) => {
          // Serialize concurrent approvals for the same student across different colleges so at most one active link can ever exist.
          await db().users.updateOne({ _id: found.userId }, { $set: { updatedAt: now } }, { session });
          const before = await db().institutionStudents.findOneAndUpdate(
            { userId: found.userId, status: "active" },
            {
              $set: {
                status: "ended",
                endAt: now,
                endReason: "switched",
                departureKind: "former",
                consentWithdrawnAt: now,
                updatedAt: now,
              },
            },
            { session, returnDocument: "before" },
          );
          const after = await db().institutionStudents.findOneAndUpdate(
            { _id: found._id, status: "requested" },
            {
              $set: {
                status: "active",
                startAt: now,
                courseEndAt,
                decidedBy: me,
                decidedAt: now,
                updatedAt: now,
              },
            },
            { session, returnDocument: "after" },
          );
          if (!after) throw new AppError("CONFLICT", "This request was just answered.");
          await writeAudit(
            db(),
            {
              actor: actorOf(request),
              scope: { module: "institutions" },
              action: "institution.student.approve",
              target: { type: "institution_student", id: after._id },
              diff: {
                status: { from: "requested", to: "active" },
                switchedFrom: { from: before ? before.institutionId.toHexString() : null, to: institution._id.toHexString() },
                courseEndAt: { from: null, to: courseEndAt?.toISOString() ?? null },
              },
              ip: request.ip,
            },
            session,
          );
          return { after, before };
        });
      } catch (err) {
        if (err instanceof MongoServerError && err.code === 11000) {
          throw new AppError("CONFLICT", "Another institution just approved this student. Refresh and try again.");
        }
        throw err;
      }

      const { after, before } = result;
      for (const institutionId of before ? [before.institutionId, institution._id] : [institution._id]) {
        await syncPerson(db(), institutionId, found.userId).catch((err: unknown) => app.log.warn({ err: (err as Error).message }, "College community not synced"));
      }
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.student_approved",
        title: `You are linked to ${institution.name}`,
        body: "You are in its college community and can join its clubs now.",
        to: [{ userId: found.userId, link: { screen: "institution", id: institution._id.toHexString() } }],
      });
      return ok(request, (await linkViews(db(), [after], { now }))[0]!);
    },
  );

  app.post(
    "/institutions/:id/requests/:requestId/request-correction",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Ask the student to correct and resubmit their enrollment request. Verified representatives only.",
        params: InstitutionRequestParams,
        body: RequestCorrectionBody,
        response: { 200: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { institution, found } = await requestFor(request.params, me);
      const now = new Date();
      const reason = tidy(request.body.reason);
      const fields = request.body.fields ?? [];
      const after = await db().institutionStudents.findOneAndUpdate(
        { _id: found._id, status: "requested" },
        {
          $set: {
            status: "correction_requested",
            reason,
            correctionFields: fields,
            decidedBy: me,
            decidedAt: now,
            updatedAt: now,
          },
        },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This request was just answered.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.student.request_correction",
        target: { type: "institution_student", id: after._id },
        diff: { status: { from: "requested", to: "correction_requested" }, reason: { from: null, to: reason }, fields: { from: [], to: fields } },
        ip: request.ip,
      });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.student_correction_requested",
        title: `${institution.name} asked for a correction`,
        body: reason,
        to: [{ userId: found.userId, link: { screen: "institution", id: institution._id.toHexString() } }],
      });
      return ok(request, (await linkViews(db(), [after], { includeRosterMatch: true, institutionId: institution._id, now }))[0]!);
    },
  );

  app.post(
    "/institutions/:id/requests/:requestId/reject",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Turn down a student's join request. Verified representatives only.",
        params: InstitutionRequestParams,
        body: RejectBody,
        response: { 200: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { institution, found } = await requestFor(request.params, me);
      const now = new Date();
      const reason = orNull(request.body?.reason);
      const after = await db().institutionStudents.findOneAndUpdate(
        { _id: found._id, status: "requested" },
        { $set: { status: "rejected", reason, decidedBy: me, decidedAt: now, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This request was just answered.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.student.reject",
        target: { type: "institution_student", id: after._id },
        diff: { status: { from: "requested", to: "rejected" }, reason: { from: null, to: reason } },
        ip: request.ip,
      });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.student_rejected",
        title: `${institution.name} didn't link you`,
        body: reason ?? "Its representatives turned down your request.",
        to: [{ userId: found.userId, link: { screen: "institution", id: institution._id.toHexString() } }],
      });
      return ok(request, (await linkViews(db(), [after], { now }))[0]!);
    },
  );

  app.patch(
    "/institutions/:id/students/:userId/course-end",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Set or extend a linked student's verified course end date. Verified representatives only.",
        params: InstitutionStudentParams,
        body: CourseEndPatch,
        response: { 200: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const userId = idOf(request.params.userId);
      const now = new Date();
      const raw = await db().institutionStudents.findOne({ institutionId: institution._id, userId, status: "active" });
      if (!raw) throw new AppError("NOT_FOUND", "They aren't an active linked student here.");
      const link = await ensureLinkFresh(db(), raw, app.log, now);
      if (link.status !== "active") {
        throw new AppError("CONFLICT", "This student's link has already ended and cannot be extended.");
      }
      const nextEndAt = endOfIndiaDay(request.body.courseEndDate, "courseEndDate");
      if (nextEndAt.getTime() <= now.getTime()) {
        throw new AppError("VALIDATION_FAILED", "courseEndDate must be today or in the future.");
      }
      if (link.courseEndAt && nextEndAt.getTime() <= link.courseEndAt.getTime()) {
        throw new AppError("VALIDATION_FAILED", "courseEndDate must extend the existing course end date.");
      }
      const reason = tidy(request.body.reason);
      const after = await db().institutionStudents.findOneAndUpdate(
        { _id: link._id, status: "active" },
        {
          $set: { courseEndAt: nextEndAt, updatedAt: now },
          $push: { courseEndHistory: { from: link.courseEndAt ?? null, to: nextEndAt, reason, by: me, at: now } },
        },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This link just changed. Refresh and try again.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.student.course_end_extended",
        target: { type: "institution_student", id: after._id },
        diff: {
          courseEndAt: { from: link.courseEndAt?.toISOString() ?? null, to: nextEndAt.toISOString() },
          reason: { from: null, to: reason },
        },
        ip: request.ip,
      });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.course_end_extended",
        title: `${institution.name} updated your course end date`,
        body: `Your enrollment end date was updated to ${request.body.courseEndDate}: ${reason}`,
        to: [{ userId, link: { screen: "institution", id: institution._id.toHexString() } }],
      });
      return ok(request, (await linkViews(db(), [after], { now }))[0]!);
    },
  );

  app.post(
    "/institutions/:id/students/:userId/graduate",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Mark an active student as graduated (`alumni`), immediately ending college access and revenue sharing. Verified representatives only.",
        params: InstitutionStudentParams,
        response: { 200: StudentLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const userId = idOf(request.params.userId);
      const now = new Date();
      const raw = await db().institutionStudents.findOne({ institutionId: institution._id, userId, status: "active" });
      if (!raw) throw new AppError("NOT_FOUND", "They aren't an active linked student here.");
      const link = await ensureLinkFresh(db(), raw, app.log, now);
      if (link.status !== "active") {
        throw new AppError("CONFLICT", "This student's link has already ended.");
      }
      const after = await endLink(db(), link, "graduated", app.log, { departureKind: "alumni", now });
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.student.graduated",
        target: { type: "institution_student", id: after._id },
        diff: { status: { from: "active", to: "ended" }, departureKind: { from: null, to: "alumni" } },
        ip: request.ip,
      });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.student_graduated",
        title: `Marked as alumni at ${institution.name}`,
        body: "Your active college link has ended and your departure is recorded as alumni. Your verified records remain in your Passport.",
        to: [{ userId, link: { screen: "institution", id: institution._id.toHexString() } }],
      });
      return ok(request, (await linkViews(db(), [after], { now }))[0]!);
    },
  );

  app.delete(
    "/institutions/:id/students/:userId",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Remove a linked student. Verified representatives only.",
        description: "Their link is kept as history with its dates (`former`), and they leave the institution's college community and clubs.",
        params: InstitutionStudentParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const userId = idOf(request.params.userId);
      const raw = await db().institutionStudents.findOne({ institutionId: institution._id, userId, status: "active" });
      if (!raw) throw new AppError("NOT_FOUND", "They aren't a linked student here.");
      const link = await ensureLinkFresh(db(), raw, app.log);
      if (link.status === "active") {
        await endLink(db(), link, "removed", app.log, { departureKind: "former" });
        await writeAudit(db(), {
          actor: actorOf(request),
          scope: { module: "institutions" },
          action: "institution.student.removed",
          target: { type: "institution_student", id: link._id },
          diff: { status: { from: "active", to: "ended" }, departureKind: { from: null, to: "former" } },
          ip: request.ip,
        });
      }
      return ok(request, { done: true as const });
    },
  );

  // Student Manage Institution Access, Withdraw Consent & Exit ("I'm out of this college").

  app.get(
    "/me/passport/institutions",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Manage Institution Access: your current college, open requests, and past colleges with consent and revenue status",
        response: { 200: ManageInstitutionsResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const now = new Date();
      const rawLinks = await db().institutionStudents.find({ userId: me }).sort({ requestedAt: -1 }).limit(100).toArray();
      const links: InstitutionStudentDoc[] = [];
      for (const l of rawLinks) {
        links.push(l.status === "active" ? await ensureLinkFresh(db(), l, app.log, now) : l);
      }
      const instIds = [...new Set(links.map((l) => l.institutionId.toHexString()))].map((h) => new ObjectId(h));
      const insts = instIds.length ? await db().institutions.find({ _id: { $in: instIds } }).toArray() : [];
      const cardById = new Map(insts.map((i) => [i._id.toHexString(), cardView(i)]));
      const toView = (l: InstitutionStudentDoc) => {
        const card = cardById.get(l.institutionId.toHexString());
        return card ? manageLinkView(l, card, now) : null;
      };
      const currentLink = links.find((l) => l.status === "active");
      const current = currentLink ? toView(currentLink) : null;
      const requests = links
        .filter((l) => l.status === "requested" || l.status === "correction_requested")
        .map(toView)
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const history = links
        .filter((l) => l.status === "ended" || l.status === "rejected")
        .map(toView)
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return ok(request, { current, requests, history });
    },
  );

  app.post(
    "/me/passport/institutions/:id/withdraw-consent",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Withdraw general college access consent without changing your enrollment or graduation status",
        description: "Immediately stops the institution's general access to your student profile and consented counts.",
        params: InstitutionParams,
        body: WithdrawConsentBody,
        response: { 200: ManageInstitutionLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      const now = new Date();
      const raw = await db().institutionStudents.findOne({ institutionId: institution._id, userId: me, status: "active" });
      if (!raw) throw new AppError("NOT_FOUND", "You don't have an active link to this institution.");
      const link = await ensureLinkFresh(db(), raw, app.log, now);
      if (link.status !== "active") {
        throw new AppError("CONFLICT", "Your link to this institution has already ended.");
      }
      if (link.consentWithdrawnAt) {
        return ok(request, manageLinkView(link, cardView(institution), now));
      }
      const after = await db().institutionStudents.findOneAndUpdate(
        { _id: link._id, status: "active" },
        { $set: { consentWithdrawnAt: now, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This link just changed. Refresh and try again.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "social" },
        action: "passport.institution.consent_withdrawn",
        target: { type: "institution_student", id: after._id },
        diff: { consentWithdrawnAt: { from: null, to: now.toISOString() }, reason: { from: null, to: orNull(request.body?.reason) } },
        ip: request.ip,
      });
      return ok(request, manageLinkView(after, cardView(institution), now));
    },
  );

  app.put(
    "/me/passport/institutions/:id/consent",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Restore or change what your current college may see, without a new join request",
        description:
          "Replaces the consent on your own active link and takes effect at once, also after withdrawing it or letting it expire. " +
          "At least one scope is needed; to share nothing, use withdraw-consent. Your enrollment and revenue sharing don't change. " +
          "A link that has ended is NOT_FOUND or CONFLICT.",
        params: InstitutionParams,
        body: ConsentBody,
        response: { 200: ManageInstitutionLinkResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      const now = new Date();
      const raw = await db().institutionStudents.findOne({ institutionId: institution._id, userId: me, status: "active" });
      if (!raw) throw new AppError("NOT_FOUND", "You don't have an active link to this institution.");
      const link = await ensureLinkFresh(db(), raw, app.log, now);
      if (link.status !== "active") throw new AppError("CONFLICT", "Your link to this institution has already ended.");

      const { consentScope, consentExpiresAt } = request.body;
      const expiresAt = consentExpiresAt === undefined ? (link.consentExpiresAt ?? null) : consentExpiresAt === null ? null : new Date(consentExpiresAt);
      // An end the student chose is never dropped silently: once it has passed they pick a new one, or none.
      if (expiresAt && !(expiresAt.getTime() > now.getTime())) {
        throw new AppError("VALIDATION_FAILED", "consentExpiresAt must be in the future, or null for no end.");
      }
      const after = await db().institutionStudents.findOneAndUpdate(
        { _id: link._id, userId: me, status: "active", updatedAt: link.updatedAt },
        { $set: { consentScope: [...consentScope], consentGrantedAt: now, consentExpiresAt: expiresAt, consentWithdrawnAt: null, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "This link just changed. Refresh and try again.");
      const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "social" },
        action: link.consentWithdrawnAt ? "passport.institution.consent_restored" : "passport.institution.consent_changed",
        target: { type: "institution_student", id: after._id },
        diff: {
          consentScope: { from: effectiveConsentScope(link), to: effectiveConsentScope(after) },
          consentExpiresAt: { from: iso(link.consentExpiresAt), to: iso(after.consentExpiresAt) },
          consentWithdrawnAt: { from: iso(link.consentWithdrawnAt), to: null },
        },
        ip: request.ip,
      });
      return ok(request, manageLinkView(after, cardView(institution), now));
    },
  );

  app.post(
    "/me/passport/institutions/:id/exit",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Self-exit a college (\"I'm out of this college\") without college approval or transferring to another college",
        description:
          "Records the server exit timestamp, immediately stops college access and revenue sharing eligibility, and leaves its college " +
          "community and clubs. Repeated taps are idempotent and preserve the original end timestamp.",
        params: InstitutionParams,
        body: StudentExitBody,
        response: { 200: StudentExitResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      const now = new Date();
      const raw = await db().institutionStudents.findOne(
        { institutionId: institution._id, userId: me, status: { $in: ["active", "ended"] } },
        { sort: { requestedAt: -1 } },
      );
      if (!raw) throw new AppError("NOT_FOUND", "You don't have a student link to this institution.");
      const link = raw.status === "active" ? await ensureLinkFresh(db(), raw, app.log, now) : raw;
      if (link.status === "ended") {
        return ok(request, { alreadyEnded: true, link: manageLinkView(link, cardView(institution), now) });
      }
      const graduated = Boolean(request.body?.graduated);
      const after = await endLink(db(), link, graduated ? "graduated" : "left", app.log, {
        departureKind: graduated ? "alumni" : "former",
        now,
      });
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "social" },
        action: "passport.institution.exited",
        target: { type: "institution_student", id: after._id },
        diff: {
          status: { from: "active", to: "ended" },
          departureKind: { from: null, to: after.departureKind ?? null },
          endReason: { from: null, to: after.endReason },
        },
        ip: request.ip,
      });
      return ok(request, { alreadyEnded: false, link: manageLinkView(after, cardView(institution), now) });
    },
  );

  // Money.

  app.get(
    "/institutions/:id/earnings",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The institution's share of Ruxstar's commission on its students' purchases. Verified representatives only.",
        description:
          "Shares are booked daily as pending and become available when their month closes. Ruxstar pays the available balance to the " +
          "bank account set here; GET .../payouts lists what it paid.",
        params: InstitutionParams,
        response: { 200: EarningsResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      return ok(request, {
        balance: await balancesOf(db(), institution._id),
        sharePercent: institution.sharePercent,
        windowDays: institution.windowDays,
        bank: institution.bank ? { holderName: institution.bank.holderName, last4: institution.bank.last4, ifsc: institution.bank.ifsc } : null,
      });
    },
  );

  app.put(
    "/institutions/:id/bank",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 5),
      schema: {
        tags: ["social"],
        summary: "Set the bank account Ruxstar pays the institution's share to. Verified representatives only.",
        description: "Only the last 4 digits are shown again. Replaces the one set before.",
        params: InstitutionParams,
        body: BankBody,
        response: { 200: EarningsResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const key = app.config.payoutKey;
      if (!key) throw new AppError("PAYOUTS_UNAVAILABLE");
      const { holderName, accountNumber, ifsc } = request.body;
      const bank = { holderName: tidy(holderName), number: seal(accountNumber, key), last4: accountNumber.slice(-4), ifsc, setBy: me, at: new Date() };
      await db().transaction(async (session) => {
        await db().institutions.updateOne({ _id: institution._id }, { $set: { bank, updatedAt: bank.at } }, { session });
        await writeAudit(
          db(),
          {
            actor: actorOf(request),
            scope: { module: "institutions" },
            action: "institution.bank.set",
            target: { type: "institution", id: institution._id },
            diff: { bank: { from: institution.bank ? `••${institution.bank.last4}` : null, to: `••${bank.last4}` } },
            ip: request.ip,
          },
          session,
        );
      });
      return ok(request, {
        balance: await balancesOf(db(), institution._id),
        sharePercent: institution.sharePercent,
        windowDays: institution.windowDays,
        bank: { holderName: bank.holderName, last4: bank.last4, ifsc },
      });
    },
  );

  app.get(
    "/institutions/:id/statements",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The institution's monthly statements, newest first. Verified representatives only.",
        params: InstitutionParams,
        response: { 200: StatementMonthList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      return page(request, await statementMonths(db(), institution._id), null);
    },
  );

  app.get(
    "/institutions/:id/statements/:month",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "One month's shares and clawbacks. Verified representatives only.",
        description: "Each line says where the student bought and the commission it came from; students are not named.",
        params: InstitutionMonthParams,
        response: { 200: Statement, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      return ok(request, await statementOf(db(), institution._id, request.params.month, false));
    },
  );

  app.get(
    "/institutions/:id/payouts",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "What Ruxstar has paid the institution, newest first. Verified representatives only.",
        params: InstitutionParams,
        querystring: Page,
        response: { 200: PaidOutList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const { items, nextCursor } = await findPage(db().institutionPayouts, {
        filter: { institutionId: institution._id },
        sortField: "paidAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(
        request,
        items.map((p) => ({ id: p._id.toHexString(), amount: p.amount, utr: p.utr, paidAt: p.paidAt.toISOString() })),
        nextCursor,
      );
    },
  );
};

export default institutions;
