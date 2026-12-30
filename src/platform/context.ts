import type { ObjectId } from "mongodb";
import type { StaffLimits } from "./staff-scope.js";
import type { ChatPhotoStore } from "../adapters/chat-photos.js";
import type { Geocoder } from "../adapters/geocoder.js";
import type { EmailSender } from "../adapters/email.js";
import type { PaymentGateway } from "../adapters/payments.js";
import type { PayoutGateway } from "../adapters/payouts.js";
import type { PhotoStore } from "../adapters/photos.js";
import type { PrintFileStore } from "../adapters/print-files.js";
import type { CourierDesk } from "../adapters/couriers.js";
import type { PushSender } from "../adapters/push.js";
import type { SmsSender } from "../adapters/sms.js";
import type { Verifier } from "../adapters/verification.js";
import type { Config } from "../config.js";
import type { SessionCache } from "./auth.js";
import type { Database, KycState, UserRoles } from "./db.js";
import type { EventBus } from "./events.js";
import { AppError } from "./errors.js";

export type ClientKind = "web" | "app" | "delivery";

export interface ClientInfo {
  kind: ClientKind;
  version: string | null;
}

export interface AuthContext {
  userId: ObjectId;
  sessionId: ObjectId;
  roles: UserRoles;
  kyc: { base?: KycState; vendor?: KycState; delivery?: KycState };
}

export interface IdempotencyState {
  key: string;
  owned: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    db: Database | null;
    events: EventBus;
    sms: SmsSender;
    email: EmailSender;
    geocoder: Geocoder;
    photos: PhotoStore;
    /** Post photos; a separate bucket from profile photos. */
    media: PhotoStore;
    /** Aadhaar, PAN, face and GSTIN checks. */
    verifier: Verifier;
    /** Customer payments and refunds. */
    payments: PaymentGateway;
    /** Vendor withdrawals. */
    payouts: PayoutGateway;
    /** Customers' print files, private. */
    printFiles: PrintFileStore;
    /** Photos sent in chats, private. */
    chatPhotos: ChatPhotoStore;
    /** Courier companies; null when none is set up. */
    couriers: CourierDesk | null;
    /** Phone notifications to the apps. */
    push: PushSender;
    authCache: SessionCache;
  }

  interface FastifyRequest {
    client: ClientInfo | null;
    auth: AuthContext | null;
    /** Set by `requireRuxstar` for staff limited to some modules or cities. */
    staffLimits: StaffLimits | null;
    idempotency: IdempotencyState | null;
  }
}

export function requireDatabase(db: Database | null): Database {
  if (!db) throw new AppError("NOT_READY", "The database is not configured.");
  if (!db.ready) throw new AppError("NOT_READY", "Still connecting. Try again in a few seconds.");
  return db;
}
