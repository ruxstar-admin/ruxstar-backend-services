import { createHmac, timingSafeEqual } from "node:crypto";
import type { ObjectId } from "mongodb";
import type { Database, KycCaseDoc, KycTrack, UserDoc } from "../../platform/db.js";
import { MAX_REJECTIONS, type BaseCase, type Card, type DeliveryCase, type ReviewCase } from "./contracts.js";

/** Tries per step in a day. Production checks cost money, so this caps both abuse and the bill. */
export const MAX_TRIES_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60_000;
/** Cashfree's PAN name grades that count as the same person. */
export const NAME_MATCHES = new Set(["DIRECT_MATCH", "GOOD_PARTIAL_MATCH", "MODERATE_PARTIAL_MATCH"]);

export const triesToday = (step?: { tries: number; at: Date }) => (step && Date.now() - step.at.getTime() < DAY_MS ? step.tries : 0);

export const maskPan = (pan: string) => `${pan.slice(0, 2)}******${pan.slice(-2)}`;

/** Keyed, so the stored value cannot be reversed by hashing every possible PAN. */
export const panHash = (pan: string, key: Uint8Array) => createHmac("sha256", key).update(`pan:${pan}`).digest("hex");

export const verificationId = (userId: ObjectId, step: string) => `rux_${userId.toHexString().slice(-8)}_${step}_${Date.now()}`;

export const loadCase = (db: Database, userId: ObjectId, track: KycTrack) => db.kycCases.findOne({ userId, track });

/** Creates the case on first use. */
export async function openCase(db: Database, userId: ObjectId, track: KycTrack): Promise<KycCaseDoc> {
  const now = new Date();
  const doc = await db.kycCases.findOneAndUpdate(
    { userId, track },
    {
      $setOnInsert: { userId, track, status: "in_progress", rejections: 0, steps: {}, submittedAt: null, review: null, createdAt: now, schemaVersion: 1 },
      $set: { updatedAt: now },
    },
    { upsert: true, returnDocument: "after" },
  );
  return doc!;
}

const decision = (doc: KycCaseDoc | null) => ({
  status: doc?.status ?? ("not_started" as const),
  rejectionReason: doc && (doc.status === "rejected" || doc.status === "locked") ? (doc.review?.reason ?? null) : null,
  rejectionsLeft: Math.max(0, MAX_REJECTIONS - (doc?.rejections ?? 0)),
  submittedAt: doc?.submittedAt?.toISOString() ?? null,
  decidedAt: doc?.review?.at.toISOString() ?? null,
});

export function baseView(doc: KycCaseDoc | null): BaseCase {
  const { aadhaar, pan, face } = doc?.steps ?? {};
  return {
    ...decision(doc),
    steps: {
      aadhaar: { status: aadhaar?.status ?? "not_started", reason: aadhaar?.reason ?? null, name: aadhaar?.name ?? null, last4: aadhaar?.last4 ?? null },
      pan: { status: pan?.status ?? "not_started", reason: pan?.reason ?? null, masked: pan?.status === "verified" ? pan.masked : null },
      face: { status: face?.status ?? "not_started", reason: face?.reason ?? null },
    },
  };
}

/** The number a delivery applicant quotes. It comes from the case, so applying again keeps it. */
export const referenceOf = (doc: Pick<KycCaseDoc, "_id">) => `DP-${doc._id.toHexString().slice(-8).toUpperCase()}`;

export function deliveryView(doc: KycCaseDoc | null, identityVerified: boolean, waitingFor: string | null = null): DeliveryCase {
  const { licence, vehicle } = doc?.steps ?? {};
  return {
    ...decision(doc),
    reference: doc ? referenceOf(doc) : null,
    waitingFor,
    identityVerified,
    licence: { number: licence?.number ?? null, photo: !!licence?.photo },
    vehicle: { type: vehicle?.type ?? null, number: vehicle?.number ?? null, photo: !!vehicle?.photo },
  };
}

export async function overview(db: Database, userId: ObjectId) {
  const [base, delivery, wait] = await Promise.all([loadCase(db, userId, "base"), loadCase(db, userId, "delivery"), db.deliveryWaits.findOne({ _id: userId })]);
  return { base: baseView(base), delivery: deliveryView(delivery, base?.status === "approved", wait?.city ?? null) };
}

/** The key of a delivery case's photo in the private bucket. A new photo gets a new key, so a review never sees a stale copy. */
export const deliveryPhotoKey = (userId: ObjectId, kind: "licence" | "vehicle", at: Date) =>
  `kyc/${userId.toHexString()}/${kind}-${at.getTime()}.jpg`;

const KYC_LINK_SECONDS = 10 * 60;
const kycSignature = (key: Uint8Array, caseId: string, kind: string, exp: number) =>
  createHmac("sha256", key).update(`kyc.${caseId}.${kind}.${exp}`).digest("base64url");

/** Signs links to a delivery case's photos for one console response. */
export function kycPhotoLinks(key: Uint8Array, origin: string) {
  const exp = Math.floor(Date.now() / 1000) + KYC_LINK_SECONDS;
  return (caseId: string, kind: "licence" | "vehicle") =>
    `${origin}/kyc-photos/${caseId}/${kind}?${new URLSearchParams({ exp: String(exp), t: kycSignature(key, caseId, kind, exp) }).toString()}`;
}
export type KycPhotoLinks = ReturnType<typeof kycPhotoLinks>;

export function kycPhotoLinkValid(key: Uint8Array, caseId: string, kind: string, exp: number, token: string): boolean {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(kycSignature(key, caseId, kind, exp));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function cardView(user: UserDoc, base: KycCaseDoc, siteUrl: string): Card {
  return {
    id: user.card!.id,
    name: base.steps.aadhaar?.name ?? user.name ?? "",
    photoUrl: user.avatar ?? null,
    aadhaar: `XXXX XXXX ${base.steps.aadhaar?.last4 ?? "XXXX"}`,
    pan: base.steps.pan?.masked ?? null,
    vendor: Boolean(user.roles.vendor),
    memberSince: user.card!.issuedAt.toISOString(),
    profileUrl: `${siteUrl}/u/${encodeURIComponent(user.username ?? user._id.toHexString())}`,
  };
}

type ReviewUser = Pick<UserDoc, "_id" | "name" | "username" | "phone" | "avatar" | "createdAt">;

export function reviewView(doc: KycCaseDoc, user: ReviewUser | undefined, links?: KycPhotoLinks, identity?: KycCaseDoc | null): ReviewCase {
  const { licence, vehicle } = doc.steps;
  const { aadhaar, pan, face } = doc.track === "delivery" ? (identity?.steps ?? {}) : doc.steps;
  const id = doc._id.toHexString();
  return {
    id,
    track: doc.track === "delivery" ? "delivery" : "base",
    reference: doc.track === "delivery" ? referenceOf(doc) : null,
    status: doc.status,
    rejections: doc.rejections,
    user: {
      id: doc.userId.toHexString(),
      name: user?.name ?? "",
      username: user?.username ?? "",
      phone: user?.phone ?? "",
      avatarUrl: user?.avatar ?? null,
      memberSince: (user?.createdAt ?? doc.createdAt).toISOString(),
    },
    identity: {
      aadhaarName: aadhaar?.name ?? null,
      aadhaarLast4: aadhaar?.last4 ?? null,
      panMasked: pan?.masked ?? null,
      panName: pan?.registeredName ?? null,
      nameMatch: pan?.nameMatch ?? null,
      livenessScore: face?.livenessScore ?? null,
      faceMatchScore: face?.matchScore ?? null,
    },
    delivery:
      doc.track === "delivery"
        ? {
            licenceNumber: licence?.number ?? null,
            licencePhotoUrl: licence?.photo && links ? links(id, "licence") : null,
            vehicleType: vehicle?.type ?? null,
            vehicleNumber: vehicle?.number ?? null,
            vehiclePhotoUrl: vehicle?.photo && links ? links(id, "vehicle") : null,
          }
        : null,
    submittedAt: doc.submittedAt?.toISOString() ?? null,
    review: doc.review ? { decision: doc.review.decision, reason: doc.review.reason, at: doc.review.at.toISOString() } : null,
  };
}

export const REVIEW_USER_PROJECTION = { name: 1, username: 1, phone: 1, avatar: 1, createdAt: 1 } as const;
