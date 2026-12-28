import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import {
  stamp,
  type Database,
  type PassportShareAccessAction,
  type PassportShareAccessDoc,
  type PassportShareDoc,
} from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { qrPng } from "../../platform/qr.js";
import { Page } from "./contracts.js";
import { peopleOf } from "./institution-access.js";
import { entryView, safeDispositionName, verifiedRecordViews } from "./passport.js";
import {
  PassportFileQuery,
  PassportShareAccessLogList,
  PassportShareCreate,
  PassportShareCreatedResult,
  PassportShareFileParams,
  PassportShareList,
  PassportShareParams,
  PassportShareResult,
  PassportShareRevokeBody,
  PassportShareTokenParams,
  SharedPassportViewResult,
  type PassportShare,
} from "./passport-contracts.js";
import { signedInIfPossible } from "./shared.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });

const MAX_SHARE_WINDOW_MS = 90 * 24 * 60 * 60_000;
const MAX_SELECTED_ITEMS = 50;
const SCREENSHOT_NOTICE =
  "Confidential temporary Academic Passport view. Do not screenshot, redistribute, or store without the student's permission.";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const orNull = (value: string | undefined | null) => (value ?? "").trim() || null;

function shareStatus(share: Pick<PassportShareDoc, "startsAt" | "endsAt" | "revokedAt">, now = new Date()): PassportShare["status"] {
  if (share.revokedAt) return "revoked";
  if (now.getTime() < share.startsAt.getTime()) return "scheduled";
  if (now.getTime() >= share.endsAt.getTime()) return "expired";
  return "active";
}

function shareView(share: PassportShareDoc, now = new Date()): PassportShare {
  return {
    id: share._id.toHexString(),
    label: share.label,
    entryIds: share.entryIds.map((id) => id.toHexString()),
    recordIds: share.recordIds.map((id) => id.toHexString()),
    startsAt: share.startsAt.toISOString(),
    endsAt: share.endsAt.toISOString(),
    allowDownload: share.allowDownload,
    status: shareStatus(share, now),
    revokedAt: share.revokedAt?.toISOString() ?? null,
    revokeReason: share.revokeReason,
    viewCount: share.viewCount,
    lastViewedAt: share.lastViewedAt?.toISOString() ?? null,
    createdAt: share.createdAt.toISOString(),
  };
}

function accessLogView(doc: PassportShareAccessDoc) {
  return {
    id: doc._id.toHexString(),
    shareId: doc.shareId.toHexString(),
    action: doc.action,
    itemType: doc.itemType,
    itemId: doc.itemId?.toHexString() ?? null,
    viewerUserId: doc.viewerUserId?.toHexString() ?? null,
    viewerName: doc.viewerName,
    ip: doc.ip,
    userAgent: doc.userAgent,
    at: doc.at.toISOString(),
  };
}

function asciiHeaderValue(text: string): string {
  return text.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}

function watermarkFor(ownerName: string, viewerName: string | null, at: Date) {
  const stampText = at.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return {
    text: `Shared via Ruxstar Passport | ${ownerName} | ${viewerName ?? "External Viewer"} | ${stampText}`,
    screenshotNotice: SCREENSHOT_NOTICE,
  };
}

function cleanUserAgent(raw: string | string[] | undefined): string | null {
  const s = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!s) return null;
  return s.slice(0, 200);
}

/**
 * Temporary QR & link sharing for a student's Academic Passport:
 * - High-entropy random tokens stored strictly as SHA-256 hashes (raw token returned once at creation).
 * - Inline QR PNG data URL (never placed in a public bucket).
 * - Live revocation, schedule start, expiry, selected-item scoping, watermark headers, view-only download blocks, and access logs.
 */
const passportShares: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function resolveActiveShare(token: string, now: Date): Promise<PassportShareDoc> {
    const share = await db().passportShares.findOne({ tokenHash: hashToken(token) });
    if (!share) throw new AppError("NOT_FOUND", "This passport share link is not valid.");
    if (share.revokedAt) throw new AppError("FORBIDDEN", "This passport share has been revoked by its owner.");
    if (now.getTime() < share.startsAt.getTime()) throw new AppError("FORBIDDEN", "This passport share is not active yet.");
    if (now.getTime() >= share.endsAt.getTime()) throw new AppError("FORBIDDEN", "This passport share has expired.");
    return share;
  }

  async function viewerOf(request: FastifyRequest): Promise<{ userId: ObjectId | null; name: string | null }> {
    const viewerId = request.auth?.userId ?? null;
    if (!viewerId) return { userId: null, name: null };
    const u = await db().users.findOne({ _id: viewerId }, { projection: { name: 1 } });
    return { userId: viewerId, name: u?.name ?? null };
  }

  async function logAccess(
    database: Database,
    share: PassportShareDoc,
    request: FastifyRequest,
    viewer: { userId: ObjectId | null; name: string | null },
    action: PassportShareAccessAction,
    itemType: "share" | "entry" | "record",
    itemId: ObjectId | null,
    at: Date,
  ) {
    await database.passportShareAccessLogs.insertOne({
      _id: new ObjectId(),
      shareId: share._id,
      ownerId: share.userId,
      action,
      itemType,
      itemId,
      viewerUserId: viewer.userId,
      viewerName: viewer.name,
      ip: request.ip || null,
      userAgent: cleanUserAgent(request.headers["user-agent"]),
      at,
    });
  }

  app.post(
    "/me/passport/shares",
    {
      preHandler: [requireAuth, idempotent],
      config: { ...limit(60, 30), secretAnswer: true },
      schema: {
        tags: ["social"],
        summary: "Create a temporary QR & link share for selected Academic Passport entries and verified records",
        description:
          "Returns a one-time random token, `shareUrl`, and inline PNG `qrDataUrl` (never uploaded to public storage). Only the SHA-256 " +
          "hash is stored. Defaults to view-only (`allowDownload: false`).",
        body: PassportShareCreate,
        response: { 201: PassportShareCreatedResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const me = request.auth!.userId;
      const now = new Date();
      const body = request.body;

      const entryHexes = [...new Set(body.entryIds ?? [])];
      const recordHexes = [...new Set(body.recordIds ?? [])];
      const totalSelected = entryHexes.length + recordHexes.length;
      if (totalSelected === 0) {
        throw new AppError("VALIDATION_FAILED", "Pick at least one passport entry or verified record to share.");
      }
      if (totalSelected > MAX_SELECTED_ITEMS) {
        throw new AppError("VALIDATION_FAILED", `You can share at most ${MAX_SELECTED_ITEMS} items per link.`);
      }

      const startsAt = body.startsAt ? new Date(body.startsAt) : now;
      const endsAt = new Date(body.endsAt);
      if (Number.isNaN(startsAt.getTime())) throw new AppError("VALIDATION_FAILED", "startsAt must be a valid ISO timestamp.");
      if (Number.isNaN(endsAt.getTime())) throw new AppError("VALIDATION_FAILED", "endsAt must be a valid ISO timestamp.");
      if (endsAt.getTime() <= startsAt.getTime()) {
        throw new AppError("VALIDATION_FAILED", "endsAt must be later than startsAt.");
      }
      if (endsAt.getTime() <= now.getTime()) {
        throw new AppError("VALIDATION_FAILED", "endsAt must be in the future.");
      }
      if (endsAt.getTime() - startsAt.getTime() > MAX_SHARE_WINDOW_MS) {
        throw new AppError("VALIDATION_FAILED", "A temporary passport share can stay active for at most 90 days.");
      }

      const entryIds = entryHexes.map((h) => new ObjectId(h));
      const recordIds = recordHexes.map((h) => new ObjectId(h));

      const [ownedEntries, ownedRecords] = await Promise.all([
        entryIds.length
          ? db().passportEntries.countDocuments({ _id: { $in: entryIds }, userId: me })
          : Promise.resolve(0),
        recordIds.length
          ? db().certificates.countDocuments({ _id: { $in: recordIds }, userId: me })
          : Promise.resolve(0),
      ]);
      if (ownedEntries !== entryIds.length) {
        throw new AppError("VALIDATION_FAILED", "One or more selected passport entries were not found in your passport.");
      }
      if (ownedRecords !== recordIds.length) {
        throw new AppError("VALIDATION_FAILED", "One or more selected verified records were not found in your passport.");
      }

      const token = randomBytes(32).toString("base64url");
      const tokenHash = hashToken(token);
      const shareUrl = `${app.config.siteUrl}/passport/share/${token}`;
      const qr = await qrPng(shareUrl, 480);
      const qrDataUrl = `data:image/png;base64,${qr.data.toString("base64")}`;

      const doc: PassportShareDoc = {
        _id: new ObjectId(),
        userId: me,
        tokenHash,
        label: orNull(body.label),
        entryIds,
        recordIds,
        startsAt,
        endsAt,
        allowDownload: body.allowDownload ?? false,
        revokedAt: null,
        revokeReason: null,
        viewCount: 0,
        lastViewedAt: null,
        ...stamp(now),
      };
      await db().passportShares.insertOne(doc);
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "social" },
        action: "passport.share.create",
        target: { type: "passport_share", id: doc._id },
        diff: {
          entryCount: { from: 0, to: entryIds.length },
          recordCount: { from: 0, to: recordIds.length },
          allowDownload: { from: false, to: doc.allowDownload },
          endsAt: { from: null, to: endsAt.toISOString() },
        },
        ip: request.ip,
      });

      return reply.status(201).send(
        ok(request, {
          share: shareView(doc, now),
          token,
          shareUrl,
          qrDataUrl,
        }),
      );
    },
  );

  app.get(
    "/me/passport/shares",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "List your temporary passport shares, newest first (never exposes raw tokens)",
        querystring: Page,
        response: { 200: PassportShareList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const now = new Date();
      const { items, nextCursor } = await findPage(db().passportShares, {
        filter: { userId: me },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(
        request,
        items.map((s) => shareView(s, now)),
        nextCursor,
      );
    },
  );

  app.get(
    "/me/passport/shares/:shareId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Inspect one of your temporary passport shares",
        params: PassportShareParams,
        response: { 200: PassportShareResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const share = await db().passportShares.findOne({ _id: new ObjectId(request.params.shareId), userId: request.auth!.userId });
      if (!share) throw new AppError("NOT_FOUND", "That passport share isn't here.");
      return ok(request, shareView(share));
    },
  );

  app.post(
    "/me/passport/shares/:shareId/revoke",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Immediately revoke one of your temporary passport shares and its QR code",
        params: PassportShareParams,
        body: PassportShareRevokeBody,
        response: { 200: PassportShareResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const shareId = new ObjectId(request.params.shareId);
      const existing = await db().passportShares.findOne({ _id: shareId, userId: me });
      if (!existing) throw new AppError("NOT_FOUND", "That passport share isn't here.");
      const now = new Date();
      if (existing.revokedAt) {
        return ok(request, shareView(existing, now));
      }
      const reason = orNull(request.body?.reason);
      const after = await db().passportShares.findOneAndUpdate(
        { _id: shareId, userId: me, revokedAt: null },
        { $set: { revokedAt: now, revokeReason: reason, updatedAt: now } },
        { returnDocument: "after" },
      );
      const finalDoc = after ?? (await db().passportShares.findOne({ _id: shareId, userId: me }))!;
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "social" },
        action: "passport.share.revoke",
        target: { type: "passport_share", id: shareId },
        diff: { revokedAt: { from: null, to: finalDoc.revokedAt?.toISOString() ?? now.toISOString() }, reason: { from: null, to: reason } },
        ip: request.ip,
      });
      return ok(request, shareView(finalDoc, now));
    },
  );

  app.get(
    "/me/passport/shares/:shareId/logs",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Access logs for one of your temporary passport shares, newest first",
        params: PassportShareParams,
        querystring: Page,
        response: { 200: PassportShareAccessLogList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const shareId = new ObjectId(request.params.shareId);
      const owned = await db().passportShares.findOne({ _id: shareId, userId: me }, { projection: { _id: 1 } });
      if (!owned) throw new AppError("NOT_FOUND", "That passport share isn't here.");
      const { items, nextCursor } = await findPage(db().passportShareAccessLogs, {
        filter: { shareId, ownerId: me },
        sortField: "at",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, items.map(accessLogView), nextCursor);
    },
  );

  app.get(
    "/me/passport/access-logs",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Access logs across all of your temporary passport shares, newest first",
        querystring: Page,
        response: { 200: PassportShareAccessLogList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { items, nextCursor } = await findPage(db().passportShareAccessLogs, {
        filter: { ownerId: me },
        sortField: "at",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, items.map(accessLogView), nextCursor);
    },
  );

  // Public/verifier routes using the temporary share token.

  app.get(
    "/passport/share/:token",
    {
      preHandler: signedInIfPossible,
      config: limit(10, 60),
      schema: {
        tags: ["social"],
        summary: "Open a student's temporary shared Academic Passport via token or QR link",
        description:
          "Enforces live revocation and [startsAt, endsAt) validity window, returns only selected entries and verified records (with live " +
          "verification/revoked status and never internal college notes), includes watermark metadata, and logs every access.",
        params: PassportShareTokenParams,
        response: { 200: SharedPassportViewResult, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const now = new Date();
      const share = await resolveActiveShare(request.params.token, now);
      const [viewer, ownerLookup, entryDocs, recordDocs] = await Promise.all([
        viewerOf(request),
        peopleOf(db(), [share.userId]),
        share.entryIds.length
          ? db().passportEntries.find({ _id: { $in: share.entryIds }, userId: share.userId }).toArray()
          : Promise.resolve([]),
        share.recordIds.length
          ? db().certificates.find({ _id: { $in: share.recordIds }, userId: share.userId }).toArray()
          : Promise.resolve([]),
      ]);

      const owner = ownerLookup(share.userId);
      // Preserve student's selected order for entries and records.
      const entryById = new Map(entryDocs.map((e) => [e._id.toHexString(), e]));
      const orderedEntries = share.entryIds.flatMap((id) => {
        const doc = entryById.get(id.toHexString());
        return doc ? [entryView(doc)] : [];
      });

      const recordViews = await verifiedRecordViews(db(), recordDocs);
      const recordById = new Map(recordViews.map((r) => [r.id, r]));
      const orderedRecords = share.recordIds.flatMap((id) => {
        const view = recordById.get(id.toHexString());
        return view ? [view] : [];
      });

      await Promise.all([
        db().passportShares.updateOne({ _id: share._id }, { $inc: { viewCount: 1 }, $set: { lastViewedAt: now } }),
        logAccess(db(), share, request, viewer, "view", "share", null, now),
      ]);

      reply.header("cache-control", "private, no-store");
      return ok(request, {
        share: {
          id: share._id.toHexString(),
          label: share.label,
          startsAt: share.startsAt.toISOString(),
          endsAt: share.endsAt.toISOString(),
          allowDownload: share.allowDownload,
        },
        owner: {
          id: owner.id,
          name: owner.name,
          username: owner.username,
          avatarUrl: owner.avatarUrl,
        },
        entries: orderedEntries,
        records: orderedRecords,
        watermark: watermarkFor(owner.name, viewer.name, now),
      });
    },
  );

  app.get(
    "/passport/share/:token/entries/:id/file",
    {
      preHandler: signedInIfPossible,
      config: limit(10, 60),
      schema: {
        tags: ["social"],
        summary: "View or download (when permitted) the private file attached to a shared self-added passport entry",
        params: PassportShareFileParams,
        querystring: PassportFileQuery,
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const now = new Date();
      const share = await resolveActiveShare(request.params.token, now);
      const itemId = new ObjectId(request.params.id);
      if (!share.entryIds.some((id) => id.equals(itemId))) {
        throw new AppError("NOT_FOUND", "That item is not part of this passport share.");
      }
      const viewer = await viewerOf(request);
      const isDownload = request.query.download === "1";
      if (isDownload && !share.allowDownload) {
        await logAccess(db(), share, request, viewer, "denied_download", "entry", itemId, now);
        throw new AppError("FORBIDDEN", "Downloads are disabled for this view-only passport share.");
      }
      const entry = await db().passportEntries.findOne({ _id: itemId, userId: share.userId }, { projection: { attachment: 1 } });
      if (!entry?.attachment) throw new AppError("NOT_FOUND", "This entry has no attached file.");
      const data = await app.printFiles.read(entry.attachment.key).catch(() => null);
      if (!data) throw new AppError("NOT_FOUND", "The attached file is no longer available.");
      const owner = (await peopleOf(db(), [share.userId]))(share.userId);
      const wm = watermarkFor(owner.name, viewer.name, now);
      await logAccess(db(), share, request, viewer, isDownload ? "download_file" : "view_file", "entry", itemId, now);
      return reply
        .header("content-type", entry.attachment.contentType)
        .header("content-disposition", `${isDownload ? "attachment" : "inline"}; filename="${safeDispositionName(entry.attachment.name)}"`)
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("x-passport-watermark", asciiHeaderValue(wm.text))
        .send(data);
    },
  );

  app.get(
    "/passport/share/:token/records/:id/file",
    {
      preHandler: signedInIfPossible,
      config: limit(10, 60),
      schema: {
        tags: ["social"],
        summary: "View or download (when permitted) the private PDF attached to a shared institution-verified record",
        params: PassportShareFileParams,
        querystring: PassportFileQuery,
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const now = new Date();
      const share = await resolveActiveShare(request.params.token, now);
      const itemId = new ObjectId(request.params.id);
      if (!share.recordIds.some((id) => id.equals(itemId))) {
        throw new AppError("NOT_FOUND", "That record is not part of this passport share.");
      }
      const viewer = await viewerOf(request);
      const isDownload = request.query.download === "1";
      if (isDownload && !share.allowDownload) {
        await logAccess(db(), share, request, viewer, "denied_download", "record", itemId, now);
        throw new AppError("FORBIDDEN", "Downloads are disabled for this view-only passport share.");
      }
      const record = await db().certificates.findOne({ _id: itemId, userId: share.userId }, { projection: { pdf: 1 } });
      if (!record?.pdf) throw new AppError("NOT_FOUND", "This verified record has no attached PDF.");
      const data = await app.printFiles.read(record.pdf.key).catch(() => null);
      if (!data) throw new AppError("NOT_FOUND", "The attached PDF is no longer available.");
      const owner = (await peopleOf(db(), [share.userId]))(share.userId);
      const wm = watermarkFor(owner.name, viewer.name, now);
      await logAccess(db(), share, request, viewer, isDownload ? "download_file" : "view_file", "record", itemId, now);
      return reply
        .header("content-type", record.pdf.contentType)
        .header("content-disposition", `${isDownload ? "attachment" : "inline"}; filename="${safeDispositionName(record.pdf.name)}"`)
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("x-passport-watermark", asciiHeaderValue(wm.text))
        .send(data);
    },
  );
};

export default passportShares;
