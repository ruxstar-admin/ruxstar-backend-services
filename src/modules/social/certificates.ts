import { randomBytes } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type CertificateDoc, type CertificateIssuerDoc, type Database, type PostPhoto } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyInstitution } from "../notifications/notify.js";
import {
  CertificateCheck,
  CertificateIssue,
  CertificateParams,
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

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
const idOf = (hex: string) => new ObjectId(hex);
const IST_MS = 330 * 60_000;
/** Crockford's base 32: no I, L, O or U, so an ID read aloud or typed is not mistaken. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Like RX-7K2M-9QHD-W4TP: 60 random bits. */
const credentialId = () => {
  const chars = [...randomBytes(12)].map((b) => ALPHABET[b % 32]).join("");
  return `RX-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
};

const issuerView = (i: CertificateIssuerDoc) => ({ id: i._id.toHexString(), name: i.name, logo: photoView(i.logo), createdAt: i.createdAt.toISOString() });

/** Certificates as anyone may see them, with their issuers' logos, read in one query for the whole list. */
export async function certificateCards(db: Database, rows: CertificateDoc[]): Promise<CertificateCard[]> {
  const issuers = rows.length ? await db.certificateIssuers.find({ _id: { $in: rows.map((r) => r.issuerId) } }, { projection: { logo: 1 } }).toArray() : [];
  return rows.map((r) => ({
    id: r._id.toHexString(),
    credentialId: r.credentialId,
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
 * Certificates: an institution's verified representatives make issuers for it and issue certificates from them to its
 * students, now or before. Students choose which to show on their profile; anyone checks one by its credential ID.
 */
const certificates: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function repViews(rows: CertificateDoc[]) {
    const [cards, person] = await Promise.all([certificateCards(db(), rows), peopleOf(db(), rows.map((r) => r.userId))]);
    return rows.map((r, i) => ({
      ...cards[i]!,
      student: person(r.userId),
      shown: r.shown,
      status: r.status,
      revokedAt: r.revokedAt?.toISOString() ?? null,
      revokeReason: r.revokeReason,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  const mine = async (rows: CertificateDoc[]) => (await certificateCards(db(), rows)).map((card, i) => ({ ...card, shown: rows[i]!.shown }));

  // Issuers.

  app.get(
    "/institutions/:id/certificate-issuers",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Who issues the institution's certificates, by name. Verified representatives only.",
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
        summary: "Add an issuer of certificates, like a department or a club. Verified representatives only.",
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
        description: "Certificates already issued keep the name they were issued under.",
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

  // Certificates.

  app.post(
    "/institutions/:id/certificates",
    {
      preHandler: [requireAuth, idempotent],
      config: limit(60, 120),
      schema: {
        tags: ["social"],
        summary: "Issue a certificate to a student who is or was linked to the institution. Verified representatives only.",
        description:
          "From one of its issuers. The file is a picture of the certificate uploaded with POST /social/media; PDFs aren't taken. It " +
          "gets a public credential ID anyone can check, and the student is told. It stays off their public profile until they show it.",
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
      const today = new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
      const real = new Date(`${body.issuedOn}T00:00:00Z`);
      if (body.issuedOn > today || Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== body.issuedOn) {
        throw new AppError("VALIDATION_FAILED", "Use a real date, today or before.", [{ path: "body/issuedOn", message: "Not a past date" }]);
      }
      const doc: CertificateDoc = {
        _id: new ObjectId(),
        credentialId: credentialId(),
        institutionId: institution._id,
        issuerId: issuer._id,
        institutionName: institution.name,
        issuerName: issuer.name,
        userId,
        title: body.title.trim(),
        description: (body.description ?? "").trim(),
        issuedOn: body.issuedOn,
        file: null,
        shown: false,
        status: "valid",
        issuedBy: me,
        revokedBy: null,
        revokedAt: null,
        revokeReason: null,
        ...stamp(),
      };
      try {
        doc.file = (await claimPhotos(db(), me, body.fileId ? [body.fileId] : [], doc._id, "body/fileId"))[0] ?? null;
        for (let tries = 1; ; tries++) {
          try {
            await db().certificates.insertOne(doc);
            break;
          } catch (err) {
            if (!(err instanceof MongoServerError && err.code === 11000) || tries >= 3) throw err;
            doc.credentialId = credentialId();
          }
        }
      } catch (err) {
        await releasePhotos(db(), [doc._id]);
        throw err;
      }
      await notifyInstitution(db(), app.log, {
        actor: me,
        type: "institution.certificate_issued",
        title: `A certificate from ${issuer.name}`,
        body: `${institution.name} gave you "${doc.title}". Show it on your profile if you like.`,
        to: [{ userId, link: { screen: "certificates", id: doc._id.toHexString() } }],
      });
      return reply.status(201).send(ok(request, (await repViews([doc]))[0]!));
    },
  );

  app.get(
    "/institutions/:id/certificates",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Certificates the institution issued, newest first, for one student or all. Verified representatives only.",
        params: InstitutionParams,
        querystring: CertificateQuery,
        response: { 200: RepCertificateList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), idOf(request.params.id));
      await requireRep(db(), institution, request.auth!.userId, { verifiedOnly: false });
      const { userId, status, cursor, limit: size } = request.query;
      const { items, nextCursor } = await findPage(db().certificates, {
        filter: { institutionId: institution._id, ...(userId ? { userId: idOf(userId) } : {}), ...(status ? { status } : {}) },
        sortField: "createdAt",
        cursor,
        limit: size,
      });
      return page(request, await repViews(items), nextCursor);
    },
  );

  app.post(
    "/institutions/:id/certificates/:certificateId/revoke",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Revoke a certificate. Verified representatives only.",
        description: "It leaves the student's profile and checks of its credential ID say it was revoked. It can't be undone; issue a new one instead.",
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
      const after = await db().certificates.findOneAndUpdate(
        { _id: found._id, status: "valid" },
        { $set: { status: "revoked", revokedBy: me, revokedAt: now, revokeReason: request.body.reason.trim(), updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "It was already revoked.");
      return ok(request, (await repViews([after]))[0]!);
    },
  );

  // The student's education board.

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

  app.get(
    "/certificates/verify/:credentialId",
    {
      config: limit(1, 60),
      schema: {
        tags: ["social"],
        summary: "Check a certificate by its credential ID",
        description: "No sign-in needed. Says who it was issued to, by whom and when, and whether the college revoked it.",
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
        status: found.status,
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
