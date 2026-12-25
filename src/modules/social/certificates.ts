import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type Filter } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import {
  stamp,
  type CertificateDoc,
  type CertificateIssuerDoc,
  type CertificateMarks,
  type CertificateVersionDoc,
  type CertificateVersionSnapshot,
  type CollegeRecordKind,
  type Database,
  type PassportAttachment,
  type PassportFileDoc,
  type PostPhoto,
} from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyInstitution, notifyRecordIssuedOnce } from "../notifications/notify.js";
import { countPages, sniff } from "../pod/orders.js";
import {
  COLLEGE_RECORD_KINDS,
  CertificateBulkBody,
  CertificateBulkIssueResult,
  CertificateBulkPreviewResult,
  CertificateCheck,
  CertificateCorrect,
  CertificateFileQuery,
  CertificateIssue,
  CertificateParams,
  CertificatePdfUploadResult,
  CertificatePreviewResult,
  CertificateQuery,
  IssuerCreate,
  IssuerList,
  IssuerParams,
  IssuerPatch,
  IssuerResult,
  MyCertificateList,
  MyCertificateParams,
  MyCertificateResult,
  RepCertificateList,
  RepCertificateResult,
  RevokeBody,
  VerifyParams,
  VisibilityBody,
  type CertificateCard,
} from "./college-contracts.js";
import { Page } from "./contracts.js";
import { claimPhotos, institutionOf, peopleOf, photosNotIn, photoView, releasePhotos, requireRep } from "./institution-access.js";
import { InstitutionParams } from "./institution-contracts.js";
import { claimPassportFile, cleanFileName, PASSPORT_FILE_MAX_BYTES, safeDispositionName } from "./passport.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
const idOf = (hex: string) => new ObjectId(hex);
const tidy = (text: string | undefined | null) => (text ?? "").trim();
const orNull = (text: string | undefined | null) => tidy(text) || null;
const IST_MS = 330 * 60_000;
/** Crockford's base 32: no I, L, O or U, so an ID read aloud or typed is not mistaken. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const VALID_KINDS = new Set<string>(COLLEGE_RECORD_KINDS);
const DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

/** Like RX-7K2M-9QHD-W4TP: 60 random bits. */
const credentialId = () => {
  const chars = [...randomBytes(12)].map((b) => ALPHABET[b % 32]).join("");
  return `RX-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
};

export const recordKindOf = (doc: Pick<CertificateDoc, "kind">): CollegeRecordKind => doc.kind ?? "certificate";

const KIND_LABELS: Record<CollegeRecordKind, string> = {
  certificate: "certificate",
  marksheet: "marksheet",
  achievement: "achievement",
  academic_review: "academic review",
};

const issuerView = (i: CertificateIssuerDoc) => ({ id: i._id.toHexString(), name: i.name, logo: photoView(i.logo), createdAt: i.createdAt.toISOString() });

function normalizeMarks(
  input:
    | {
        score: string;
        maxScore?: string | null | undefined;
        grade?: string | null | undefined;
        percentage?: number | null | undefined;
        subjects?: { name: string; score: string; maxScore?: string | null | undefined; grade?: string | null | undefined }[] | undefined;
      }
    | null
    | undefined,
): CertificateMarks | null {
  if (!input) return null;
  return {
    score: tidy(input.score),
    maxScore: orNull(input.maxScore),
    grade: orNull(input.grade),
    percentage: input.percentage ?? null,
    subjects: (input.subjects ?? []).map((s) => ({
      name: tidy(s.name),
      score: tidy(s.score),
      maxScore: orNull(s.maxScore),
      grade: orNull(s.grade),
    })),
  };
}

export function snapshotOf(doc: Pick<CertificateDoc, "kind" | "title" | "description" | "issuedOn" | "period" | "eventOrCourse" | "marks" | "feedback" | "file" | "pdf">): CertificateVersionSnapshot {
  return {
    kind: recordKindOf(doc),
    title: doc.title,
    description: doc.description,
    issuedOn: doc.issuedOn,
    period: doc.period ?? null,
    eventOrCourse: doc.eventOrCourse ?? null,
    marks: doc.marks ?? null,
    feedback: doc.feedback ?? null,
    hasPhoto: doc.file !== null,
    hasPdf: (doc.pdf ?? null) !== null,
  };
}

export function pdfView(pdf: PassportAttachment | null | undefined) {
  return pdf ? { name: pdf.name, contentType: "application/pdf" as const, bytes: pdf.bytes } : null;
}

/** Student-safe and rep-safe version history for a batch of records (synthesizing v1 for legacy records). */
export async function recordVersionsOf(db: Database, rows: CertificateDoc[]) {
  const actorIds: ObjectId[] = [];
  for (const r of rows) {
    if (r.versions?.length) {
      for (const v of r.versions) actorIds.push(v.actorId);
    } else {
      actorIds.push(r.issuedBy);
      if (r.revokedBy) actorIds.push(r.revokedBy);
    }
  }
  const person = await peopleOf(db, actorIds);
  return rows.map((r) => {
    const entries: CertificateVersionDoc[] =
      r.versions && r.versions.length > 0
        ? r.versions
        : [
            { version: 1, action: "issued", reason: null, actorId: r.issuedBy, at: r.createdAt, snapshot: snapshotOf(r) },
            ...(r.status === "revoked" && r.revokedAt
              ? [{ version: 2, action: "revoked" as const, reason: r.revokeReason, actorId: r.revokedBy ?? r.issuedBy, at: r.revokedAt, snapshot: snapshotOf(r) }]
              : []),
          ];
    return entries.map((v) => ({
      version: v.version,
      action: v.action,
      reason: v.reason,
      actor: person(v.actorId),
      at: v.at.toISOString(),
      snapshot: v.snapshot,
    }));
  });
}

function isPastOrTodayDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const today = new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
  const real = new Date(`${value}T00:00:00Z`);
  return value <= today && !Number.isNaN(real.getTime()) && real.toISOString().slice(0, 10) === value;
}

function checkIssuedOn(value: string, path = "body/issuedOn") {
  if (!isPastOrTodayDate(value)) {
    throw new AppError("VALIDATION_FAILED", "Use a real date, today or before.", [{ path, message: "Not a past date" }]);
  }
}

function buildDedupKey(parts: {
  issuerId: ObjectId;
  userId: ObjectId;
  kind: CollegeRecordKind;
  title: string;
  issuedOn: string;
  period: string | null;
  eventOrCourse: string | null;
  clientRef?: string | null;
}): string {
  if (parts.clientRef) return `ref:${parts.clientRef.trim()}`;
  const raw = [
    parts.issuerId.toHexString(),
    parts.userId.toHexString(),
    parts.kind,
    parts.title.trim().toLowerCase(),
    parts.issuedOn,
    (parts.period ?? "").trim().toLowerCase(),
    (parts.eventOrCourse ?? "").trim().toLowerCase(),
  ].join("|");
  return `auto:${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

/** Certificates as anyone may see them (strictly public fields: never marks, feedback, internalNotes, or private PDF). */
export async function certificateCards(db: Database, rows: CertificateDoc[]): Promise<CertificateCard[]> {
  const issuers = rows.length ? await db.certificateIssuers.find({ _id: { $in: rows.map((r) => r.issuerId) } }, { projection: { logo: 1 } }).toArray() : [];
  return rows.map((r) => ({
    id: r._id.toHexString(),
    credentialId: r.credentialId,
    kind: recordKindOf(r),
    title: r.title,
    description: r.description,
    issuedOn: r.issuedOn,
    file: photoView(r.file),
    issuer: { id: r.issuerId.toHexString(), name: r.issuerName, logo: photoView(issuers.find((i) => i._id.equals(r.issuerId))?.logo ?? null) },
    college: { id: r.institutionId.toHexString(), name: r.institutionName },
  }));
}

/** The certificates someone shows on their public profile, newest first. Revoked ones are never shown. */
export async function shownCertificates(db: Database, userId: ObjectId) {
  const rows = await db.certificates.find({ userId, status: "valid", shown: true }).sort({ issuedOn: -1, _id: -1 }).limit(50).toArray();
  return certificateCards(db, rows);
}

/** Someone's position as a campus ambassador, for their profile. */
export async function profileAmbassador(db: Database, userId: ObjectId) {
  const held = await db.ambassadors.findOne({ userId, status: "approved" }, { projection: { institutionId: 1, position: 1 } });
  const institution = held ? await db.institutions.findOne({ _id: held.institutionId }, { projection: { name: 1, communityId: 1 } }) : null;
  return held && institution ? { position: held.position, college: { id: institution._id.toHexString(), name: institution.name, communityId: institution.communityId?.toHexString() ?? null } } : null;
}

/**
 * Institution-verified records (certificates, marksheets, achievements and academic reviews): an institution's verified
 * representatives manage issuers, upload private PDFs, preview, issue singly or in bulk, correct with audited version
 * history, and revoke. Students choose which certificates to show on their public profile; anyone checks a credential ID
 * with minimal disclosure.
 */
const certificates: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  if (!app.hasContentTypeParser("application/pdf")) {
    app.addContentTypeParser("application/pdf", { parseAs: "buffer", bodyLimit: PASSPORT_FILE_MAX_BYTES }, (_request, body, done) => done(null, body));
  }

  async function repViews(rows: CertificateDoc[]) {
    const [cards, person, versionLists] = await Promise.all([
      certificateCards(db(), rows),
      peopleOf(db(), rows.map((r) => r.userId)),
      recordVersionsOf(db(), rows),
    ]);
    return rows.map((r, i) => ({
      ...cards[i]!,
      student: person(r.userId),
      period: r.period ?? null,
      eventOrCourse: r.eventOrCourse ?? null,
      marks: r.marks ?? null,
      feedback: r.feedback ?? null,
      internalNotes: r.internalNotes ?? null,
      pdf: pdfView(r.pdf),
      shown: r.shown,
      status: r.status,
      version: r.version ?? versionLists[i]!.length,
      versions: versionLists[i]!,
      deliveryStatus: "delivered" as const,
      revokedAt: r.revokedAt?.toISOString() ?? null,
      revokeReason: r.revokeReason,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  const mine = async (rows: CertificateDoc[]) => (await certificateCards(db(), rows)).map((card, i) => ({ ...card, shown: rows[i]!.shown }));

  async function removeStoredPdf(key: string) {
    await app.printFiles.remove(key);
    await db().passportFiles.deleteOne({ key });
  }

  // Issuers.

  app.get(
    "/institutions/:id/certificate-issuers",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Who issues the institution's records, by name. Verified representatives only.",
        params: InstitutionParams,
        response: { 200: IssuerList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const rows = await db().certificateIssuers.find({ institutionId: institution._id }).sort({ nameKey: 1 }).limit(100).toArray();
      return page(request, rows.map(issuerView), null);
    },
  );

  const nameTaken = () => new AppError("CONFLICT", "The institution already has an issuer with that name.");

  app.post(
    "/institutions/:id/certificate-issuers",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 20),
      schema: {
        tags: ["social"],
        summary: "Add an issuer of records, like a department or a club. Verified representatives only.",
        description: "The logo is a photo uploaded with POST /social/media. Names are unique in the institution.",
        params: InstitutionParams,
        body: IssuerCreate,
        response: { 201: IssuerResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const name = request.body.name.trim();
      const doc: CertificateIssuerDoc = { _id: new ObjectId(), institutionId: institution._id, name, nameKey: name.toLowerCase(), logo: null, createdBy: me, ...stamp() };
      try {
        doc.logo = (await claimPhotos(db(), me, request.body.logoId ? [request.body.logoId] : [], doc._id, "body/logoId"))[0] ?? null;
        await db().certificateIssuers.insertOne(doc);
      } catch (err) {
        await releasePhotos(db(), [doc._id]);
        if (err instanceof MongoServerError && err.code === 11000) throw nameTaken();
        throw err;
      }
      return reply.status(201).send(ok(request, issuerView(doc)));
    },
  );

  app.patch(
    "/institutions/:id/certificate-issuers/:issuerId",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Rename an issuer or change its logo. Verified representatives only.",
        description: "Records already issued keep the name they were issued under.",
        params: IssuerParams,
        body: IssuerPatch,
        response: { 200: IssuerResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const issuer = await db().certificateIssuers.findOne({ _id: idOf(request.params.issuerId), institutionId: institution._id });
      if (!issuer) throw new AppError("NOT_FOUND", "That issuer isn't here.");
      const set: Partial<CertificateIssuerDoc> = { updatedAt: new Date() };
      if (request.body.name !== undefined) Object.assign(set, { name: request.body.name.trim(), nameKey: request.body.name.trim().toLowerCase() });
      let claimed: PostPhoto[] = [];
      let after: CertificateIssuerDoc | null;
      try {
        if (request.body.logoId !== undefined) {
          claimed = request.body.logoId ? await claimPhotos(db(), me, [request.body.logoId], issuer._id, "body/logoId") : [];
          set.logo = claimed[0] ?? null;
        }
        after = await db().certificateIssuers.findOneAndUpdate({ _id: issuer._id }, { $set: set }, { returnDocument: "after" });
      } catch (err) {
        await releasePhotos(db(), [issuer._id], photosNotIn(claimed, [issuer.logo]));
        if (err instanceof MongoServerError && err.code === 11000) throw nameTaken();
        throw err;
      }
      if (issuer.logo) await releasePhotos(db(), [issuer._id], photosNotIn([issuer.logo], [after!.logo]));
      return ok(request, issuerView(after!));
    },
  );

  // Private PDF uploads for institution records.

  app.post(
    "/institutions/:id/certificates/files",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Upload a private PDF for a college record. Verified representatives only.",
        description:
          "Send the PDF itself with Content-Type application/pdf, up to 15 MB. Optionally pass `X-File-Name`. " +
          "Stored in Ruxstar's private bucket and served only after an access check.",
        consumes: ["application/pdf"],
        params: InstitutionParams,
        response: { 201: CertificatePdfUploadResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const data = request.body;
      if (!Buffer.isBuffer(data) || data.length === 0) throw new AppError("FILE_INVALID", "Upload a valid PDF file.");
      const contentType = sniff(data);
      if (contentType !== "application/pdf") throw new AppError("FILE_INVALID", "Only PDF files are accepted here.");
      await countPages(data, contentType);
      const name = cleanFileName(request.headers["x-file-name"], "pdf");
      const key = `passport-records/${app.config.env}/${institution._id.toHexString()}/${randomUUID()}.pdf`;
      await app.printFiles.save(key, data, "application/pdf", { keep: true });
      const doc: PassportFileDoc = {
        _id: new ObjectId(),
        userId: me,
        institutionId: institution._id,
        ownerId: null,
        ownerKind: null,
        key,
        name,
        contentType: "application/pdf",
        bytes: data.length,
        createdAt: new Date(),
      };
      try {
        await db().passportFiles.insertOne(doc);
      } catch (err) {
        await app.printFiles.remove(key);
        throw err;
      }
      return reply.status(201).send(ok(request, { id: doc._id.toHexString(), name: doc.name, contentType: "application/pdf" as const, bytes: doc.bytes }));
    },
  );

  // Preview a single record before issuing.

  app.post(
    "/institutions/:id/certificates/preview",
    {
      preHandler: requireAuth,
      config: limit(60, 120),
      schema: {
        tags: ["social"],
        summary: "Preview a college record before issuing it to a student's Passport. Verified representatives only.",
        description: "Checks the issuer, student link, dates, attachments and duplicates without creating a record or notifying the student.",
        params: InstitutionParams,
        body: CertificateIssue,
        response: { 200: CertificatePreviewResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const body = request.body;
      const userId = idOf(body.userId);
      const [issuer, link, person, pdfFile] = await Promise.all([
        db().certificateIssuers.findOne({ _id: idOf(body.issuerId), institutionId: institution._id }),
        db().institutionStudents.findOne({ institutionId: institution._id, userId, status: { $in: ["active", "ended"] } }, { projection: { _id: 1 } }),
        peopleOf(db(), [userId]),
        body.pdfFileId
          ? db().passportFiles.findOne({ _id: idOf(body.pdfFileId), userId: me, institutionId: institution._id, ownerId: null })
          : Promise.resolve(null),
      ]);
      if (!issuer) throw new AppError("VALIDATION_FAILED", "Pick one of the institution's issuers.", [{ path: "body/issuerId", message: "Not its issuer" }]);
      if (!link) throw new AppError("VALIDATION_FAILED", "Only the institution's students, now or before, get its records.", [{ path: "body/userId", message: "Not its student" }]);
      checkIssuedOn(body.issuedOn);
      if (body.pdfFileId && !pdfFile) {
        throw new AppError("VALIDATION_FAILED", "That PDF is no longer available. Upload it again.", [{ path: "body/pdfFileId", message: "Unknown or used PDF" }]);
      }
      if (body.fileId) {
        const photo = await db().postMedia.findOne({ _id: idOf(body.fileId), userId: me, postId: null }, { projection: { _id: 1 } });
        if (!photo) throw new AppError("VALIDATION_FAILED", "That photo is no longer available. Upload it again.", [{ path: "body/fileId", message: "Unknown or used photo" }]);
      }
      const kind: CollegeRecordKind = body.kind ?? "certificate";
      const title = tidy(body.title);
      const period = orNull(body.period);
      const eventOrCourse = orNull(body.eventOrCourse);
      const dedupKey = buildDedupKey({ issuerId: issuer._id, userId, kind, title, issuedOn: body.issuedOn, period, eventOrCourse, clientRef: body.clientRef });
      const existing = await db().certificates.findOne({ institutionId: institution._id, dedupKey }, { projection: { _id: 1 } });

      return ok(request, {
        recipient: person(userId),
        issuer: { id: issuer._id.toHexString(), name: issuer.name, logo: photoView(issuer.logo) },
        college: { id: institution._id.toHexString(), name: institution.name },
        studentVisible: {
          kind,
          title,
          description: tidy(body.description),
          issuedOn: body.issuedOn,
          period,
          eventOrCourse,
          marks: normalizeMarks(body.marks),
          feedback: orNull(body.feedback),
          hasPhoto: Boolean(body.fileId),
          hasPdf: Boolean(pdfFile),
          pdfName: pdfFile?.name ?? null,
        },
        internalNotes: orNull(body.internalNotes),
        duplicate: Boolean(existing),
        existingRecordId: existing?._id.toHexString() ?? null,
      });
    },
  );

  // Shared resolver for bulk preview & bulk issue.
  async function evaluateBulkRows(
    institutionId: ObjectId,
    issuerId: ObjectId,
    rows: Static<typeof CertificateBulkBody>["rows"],
  ) {
    // Load all current & former students of this institution once for fast rollNo & userId matching.
    const links = await db()
      .institutionStudents.find({ institutionId, status: { $in: ["active", "ended"] } }, { projection: { userId: 1, rollNo: 1 } })
      .toArray();
    const linkedUsers = new Set(links.map((l) => l.userId.toHexString()));
    const byRoll = new Map<string, Set<string>>();
    for (const l of links) {
      const key = l.rollNo?.trim().toUpperCase();
      if (!key) continue;
      const set = byRoll.get(key) ?? new Set<string>();
      set.add(l.userId.toHexString());
      byRoll.set(key, set);
    }

    const candidateUserIds = new Set<string>();
    const parsed = rows.map((row, rowIndex) => {
      const errors: string[] = [];
      const rawKind = row.kind?.trim() || "certificate";
      const kind: CollegeRecordKind | null = VALID_KINDS.has(rawKind) ? (rawKind as CollegeRecordKind) : null;
      if (!kind) errors.push("kind must be certificate, marksheet, achievement or academic_review");

      const title = tidy(row.title);
      if (title.length < 3 || title.length > 120) errors.push("title must be 3 to 120 characters");

      const issuedOn = tidy(row.issuedOn);
      if (!isPastOrTodayDate(issuedOn)) errors.push("issuedOn must be a valid YYYY-MM-DD date, today or before");

      const period = orNull(row.period);
      if (period && period.length > 80) errors.push("period must be at most 80 characters");

      const eventOrCourse = orNull(row.eventOrCourse);
      if (eventOrCourse && eventOrCourse.length > 120) errors.push("eventOrCourse must be at most 120 characters");

      const description = tidy(row.description);
      if (description.length > 1000) errors.push("description must be at most 1000 characters");

      const rawUserId = tidy(row.userId);
      const rawRollNo = tidy(row.rollNo);
      if (!rawUserId && !rawRollNo) errors.push("Provide userId or rollNo");
      if (rawUserId && !OBJECT_ID_PATTERN.test(rawUserId)) errors.push("userId must be a valid 24-character ID");

      let resolvedUserId: ObjectId | null = null;
      let matchState: "matched" | "unmatched" | "ambiguous" = "matched";

      if (errors.length === 0) {
        if (rawUserId) {
          if (linkedUsers.has(rawUserId.toLowerCase())) {
            resolvedUserId = new ObjectId(rawUserId);
            candidateUserIds.add(resolvedUserId.toHexString());
          } else {
            matchState = "unmatched";
          }
        } else {
          const hits = [...(byRoll.get(rawRollNo.toUpperCase()) ?? [])];
          if (hits.length === 0) matchState = "unmatched";
          else if (hits.length > 1) matchState = "ambiguous";
          else {
            resolvedUserId = new ObjectId(hits[0]!);
            candidateUserIds.add(resolvedUserId.toHexString());
          }
        }
      }

      const dedupKey =
        resolvedUserId && kind && errors.length === 0
          ? buildDedupKey({
              issuerId,
              userId: resolvedUserId,
              kind,
              title,
              issuedOn,
              period,
              eventOrCourse,
              clientRef: orNull(row.clientRef),
            })
          : null;

      return {
        rowIndex,
        errors,
        matchState,
        resolvedUserId,
        rollNo: rawRollNo || null,
        kind,
        title: title || null,
        description,
        issuedOn,
        period,
        eventOrCourse,
        marks: normalizeMarks(row.marks),
        feedback: orNull(row.feedback),
        internalNotes: orNull(row.internalNotes),
        dedupKey,
      };
    });

    const dedupKeys = [...new Set(parsed.flatMap((p) => (p.dedupKey ? [p.dedupKey] : [])))];
    const [existingDocs, person] = await Promise.all([
      dedupKeys.length
        ? db().certificates.find({ institutionId, dedupKey: { $in: dedupKeys } }, { projection: { _id: 1, dedupKey: 1, credentialId: 1 } }).toArray()
        : Promise.resolve([]),
      peopleOf(db(), [...candidateUserIds].map((id) => new ObjectId(id))),
    ]);
    const existingByKey = new Map<string, { _id: ObjectId; dedupKey: string; credentialId: string }>(
      existingDocs.map((d) => [d.dedupKey!, { _id: d._id, dedupKey: d.dedupKey!, credentialId: d.credentialId }]),
    );
    return { parsed, existingByKey, person };
  }

  // Bulk preview.

  app.post(
    "/institutions/:id/certificates/bulk-preview",
    {
      preHandler: requireAuth,
      config: limit(60, 30),
      schema: {
        tags: ["social"],
        summary: "Preview a bulk issue of college records, reporting matches, row errors, unmatched students and duplicates. Verified representatives only.",
        params: InstitutionParams,
        body: CertificateBulkBody,
        response: { 200: CertificateBulkPreviewResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const issuer = await db().certificateIssuers.findOne({ _id: idOf(request.body.issuerId), institutionId: institution._id });
      if (!issuer) throw new AppError("VALIDATION_FAILED", "Pick one of the institution's issuers.", [{ path: "body/issuerId", message: "Not its issuer" }]);

      const { parsed, existingByKey, person } = await evaluateBulkRows(institution._id, issuer._id, request.body.rows);
      const seenInBatch = new Set<string>();
      const summary = { total: parsed.length, ready: 0, duplicates: 0, unmatched: 0, ambiguous: 0, errors: 0 };

      const rows = parsed.map((p) => {
        if (p.errors.length > 0) {
          summary.errors++;
          return { rowIndex: p.rowIndex, status: "error" as const, student: null, rollNo: p.rollNo, title: p.title, kind: p.kind, errors: p.errors, existingRecordId: null };
        }
        if (p.matchState === "unmatched") {
          summary.unmatched++;
          return { rowIndex: p.rowIndex, status: "unmatched" as const, student: null, rollNo: p.rollNo, title: p.title, kind: p.kind, errors: ["Student not matched to this institution"], existingRecordId: null };
        }
        if (p.matchState === "ambiguous") {
          summary.ambiguous++;
          return { rowIndex: p.rowIndex, status: "ambiguous" as const, student: null, rollNo: p.rollNo, title: p.title, kind: p.kind, errors: ["Multiple students share this roll number; pass userId instead"], existingRecordId: null };
        }
        const existing = p.dedupKey ? existingByKey.get(p.dedupKey) : undefined;
        if (existing || (p.dedupKey && seenInBatch.has(p.dedupKey))) {
          summary.duplicates++;
          return {
            rowIndex: p.rowIndex,
            status: "duplicate" as const,
            student: person(p.resolvedUserId!),
            rollNo: p.rollNo,
            title: p.title,
            kind: p.kind,
            errors: [],
            existingRecordId: existing?._id.toHexString() ?? null,
          };
        }
        if (p.dedupKey) seenInBatch.add(p.dedupKey);
        summary.ready++;
        return {
          rowIndex: p.rowIndex,
          status: "ready" as const,
          student: person(p.resolvedUserId!),
          rollNo: p.rollNo,
          title: p.title,
          kind: p.kind,
          errors: [],
          existingRecordId: null,
        };
      });

      return ok(request, {
        issuer: { id: issuer._id.toHexString(), name: issuer.name, logo: photoView(issuer.logo) },
        summary,
        rows,
      });
    },
  );

  // Bulk issue.

  app.post(
    "/institutions/:id/certificates/bulk",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 20),
      schema: {
        tags: ["social"],
        summary: "Issue up to 200 college records in bulk, skipping unmatched students and preventing duplicates on retry. Verified representatives only.",
        params: InstitutionParams,
        body: CertificateBulkBody,
        response: { 200: CertificateBulkIssueResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const issuer = await db().certificateIssuers.findOne({ _id: idOf(request.body.issuerId), institutionId: institution._id });
      if (!issuer) throw new AppError("VALIDATION_FAILED", "Pick one of the institution's issuers.", [{ path: "body/issuerId", message: "Not its issuer" }]);

      const { parsed, existingByKey, person } = await evaluateBulkRows(institution._id, issuer._id, request.body.rows);
      const summary = { total: parsed.length, issued: 0, duplicates: 0, unmatched: 0, ambiguous: 0, errors: 0 };
      const results: Static<typeof CertificateBulkIssueResult>["data"]["rows"] = [];

      for (const p of parsed) {
        if (p.errors.length > 0) {
          summary.errors++;
          results.push({ rowIndex: p.rowIndex, status: "error", recordId: null, credentialId: null, student: null, rollNo: p.rollNo, errors: p.errors });
          continue;
        }
        if (p.matchState === "unmatched") {
          summary.unmatched++;
          results.push({
            rowIndex: p.rowIndex,
            status: "unmatched",
            recordId: null,
            credentialId: null,
            student: null,
            rollNo: p.rollNo,
            errors: ["Student not matched to this institution"],
          });
          continue;
        }
        if (p.matchState === "ambiguous") {
          summary.ambiguous++;
          results.push({
            rowIndex: p.rowIndex,
            status: "ambiguous",
            recordId: null,
            credentialId: null,
            student: null,
            rollNo: p.rollNo,
            errors: ["Multiple students share this roll number; pass userId instead"],
          });
          continue;
        }
        const studentView = person(p.resolvedUserId!);
        const preExisting = p.dedupKey ? existingByKey.get(p.dedupKey) : undefined;
        if (preExisting) {
          summary.duplicates++;
          results.push({
            rowIndex: p.rowIndex,
            status: "duplicate",
            recordId: preExisting._id.toHexString(),
            credentialId: preExisting.credentialId,
            student: studentView,
            rollNo: p.rollNo,
            errors: [],
          });
          continue;
        }

        const now = new Date();
        const doc: CertificateDoc = {
          _id: new ObjectId(),
          credentialId: credentialId(),
          institutionId: institution._id,
          issuerId: issuer._id,
          institutionName: institution.name,
          issuerName: issuer.name,
          userId: p.resolvedUserId!,
          kind: p.kind!,
          title: p.title!,
          description: p.description,
          issuedOn: p.issuedOn,
          period: p.period,
          eventOrCourse: p.eventOrCourse,
          marks: p.marks,
          feedback: p.feedback,
          internalNotes: p.internalNotes,
          file: null,
          pdf: null,
          shown: false,
          status: "valid",
          issuedBy: me,
          revokedBy: null,
          revokedAt: null,
          revokeReason: null,
          version: 1,
          versions: [],
          deliveryStatus: "delivered",
          notifiedAt: null,
          dedupKey: p.dedupKey,
          ...stamp(now),
        };
        doc.versions = [{ version: 1, action: "issued", reason: null, actorId: me, at: now, snapshot: snapshotOf(doc) }];

        let duplicateFound: { _id: ObjectId; credentialId: string } | null = null;
        for (let tries = 1; ; tries++) {
          try {
            await db().certificates.insertOne(doc);
            break;
          } catch (err) {
            if (err instanceof MongoServerError && err.code === 11000) {
              if (Object.hasOwn(err.keyPattern ?? {}, "dedupKey") && p.dedupKey) {
                duplicateFound = await db().certificates.findOne({ institutionId: institution._id, dedupKey: p.dedupKey }, { projection: { _id: 1, credentialId: 1 } });
                break;
              }
              if (tries < 3) {
                doc.credentialId = credentialId();
                continue;
              }
            }
            throw err;
          }
        }

        if (duplicateFound) {
          existingByKey.set(p.dedupKey!, { _id: duplicateFound._id, dedupKey: p.dedupKey!, credentialId: duplicateFound.credentialId });
          summary.duplicates++;
          results.push({
            rowIndex: p.rowIndex,
            status: "duplicate",
            recordId: duplicateFound._id.toHexString(),
            credentialId: duplicateFound.credentialId,
            student: studentView,
            rollNo: p.rollNo,
            errors: [],
          });
          continue;
        }

        if (p.dedupKey) existingByKey.set(p.dedupKey, { _id: doc._id, dedupKey: p.dedupKey, credentialId: doc.credentialId });
        const notified = await notifyRecordIssuedOnce(db(), app.log, {
          actor: me,
          userId: doc.userId,
          recordId: doc._id,
          title: `A ${KIND_LABELS[doc.kind!]} from ${issuer.name}`,
          body: `${institution.name} issued "${doc.title}" to your private Passport.`,
        });
        if (notified) {
          await db().certificates.updateOne({ _id: doc._id }, { $set: { notifiedAt: new Date() } });
        }
        summary.issued++;
        results.push({
          rowIndex: p.rowIndex,
          status: "issued",
          recordId: doc._id.toHexString(),
          credentialId: doc.credentialId,
          student: studentView,
          rollNo: p.rollNo,
          errors: [],
        });
      }

      if (summary.issued > 0) {
        await writeAudit(db(), {
          actor: actorOf(request),
          scope: { module: "institutions" },
          action: "institution.records.bulk_issued",
          target: { type: "institution", id: institution._id },
          diff: { summary: { from: null, to: summary } },
          ip: request.ip,
        });
      }

      return ok(request, { summary, rows: results });
    },
  );

  // Single issue (backwards compatible with existing certificate payload + extended fields).

  app.post(
    "/institutions/:id/certificates",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 120),
      schema: {
        tags: ["social"],
        summary: "Issue a verified record (certificate, marksheet, achievement or academic review) to a student. Verified representatives only.",
        description:
          "From one of its issuers. Supports an optional photo (`fileId` from POST /social/media) and/or a private PDF (`pdfFileId` from " +
          "POST /institutions/:id/certificates/files). `feedback` is private to the student; `internalNotes` stays strictly with the issuing college. " +
          "It gets a public credential ID anyone can check without exposing marks, feedback or notes.",
        params: InstitutionParams,
        body: CertificateIssue,
        response: { 201: RepCertificateResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const body = request.body;
      const userId = idOf(body.userId);
      const [issuer, link] = await Promise.all([
        db().certificateIssuers.findOne({ _id: idOf(body.issuerId), institutionId: institution._id }),
        db().institutionStudents.findOne({ institutionId: institution._id, userId, status: { $in: ["active", "ended"] } }, { projection: { _id: 1 } }),
      ]);
      if (!issuer) throw new AppError("VALIDATION_FAILED", "Pick one of the institution's issuers.", [{ path: "body/issuerId", message: "Not its issuer" }]);
      if (!link) throw new AppError("VALIDATION_FAILED", "Only the institution's students, now or before, get its certificates.", [{ path: "body/userId", message: "Not its student" }]);
      checkIssuedOn(body.issuedOn);

      const kind: CollegeRecordKind = body.kind ?? "certificate";
      const title = tidy(body.title);
      const period = orNull(body.period);
      const eventOrCourse = orNull(body.eventOrCourse);
      const dedupKey = body.clientRef ? buildDedupKey({ issuerId: issuer._id, userId, kind, title, issuedOn: body.issuedOn, period, eventOrCourse, clientRef: body.clientRef }) : null;

      if (dedupKey) {
        const existing = await db().certificates.findOne({ institutionId: institution._id, dedupKey });
        if (existing) return reply.status(201).send(ok(request, (await repViews([existing]))[0]!));
      }

      const now = new Date();
      const doc: CertificateDoc = {
        _id: new ObjectId(),
        credentialId: credentialId(),
        institutionId: institution._id,
        issuerId: issuer._id,
        institutionName: institution.name,
        issuerName: issuer.name,
        userId,
        kind,
        title,
        description: tidy(body.description),
        issuedOn: body.issuedOn,
        period,
        eventOrCourse,
        marks: normalizeMarks(body.marks),
        feedback: orNull(body.feedback),
        internalNotes: orNull(body.internalNotes),
        file: null,
        pdf: null,
        shown: false,
        status: "valid",
        issuedBy: me,
        revokedBy: null,
        revokedAt: null,
        revokeReason: null,
        version: 1,
        versions: [],
        deliveryStatus: "delivered",
        notifiedAt: null,
        ...(dedupKey ? { dedupKey } : {}),
        ...stamp(now),
      };

      try {
        doc.file = (await claimPhotos(db(), me, body.fileId ? [body.fileId] : [], doc._id, "body/fileId"))[0] ?? null;
        if (body.pdfFileId) {
          doc.pdf = await claimPassportFile(db(), {
            fileId: body.pdfFileId,
            userId: me,
            institutionId: institution._id,
            ownerId: doc._id,
            ownerKind: "certificate",
            path: "body/pdfFileId",
          });
        }
        doc.versions = [{ version: 1, action: "issued", reason: null, actorId: me, at: now, snapshot: snapshotOf(doc) }];
        for (let tries = 1; ; tries++) {
          try {
            await db().certificates.insertOne(doc);
            break;
          } catch (err) {
            if (err instanceof MongoServerError && err.code === 11000) {
              if (dedupKey && Object.hasOwn(err.keyPattern ?? {}, "dedupKey")) {
                await releasePhotos(db(), [doc._id]);
                if (doc.pdf) await db().passportFiles.updateOne({ ownerId: doc._id }, { $set: { ownerId: null, ownerKind: null } });
                const existing = await db().certificates.findOne({ institutionId: institution._id, dedupKey });
                if (existing) return reply.status(201).send(ok(request, (await repViews([existing]))[0]!));
              }
              if (tries < 3) {
                doc.credentialId = credentialId();
                continue;
              }
            }
            throw err;
          }
        }
      } catch (err) {
        await releasePhotos(db(), [doc._id]);
        if (doc.pdf) await db().passportFiles.updateOne({ ownerId: doc._id }, { $set: { ownerId: null, ownerKind: null } });
        throw err;
      }

      const notified = await notifyRecordIssuedOnce(db(), app.log, {
        actor: me,
        userId,
        recordId: doc._id,
        title: `A ${KIND_LABELS[kind]} from ${issuer.name}`,
        body: `${institution.name} gave you "${doc.title}". Open your Passport to view it.`,
      });
      if (notified) {
        await db().certificates.updateOne({ _id: doc._id }, { $set: { notifiedAt: new Date() } });
      }
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.record.issued",
        target: { type: "certificate", id: doc._id },
        diff: { kind: { from: null, to: kind }, credentialId: { from: null, to: doc.credentialId } },
        ip: request.ip,
      });
      return reply.status(201).send(ok(request, (await repViews([doc]))[0]!));
    },
  );

  // List & read institution's issued records.

  app.get(
    "/institutions/:id/certificates",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Records the institution issued, newest first, for one student or all. Verified representatives only.",
        params: InstitutionParams,
        querystring: CertificateQuery,
        response: { 200: RepCertificateList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const { userId, kind, status, cursor, limit: size } = request.query;
      const filter: Filter<CertificateDoc> = {
        institutionId: institution._id,
        ...(userId ? { userId: idOf(userId) } : {}),
        ...(status ? { status } : {}),
        ...(kind === "certificate"
          ? { $or: [{ kind: "certificate" }, { kind: { $exists: false } }] }
          : kind
            ? { kind }
            : {}),
      };
      const { items, nextCursor } = await findPage(db().certificates, {
        filter,
        sortField: "createdAt",
        cursor,
        limit: size,
      });
      return page(request, await repViews(items), nextCursor);
    },
  );

  app.get(
    "/institutions/:id/certificates/:certificateId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read one record issued by this institution, with full version history and internal notes. Issuing college representatives only.",
        params: CertificateParams,
        response: { 200: RepCertificateResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const found = await db().certificates.findOne({ _id: idOf(request.params.certificateId), institutionId: institution._id });
      if (!found) throw new AppError("NOT_FOUND", "That record isn't here.");
      return ok(request, (await repViews([found]))[0]!);
    },
  );

  // Private PDF serving for the issuing institution's verified reps only.

  app.get(
    "/institutions/:id/certificates/:certificateId/file",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read the private PDF attached to a record this institution issued. Issuing college representatives only.",
        params: CertificateParams,
        querystring: CertificateFileQuery,
        response: { ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const found = await db().certificates.findOne({ _id: idOf(request.params.certificateId), institutionId: institution._id });
      if (!found?.pdf) throw new AppError("NOT_FOUND", "No PDF is attached to this record.");
      const data = await app.printFiles.read(found.pdf.key).catch(() => null);
      if (!data) throw new AppError("NOT_FOUND", "PDF not found.");
      const disposition = request.query.download === "1" ? "attachment" : "inline";
      return reply
        .headers({
          "Content-Type": "application/pdf",
          "Content-Disposition": `${disposition}; filename="${safeDispositionName(found.pdf.name)}"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        })
        .send(data);
    },
  );

  // Correct a record (issuing institution only, keeping audited version history).

  app.patch(
    "/institutions/:id/certificates/:certificateId",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Correct a record this institution issued, keeping full version history. Issuing college verified representatives only.",
        description: "Requires a reason. Revoked records cannot be corrected; issue a new record instead.",
        params: CertificateParams,
        body: CertificateCorrect,
        response: { 200: RepCertificateResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me);
      const found = await db().certificates.findOne({ _id: idOf(request.params.certificateId), institutionId: institution._id });
      if (!found) throw new AppError("NOT_FOUND", "That record isn't here.");
      if (found.status !== "valid") throw new AppError("CONFLICT", "Revoked records cannot be corrected.");

      const body = request.body;
      if (body.issuedOn !== undefined) checkIssuedOn(body.issuedOn);
      const reason = tidy(body.reason);
      const now = new Date();

      const nextKind = body.kind ?? recordKindOf(found);
      const nextTitle = body.title !== undefined ? tidy(body.title) : found.title;
      const nextDescription = body.description !== undefined ? tidy(body.description) : found.description;
      const nextIssuedOn = body.issuedOn ?? found.issuedOn;
      const nextPeriod = body.period !== undefined ? orNull(body.period) : (found.period ?? null);
      const nextEventOrCourse = body.eventOrCourse !== undefined ? orNull(body.eventOrCourse) : (found.eventOrCourse ?? null);
      const nextMarks = body.marks !== undefined ? normalizeMarks(body.marks) : (found.marks ?? null);
      const nextFeedback = body.feedback !== undefined ? orNull(body.feedback) : (found.feedback ?? null);
      const nextInternalNotes = body.internalNotes !== undefined ? orNull(body.internalNotes) : (found.internalNotes ?? null);

      let nextFile: PostPhoto | null = found.file;
      let claimedPhoto: PostPhoto[] = [];
      let nextPdf: PassportAttachment | null = found.pdf ?? null;
      let replacedPdfKey: string | null = null;
      let claimedPdfKey: string | null = null;

      try {
        if (body.fileId !== undefined) {
          claimedPhoto = body.fileId ? await claimPhotos(db(), me, [body.fileId], found._id, "body/fileId") : [];
          nextFile = claimedPhoto[0] ?? null;
        }
        if (body.pdfFileId !== undefined) {
          if (body.pdfFileId === null) {
            if (found.pdf) replacedPdfKey = found.pdf.key;
            nextPdf = null;
          } else {
            const claimed = await claimPassportFile(db(), {
              fileId: body.pdfFileId,
              userId: me,
              institutionId: institution._id,
              ownerId: found._id,
              ownerKind: "certificate",
              path: "body/pdfFileId",
            });
            if (found.pdf && found.pdf.key !== claimed.key) {
              replacedPdfKey = found.pdf.key;
              claimedPdfKey = claimed.key;
            }
            nextPdf = claimed;
          }
        }

        const existingVersions: CertificateVersionDoc[] =
          found.versions && found.versions.length > 0
            ? found.versions
            : [{ version: 1, action: "issued", reason: null, actorId: found.issuedBy, at: found.createdAt, snapshot: snapshotOf(found) }];
        const nextVersion = Math.max(found.version ?? 1, existingVersions.length) + 1;
        const nextSnapshot = snapshotOf({
          kind: nextKind,
          title: nextTitle,
          description: nextDescription,
          issuedOn: nextIssuedOn,
          period: nextPeriod,
          eventOrCourse: nextEventOrCourse,
          marks: nextMarks,
          feedback: nextFeedback,
          file: nextFile,
          pdf: nextPdf,
        });
        const newEntry: CertificateVersionDoc = { version: nextVersion, action: "corrected", reason, actorId: me, at: now, snapshot: nextSnapshot };
        const updatedVersions = [...existingVersions, newEntry];

        const after = await db().certificates.findOneAndUpdate(
          { _id: found._id, institutionId: institution._id, status: "valid" },
          {
            $set: {
              kind: nextKind,
              title: nextTitle,
              description: nextDescription,
              issuedOn: nextIssuedOn,
              period: nextPeriod,
              eventOrCourse: nextEventOrCourse,
              marks: nextMarks,
              feedback: nextFeedback,
              internalNotes: nextInternalNotes,
              file: nextFile,
              pdf: nextPdf,
              version: nextVersion,
              versions: updatedVersions,
              updatedAt: now,
            },
          },
          { returnDocument: "after" },
        );
        if (!after) throw new AppError("CONFLICT", "This record changed while you were editing it. Refresh and try again.");

        if (found.file) await releasePhotos(db(), [found._id], photosNotIn([found.file], [after.file]));
        if (replacedPdfKey) await removeStoredPdf(replacedPdfKey);

        await writeAudit(db(), {
          actor: actorOf(request),
          scope: { module: "institutions" },
          action: "institution.record.corrected",
          target: { type: "certificate", id: found._id },
          diff: { version: { from: found.version ?? 1, to: nextVersion }, reason: { from: null, to: reason } },
          ip: request.ip,
        });
        await notifyInstitution(db(), app.log, {
          actor: me,
          type: "institution.certificate_corrected",
          title: `${institution.name} updated a record`,
          body: `"${after.title}" was corrected (v${nextVersion}): ${reason}`,
          to: [{ userId: found.userId, link: { screen: "certificates", id: found._id.toHexString() } }],
        });
        return ok(request, (await repViews([after]))[0]!);
      } catch (err) {
        if (claimedPhoto.length) await releasePhotos(db(), [found._id], photosNotIn(claimedPhoto, [found.file]));
        if (claimedPdfKey) await db().passportFiles.updateOne({ key: claimedPdfKey, ownerId: found._id }, { $set: { ownerId: null, ownerKind: null } });
        throw err;
      }
    },
  );

  // Revoke a record (issuing institution only, keeping audited version history and notifying student).

  app.post(
    "/institutions/:id/certificates/:certificateId/revoke",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Revoke a record this institution issued. Issuing college verified representatives only.",
        description: "It leaves the student's public profile and checks of its credential ID say it was revoked. History is preserved; it can't be undone.",
        params: CertificateParams,
        body: RevokeBody,
        response: { 200: RepCertificateResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, me, { verifiedOnly: false });
      const found = await db().certificates.findOne({ _id: idOf(request.params.certificateId), institutionId: institution._id });
      if (!found) throw new AppError("NOT_FOUND", "That certificate isn't here.");
      const now = new Date();
      const reason = request.body.reason.trim();
      const existingVersions: CertificateVersionDoc[] =
        found.versions && found.versions.length > 0
          ? found.versions
          : [{ version: 1, action: "issued", reason: null, actorId: found.issuedBy, at: found.createdAt, snapshot: snapshotOf(found) }];
      const nextVersion = Math.max(found.version ?? 1, existingVersions.length) + 1;
      const updatedVersions: CertificateVersionDoc[] = [
        ...existingVersions,
        { version: nextVersion, action: "revoked", reason, actorId: me, at: now, snapshot: snapshotOf(found) },
      ];
      const after = await db().certificates.findOneAndUpdate(
        { _id: found._id, institutionId: institution._id, status: "valid" },
        {
          $set: {
            status: "revoked",
            shown: false,
            revokedBy: me,
            revokedAt: now,
            revokeReason: reason,
            version: nextVersion,
            versions: updatedVersions,
            updatedAt: now,
          },
        },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "It was already revoked.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.record.revoked",
        target: { type: "certificate", id: found._id },
        diff: { status: { from: "valid", to: "revoked" }, reason: { from: null, to: reason } },
        ip: request.ip,
      });
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.certificate_revoked",
        title: `${institution.name} revoked a record`,
        body: `"${after.title}" was revoked: ${reason}`,
        to: [{ userId: found.userId, link: { screen: "certificates", id: found._id.toHexString() } }],
      });
      return ok(request, (await repViews([after]))[0]!);
    },
  );

  // The student's education board (existing endpoints kept intact for backwards compatibility).

  app.get(
    "/me/certificates",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your certificates, for your education board, newest first",
        description: "Shown or not on your public profile; revoked ones are left out.",
        querystring: Page,
        response: { 200: MyCertificateList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { cursor, limit: size } = request.query;
      const { items, nextCursor } = await findPage(db().certificates, {
        filter: { userId: request.auth!.userId, status: "valid" },
        sortField: "createdAt",
        cursor,
        limit: size,
      });
      return page(request, await mine(items), nextCursor);
    },
  );

  app.patch(
    "/me/certificates/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Show one of your certificates on your public profile, or hide it",
        params: MyCertificateParams,
        body: VisibilityBody,
        response: { 200: MyCertificateResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const after = await db().certificates.findOneAndUpdate(
        { _id: idOf(request.params.id), userId: request.auth!.userId, status: "valid" },
        { $set: { shown: request.body.shown, updatedAt: new Date() } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("NOT_FOUND", "That certificate isn't on your board.");
      return ok(request, (await mine([after]))[0]!);
    },
  );

  // Public credential verification: minimal disclosure — NEVER exposes marks, feedback, internalNotes or private PDF.

  app.get(
    "/certificates/verify/:credentialId",
    {
      config: limit(1, 60),
      schema: {
        tags: ["social"],
        summary: "Check a college record by its credential ID",
        description: "No sign-in needed. Confirms issuer, recipient, date, version and live status without exposing marks, feedback, notes or private PDFs.",
        params: VerifyParams,
        response: { 200: CertificateCheck, ...Errors },
      },
    },
    async (request) => {
      const found = await db().certificates.findOne({ credentialId: request.params.credentialId.toUpperCase() });
      if (!found) throw new AppError("NOT_FOUND", "No certificate has that credential ID.");
      const [[card], user] = await Promise.all([
        certificateCards(db(), [found]),
        db().users.findOne({ _id: found.userId, status: { $ne: "deleted" } }, { projection: { name: 1, username: 1 } }),
      ]);
      return ok(request, {
        credentialId: found.credentialId,
        kind: recordKindOf(found),
        status: found.status,
        version: found.version ?? (found.versions?.length || 1),
        title: found.title,
        description: found.description,
        student: { name: user?.name || "Deleted account", username: user?.username ?? null },
        college: card!.college,
        issuer: { name: card!.issuer.name, logo: card!.issuer.logo },
        issuedOn: found.issuedOn,
        revokedAt: found.revokedAt?.toISOString() ?? null,
      });
    },
  );
};

export default certificates;
