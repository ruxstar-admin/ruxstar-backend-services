import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import {
  stamp,
  type CertificateDoc,
  type CollegeRecordKind,
  type Database,
  type PassportAttachment,
  type PassportEntryDoc,
  type PassportFileDoc,
  type PassportSection as DbPassportSection,
} from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { countPages, sniff } from "../pod/orders.js";
import { certificateCards, pdfView, recordKindOf, recordVersionsOf, shownCertificates } from "./certificates.js";
import { Done, UserParams } from "./contracts.js";
import {
  PASSPORT_SECTIONS,
  PassportEntryCreate,
  PassportEntryList,
  PassportEntryParams,
  PassportEntryPatch,
  PassportEntryQuery,
  PassportEntryResult,
  PassportFileQuery,
  PassportFileUploadResult,
  PassportOverviewResult,
  PassportPrivacyPatch,
  PassportPrivacyResult,
  PassportRecordQuery,
  PassportTimelineList,
  PassportTimelineQuery,
  PassportVerifiedRecordList,
  PassportVerifiedRecordResult,
  PublicPassportResult,
  type PassportEntry,
  type PassportTimelineItem,
  type PassportVerifiedRecord,
} from "./passport-contracts.js";
import { blockBetween } from "./relations.js";
import { signedInIfPossible } from "./shared.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
const idOf = (hex: string) => new ObjectId(hex);
const tidy = (text: string | undefined | null) => (text ?? "").trim();
const orNull = (text: string | undefined | null) => tidy(text) || null;

export const PASSPORT_FILE_MAX_BYTES = 15 * 1024 * 1024;
const EXTENSION: Record<PassportAttachment["contentType"], string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

/** Validates a YYYY-MM-DD calendar date (rejecting e.g. 2026-02-30). */
export function checkCalendarDate(value: string, path: string): string {
  const real = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== value) {
    throw new AppError("VALIDATION_FAILED", "Use a real calendar date.", [{ path, message: "Invalid calendar date" }]);
  }
  return value;
}

/** Validates entry date combinations: real dates, endDate >= startDate, and no endDate when ongoing. */
function checkDateRange(startDate: string | null, endDate: string | null, ongoing: boolean) {
  if (startDate) checkCalendarDate(startDate, "body/startDate");
  if (endDate) checkCalendarDate(endDate, "body/endDate");
  if (ongoing && endDate) {
    throw new AppError("VALIDATION_FAILED", "Ongoing entries cannot have an end date.", [{ path: "body/endDate", message: "Clear endDate when ongoing is true" }]);
  }
  if (startDate && endDate && endDate < startDate) {
    throw new AppError("VALIDATION_FAILED", "End date cannot be before start date.", [{ path: "body/endDate", message: "Must be on or after startDate" }]);
  }
}

export function cleanFileName(raw: string | string[] | undefined, ext: string): string {
  const text = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  const safe = text.replace(/[^\w.\- ()]/g, "_").slice(0, 100).trim();
  if (!safe) return `document.${ext}`;
  return safe.toLowerCase().endsWith(`.${ext}`) ? safe : `${safe}.${ext}`;
}

export function safeDispositionName(name: string): string {
  return name.replace(/[^A-Za-z0-9._\- ]/g, "_").slice(0, 100) || "document";
}

function cleanTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.trim();
    const key = t.toLowerCase();
    if (t && !seen.has(key)) {
      seen.add(key);
      out.push(t);
    }
  }
  return out;
}

/** Claims an unused private file from `passport_files` for `ownerId`. */
export async function claimPassportFile(
  db: Database,
  opts: { fileId: string; userId: ObjectId; institutionId: ObjectId | null; ownerId: ObjectId; ownerKind: "passport_entry" | "certificate"; path: string },
): Promise<PassportAttachment> {
  const _id = idOf(opts.fileId);
  const existing = await db.passportFiles.findOne({ _id, ownerId: opts.ownerId, ownerKind: opts.ownerKind });
  if (existing) {
    return { key: existing.key, name: existing.name, contentType: existing.contentType, bytes: existing.bytes };
  }
  const claimed = await db.passportFiles.findOneAndUpdate(
    { _id, userId: opts.userId, institutionId: opts.institutionId, ownerId: null },
    { $set: { ownerId: opts.ownerId, ownerKind: opts.ownerKind } },
    { returnDocument: "after" },
  );
  if (!claimed) {
    throw new AppError("VALIDATION_FAILED", "That file is no longer available. Upload it again.", [{ path: opts.path, message: "Unknown or already used file" }]);
  }
  return { key: claimed.key, name: claimed.name, contentType: claimed.contentType, bytes: claimed.bytes };
}

export const entryView = (e: PassportEntryDoc): PassportEntry => ({
  id: e._id.toHexString(),
  section: e.section,
  title: e.title,
  organization: e.organization,
  subtitle: e.subtitle,
  description: e.description,
  startDate: e.startDate,
  endDate: e.endDate,
  ongoing: e.ongoing,
  url: e.url,
  tags: e.tags,
  attachment: e.attachment ? { name: e.attachment.name, contentType: e.attachment.contentType, bytes: e.attachment.bytes } : null,
  verification: "self_added",
  shown: e.shown,
  createdAt: e.createdAt.toISOString(),
  updatedAt: e.updatedAt.toISOString(),
});

const publicEntryView = (e: PassportEntryDoc) => ({
  id: e._id.toHexString(),
  section: e.section,
  title: e.title,
  organization: e.organization,
  subtitle: e.subtitle,
  description: e.description,
  startDate: e.startDate,
  endDate: e.endDate,
  ongoing: e.ongoing,
  url: e.url,
  tags: e.tags,
  verification: "self_added" as const,
});

export function sectionForRecord(kind: CollegeRecordKind): DbPassportSection {
  return kind === "achievement" ? "achievements" : "education";
}

/** Student's view of institution-verified records. Strictly omits `internalNotes`. */
export async function verifiedRecordViews(db: Database, rows: CertificateDoc[]): Promise<PassportVerifiedRecord[]> {
  const [cards, versionLists] = await Promise.all([certificateCards(db, rows), recordVersionsOf(db, rows)]);
  return rows.map((r, i) => ({
    ...cards[i]!,
    verification: "institution_verified" as const,
    section: sectionForRecord(recordKindOf(r)),
    period: r.period ?? null,
    eventOrCourse: r.eventOrCourse ?? null,
    marks: r.marks ?? null,
    feedback: r.feedback ?? null,
    pdf: pdfView(r.pdf),
    status: r.status,
    version: r.version ?? versionLists[i]!.length,
    versions: versionLists[i]!,
    shown: r.shown,
    revokedAt: r.revokedAt?.toISOString() ?? null,
    revokeReason: r.revokeReason,
    createdAt: r.createdAt.toISOString(),
  }));
}

function entryTimelineItem(e: PassportEntryDoc): PassportTimelineItem {
  const date = e.endDate ?? e.startDate ?? e.createdAt.toISOString().slice(0, 10);
  return {
    id: e._id.toHexString(),
    itemType: "entry",
    verification: "self_added",
    section: e.section,
    recordKind: null,
    title: e.title,
    organization: e.organization,
    subtitle: e.subtitle,
    date,
    startDate: e.startDate,
    endDate: e.endDate,
    ongoing: e.ongoing,
    status: "active",
    credentialId: null,
    shown: e.shown,
    hasAttachment: e.attachment !== null,
    createdAt: e.createdAt.toISOString(),
  };
}

function recordTimelineItem(r: PassportVerifiedRecord): PassportTimelineItem {
  return {
    id: r.id,
    itemType: "record",
    verification: "institution_verified",
    section: r.section,
    recordKind: r.kind,
    title: r.title,
    organization: r.college.name,
    subtitle: r.issuer.name,
    date: r.issuedOn,
    startDate: r.issuedOn,
    endDate: null,
    ongoing: false,
    status: r.status,
    credentialId: r.credentialId,
    shown: r.shown,
    hasAttachment: r.file !== null || r.pdf !== null,
    createdAt: r.createdAt,
  };
}

/** Newest first by chronological date, then createdAt, then id. */
function compareTimeline(a: PassportTimelineItem, b: PassportTimelineItem): number {
  if (a.date !== b.date) return b.date.localeCompare(a.date);
  if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
  return b.id.localeCompare(a.id);
}

function encodeTimelineCursor(item: PassportTimelineItem): string {
  return Buffer.from(JSON.stringify({ d: item.date, c: item.createdAt, i: item.id })).toString("base64url");
}

function decodeTimelineCursor(cursor: string): { d: string; c: string; i: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { d?: unknown; c?: unknown; i?: unknown };
    if (typeof parsed.d === "string" && typeof parsed.c === "string" && typeof parsed.i === "string") {
      return { d: parsed.d, c: parsed.c, i: parsed.i };
    }
  } catch {
    // Fall through to validation error.
  }
  throw new AppError("VALIDATION_FAILED", "Invalid pagination cursor.", [{ path: "querystring/cursor", message: "Malformed cursor" }]);
}

/**
 * Student Passport & My Journey: private-by-default sections (Education, Career, Skills, Achievements, Projects,
 * Portfolio), unified chronological timeline merging self-added entries with institution-verified records, private file
 * uploads, and explicit privacy controls.
 */
const passport: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  // Scoped parser for private Passport PDF uploads (image/* is already registered by the social plugin).
  if (!app.hasContentTypeParser("application/pdf")) {
    app.addContentTypeParser("application/pdf", { parseAs: "buffer", bodyLimit: PASSPORT_FILE_MAX_BYTES }, (_request, body, done) => done(null, body));
  }

  async function privacyOf(userId: ObjectId) {
    const doc = await db().passportSettings.findOne({ userId });
    return { visibility: doc?.visibility ?? ("private" as const), updatedAt: doc?.updatedAt.toISOString() ?? null };
  }

  async function removeStoredFile(key: string) {
    await app.printFiles.remove(key);
    await db().passportFiles.deleteOne({ key });
  }

  // Complete Passport overview.

  app.get(
    "/me/passport",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your private Student Passport: privacy settings, all six sections, verified records and chronological My Journey timeline",
        response: { 200: PassportOverviewResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const [privacy, entries, certDocs] = await Promise.all([
        privacyOf(me),
        db().passportEntries.find({ userId: me }).sort({ createdAt: -1, _id: -1 }).limit(500).toArray(),
        db().certificates.find({ userId: me }).sort({ issuedOn: -1, createdAt: -1, _id: -1 }).limit(500).toArray(),
      ]);
      const verifiedRecords = await verifiedRecordViews(db(), certDocs);
      const sections: Record<DbPassportSection, PassportEntry[]> = {
        education: [],
        career: [],
        skills: [],
        achievements: [],
        projects: [],
        portfolio: [],
      };
      for (const e of entries) sections[e.section].push(entryView(e));
      for (const key of PASSPORT_SECTIONS) {
        sections[key].sort((a, b) => {
          const da = a.endDate ?? a.startDate ?? a.createdAt.slice(0, 10);
          const dbDate = b.endDate ?? b.startDate ?? b.createdAt.slice(0, 10);
          return dbDate.localeCompare(da) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
        });
      }
      const timeline = [...entries.map(entryTimelineItem), ...verifiedRecords.map(recordTimelineItem)].sort(compareTimeline);
      return ok(request, {
        privacy,
        counts: {
          education: sections.education.length,
          career: sections.career.length,
          skills: sections.skills.length,
          achievements: sections.achievements.length,
          projects: sections.projects.length,
          portfolio: sections.portfolio.length,
          verifiedRecords: verifiedRecords.length,
          total: timeline.length,
        },
        sections,
        verifiedRecords,
        timeline,
      });
    },
  );

  // My Journey chronological timeline.

  app.get(
    "/me/passport/timeline",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your chronological My Journey timeline, combining self-added entries and institution-verified records newest first",
        querystring: PassportTimelineQuery,
        response: { 200: PassportTimelineList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { section, verification, cursor, limit: size = 20 } = request.query;
      const needEntries = !verification || verification === "self_added";
      const needRecords = !verification || verification === "institution_verified";
      const [entries, certDocs] = await Promise.all([
        needEntries
          ? db().passportEntries.find({ userId: me, ...(section ? { section } : {}) }).limit(500).toArray()
          : Promise.resolve([]),
        needRecords ? db().certificates.find({ userId: me }).limit(500).toArray() : Promise.resolve([]),
      ]);
      const verified = needRecords ? (await verifiedRecordViews(db(), certDocs)).filter((r) => !section || r.section === section) : [];
      let merged = [...entries.map(entryTimelineItem), ...verified.map(recordTimelineItem)].sort(compareTimeline);
      if (cursor) {
        const mark = decodeTimelineCursor(cursor);
        merged = merged.filter((item) => {
          if (item.date !== mark.d) return item.date < mark.d;
          if (item.createdAt !== mark.c) return item.createdAt < mark.c;
          return item.id < mark.i;
        });
      }
      const hasMore = merged.length > size;
      const items = merged.slice(0, size);
      const nextCursor = hasMore && items.length ? encodeTimelineCursor(items[items.length - 1]!) : null;
      return page(request, items, nextCursor);
    },
  );

  // Self-added entries CRUD.

  app.get(
    "/me/passport/entries",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your self-added Passport entries, newest first, optionally filtered by section",
        querystring: PassportEntryQuery,
        response: { 200: PassportEntryList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { section, cursor, limit: size } = request.query;
      const filter: Filter<PassportEntryDoc> = { userId: request.auth!.userId, ...(section ? { section } : {}) };
      const { items, nextCursor } = await findPage(db().passportEntries, { filter, sortField: "createdAt", cursor, limit: size });
      return page(request, items.map(entryView), nextCursor);
    },
  );

  app.post(
    "/me/passport/entries",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Add a self-added entry to your Passport",
        description: "Always stored as `self_added` and hidden from public profiles by default (`shown: false`). Survives employer or college changes.",
        body: PassportEntryCreate,
        response: { 201: PassportEntryResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const body = request.body;
      const title = tidy(body.title);
      if (title.length < 2) throw new AppError("VALIDATION_FAILED", "Enter a title.", [{ path: "body/title", message: "Too short" }]);
      const ongoing = body.ongoing ?? false;
      const startDate = body.startDate ?? null;
      const endDate = ongoing ? null : (body.endDate ?? null);
      checkDateRange(startDate, body.endDate ?? null, ongoing);
      const id = new ObjectId();
      let attachment: PassportAttachment | null = null;
      if (body.attachmentId) {
        attachment = await claimPassportFile(db(), {
          fileId: body.attachmentId,
          userId: me,
          institutionId: null,
          ownerId: id,
          ownerKind: "passport_entry",
          path: "body/attachmentId",
        });
      }
      const doc: PassportEntryDoc = {
        _id: id,
        userId: me,
        section: body.section,
        title,
        organization: orNull(body.organization),
        subtitle: orNull(body.subtitle),
        description: tidy(body.description),
        startDate,
        endDate,
        ongoing,
        url: orNull(body.url),
        tags: cleanTags(body.tags),
        attachment,
        verification: "self_added",
        shown: body.shown ?? false,
        ...stamp(),
      };
      try {
        await db().passportEntries.insertOne(doc);
      } catch (err) {
        if (attachment) await db().passportFiles.updateOne({ ownerId: id }, { $set: { ownerId: null, ownerKind: null } });
        throw err;
      }
      return reply.status(201).send(ok(request, entryView(doc)));
    },
  );

  app.get(
    "/me/passport/entries/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read one of your self-added Passport entries",
        params: PassportEntryParams,
        response: { 200: PassportEntryResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const entry = await db().passportEntries.findOne({ _id: idOf(request.params.id), userId: request.auth!.userId });
      if (!entry) throw new AppError("NOT_FOUND", "That Passport entry isn't here.");
      return ok(request, entryView(entry));
    },
  );

  app.patch(
    "/me/passport/entries/:id",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Edit one of your self-added Passport entries",
        params: PassportEntryParams,
        body: PassportEntryPatch,
        response: { 200: PassportEntryResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const entry = await db().passportEntries.findOne({ _id: idOf(request.params.id), userId: me });
      if (!entry) throw new AppError("NOT_FOUND", "That Passport entry isn't here.");
      const body = request.body;
      const nextOngoing = body.ongoing !== undefined ? body.ongoing : entry.ongoing;
      const nextStart = body.startDate !== undefined ? body.startDate : entry.startDate;
      const nextEnd = body.endDate !== undefined ? body.endDate : nextOngoing && body.ongoing === true ? null : entry.endDate;
      checkDateRange(nextStart, nextEnd, nextOngoing);

      const set: Partial<PassportEntryDoc> = {
        updatedAt: new Date(),
        startDate: nextStart,
        endDate: nextEnd,
        ongoing: nextOngoing,
        verification: "self_added",
      };
      if (body.section !== undefined) set.section = body.section;
      if (body.title !== undefined) {
        const title = tidy(body.title);
        if (title.length < 2) throw new AppError("VALIDATION_FAILED", "Enter a title.", [{ path: "body/title", message: "Too short" }]);
        set.title = title;
      }
      if (body.organization !== undefined) set.organization = orNull(body.organization);
      if (body.subtitle !== undefined) set.subtitle = orNull(body.subtitle);
      if (body.description !== undefined) set.description = tidy(body.description);
      if (body.url !== undefined) set.url = orNull(body.url);
      if (body.tags !== undefined) set.tags = cleanTags(body.tags);
      if (body.shown !== undefined) set.shown = body.shown;

      let replacedKey: string | null = null;
      let claimedNewKey: string | null = null;
      if (body.attachmentId !== undefined) {
        if (body.attachmentId === null) {
          set.attachment = null;
          if (entry.attachment) replacedKey = entry.attachment.key;
        } else {
          const claimed = await claimPassportFile(db(), {
            fileId: body.attachmentId,
            userId: me,
            institutionId: null,
            ownerId: entry._id,
            ownerKind: "passport_entry",
            path: "body/attachmentId",
          });
          set.attachment = claimed;
          if (entry.attachment && entry.attachment.key !== claimed.key) {
            replacedKey = entry.attachment.key;
            claimedNewKey = claimed.key;
          }
        }
      }
      let after: PassportEntryDoc | null;
      try {
        after = await db().passportEntries.findOneAndUpdate({ _id: entry._id, userId: me }, { $set: set }, { returnDocument: "after" });
      } catch (err) {
        if (claimedNewKey) await db().passportFiles.updateOne({ key: claimedNewKey, ownerId: entry._id }, { $set: { ownerId: null, ownerKind: null } });
        throw err;
      }
      if (!after) throw new AppError("NOT_FOUND", "That Passport entry isn't here.");
      if (replacedKey) await removeStoredFile(replacedKey);
      return ok(request, entryView(after));
    },
  );

  app.delete(
    "/me/passport/entries/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Delete one of your self-added Passport entries",
        params: PassportEntryParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const removed = await db().passportEntries.findOneAndDelete({ _id: idOf(request.params.id), userId: request.auth!.userId });
      if (!removed) throw new AppError("NOT_FOUND", "That Passport entry isn't here.");
      if (removed.attachment) await removeStoredFile(removed.attachment.key);
      return ok(request, { done: true as const });
    },
  );

  // Private file upload and owner-checked serving for self-added Passport entries.

  app.post(
    "/me/passport/files",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 30),
      schema: {
        tags: ["social"],
        summary: "Upload a private PDF, JPEG or PNG for a Passport entry",
        description:
          "Send the file itself with Content-Type application/pdf, image/jpeg or image/png, up to 15 MB. Optionally pass `X-File-Name`. " +
          "Stored in Ruxstar's private bucket and served only after an access check.",
        consumes: ["application/pdf", "image/jpeg", "image/png"],
        response: { 201: PassportFileUploadResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const data = request.body;
      if (!Buffer.isBuffer(data) || data.length === 0) throw new AppError("FILE_INVALID");
      const contentType = sniff(data);
      if (!contentType) throw new AppError("FILE_INVALID");
      if (contentType === "application/pdf") await countPages(data, contentType);
      const ext = EXTENSION[contentType];
      const name = cleanFileName(request.headers["x-file-name"], ext);
      const key = `passport/${app.config.env}/${me.toHexString()}/${randomUUID()}.${ext}`;
      await app.printFiles.save(key, data, contentType, { keep: true });
      const doc: PassportFileDoc = {
        _id: new ObjectId(),
        userId: me,
        institutionId: null,
        ownerId: null,
        ownerKind: null,
        key,
        name,
        contentType,
        bytes: data.length,
        createdAt: new Date(),
      };
      try {
        await db().passportFiles.insertOne(doc);
      } catch (err) {
        await app.printFiles.remove(key);
        throw err;
      }
      return reply.status(201).send(ok(request, { id: doc._id.toHexString(), name: doc.name, contentType: doc.contentType, bytes: doc.bytes }));
    },
  );

  app.get(
    "/me/passport/entries/:id/file",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read the private file attached to one of your Passport entries",
        params: PassportEntryParams,
        querystring: PassportFileQuery,
        response: { ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const entry = await db().passportEntries.findOne({ _id: idOf(request.params.id), userId: request.auth!.userId });
      if (!entry?.attachment) throw new AppError("NOT_FOUND", "No file is attached to this entry.");
      const data = await app.printFiles.read(entry.attachment.key).catch(() => null);
      if (!data) throw new AppError("NOT_FOUND", "File not found.");
      const disposition = request.query.download === "1" ? "attachment" : "inline";
      return reply
        .headers({
          "Content-Type": entry.attachment.contentType,
          "Content-Disposition": `${disposition}; filename="${safeDispositionName(entry.attachment.name)}"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        })
        .send(data);
    },
  );

  // Student's private institution-verified records (including marks, feedback, private PDF and version history; never internalNotes).

  app.get(
    "/me/passport/records",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your institution-verified records (valid and revoked), newest first",
        description: "Includes marks, shared feedback, private PDF metadata and version history. Never includes the college's internal notes.",
        querystring: PassportRecordQuery,
        response: { 200: PassportVerifiedRecordList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, status, cursor, limit: size } = request.query;
      const filter: Filter<CertificateDoc> = {
        userId: request.auth!.userId,
        ...(status ? { status } : {}),
        ...(kind === "certificate"
          ? { $or: [{ kind: "certificate" }, { kind: { $exists: false } }] }
          : kind
            ? { kind }
            : {}),
      };
      const { items, nextCursor } = await findPage(db().certificates, { filter, sortField: "createdAt", cursor, limit: size });
      return page(request, await verifiedRecordViews(db(), items), nextCursor);
    },
  );

  app.get(
    "/me/passport/records/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read one of your institution-verified Passport records",
        params: PassportEntryParams,
        response: { 200: PassportVerifiedRecordResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const found = await db().certificates.findOne({ _id: idOf(request.params.id), userId: request.auth!.userId });
      if (!found) throw new AppError("NOT_FOUND", "That Passport record isn't here.");
      return ok(request, (await verifiedRecordViews(db(), [found]))[0]!);
    },
  );

  app.get(
    "/me/passport/records/:id/file",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Read the private PDF attached to one of your institution-verified Passport records",
        params: PassportEntryParams,
        querystring: PassportFileQuery,
        response: { ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const found = await db().certificates.findOne({ _id: idOf(request.params.id), userId: request.auth!.userId });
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

  // Passport privacy settings.

  app.get(
    "/me/passport/privacy",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Your Passport privacy setting (private by default)",
        response: { 200: PassportPrivacyResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await privacyOf(request.auth!.userId)),
  );

  app.patch(
    "/me/passport/privacy",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Change your Passport privacy setting",
        description: "`private` hides all Passport entries from public views. `selected` exposes only entries explicitly marked `shown: true`.",
        body: PassportPrivacyPatch,
        response: { 200: PassportPrivacyResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const now = new Date();
      const updated = await db().passportSettings.findOneAndUpdate(
        { userId: me },
        {
          $set: { visibility: request.body.visibility, updatedAt: now },
          $setOnInsert: { _id: new ObjectId(), userId: me, createdAt: now, schemaVersion: 1 },
        },
        { upsert: true, returnDocument: "after" },
      );
      return ok(request, { visibility: updated!.visibility, updatedAt: updated!.updatedAt.toISOString() });
    },
  );

  // Public Passport view (strictly private by default; never exposes private data).

  app.get(
    "/users/:ref/passport",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "Someone's public Passport tab. Empty by default unless they explicitly show entries.",
        description:
          "Respects Passport privacy (`private` by default) and per-entry `shown` flags, plus the existing certificate show/hide. " +
          "Never returns private attachments, internal notes, marks or unshown entries.",
        params: UserParams,
        response: { 200: PublicPassportResult, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => {
      const viewer = request.auth?.userId ?? null;
      const ref = request.params.ref.toLowerCase();
      const byId = /^[0-9a-f]{24}$/.test(ref) ? new ObjectId(ref) : null;
      const user = await db().users.findOne(
        { ...(byId ? { _id: byId } : { username: ref }), status: { $ne: "deleted" } },
        { projection: { _id: 1, username: 1 } },
      );
      if (!user?.username) throw new AppError("NOT_FOUND", "No one has that username.");
      const block = await blockBetween(db(), viewer, user._id);
      if (block === "theirs") throw new AppError("NOT_FOUND", "No one has that username.");
      if (block === "mine") return ok(request, { visibility: "private" as const, entries: [], certificates: [] });

      const [privacy, certificates] = await Promise.all([privacyOf(user._id), shownCertificates(db(), user._id)]);
      if (privacy.visibility !== "selected") {
        return ok(request, { visibility: "private" as const, entries: [], certificates });
      }
      const shownEntries = await db()
        .passportEntries.find({ userId: user._id, shown: true })
        .sort({ createdAt: -1, _id: -1 })
        .limit(100)
        .toArray();
      return ok(request, {
        visibility: "selected" as const,
        entries: shownEntries.map(publicEntryView),
        certificates,
      });
    },
  );
};

export default passport;
