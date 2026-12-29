import type { CourierDesk } from "../src/adapters/couriers.js";
import type { FakeGateway } from "../src/adapters/payments.js";
import { PAID_MODULES, paymentsOf, type PaidModule } from "../src/modules/payments/registry.js";
import { randomBytes, randomInt } from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import type { ChatPhotoStore } from "../src/adapters/chat-photos.js";
import type { EmailSender } from "../src/adapters/email.js";
import type { Geocoder } from "../src/adapters/geocoder.js";
import type { PhotoStore } from "../src/adapters/photos.js";
import type { PrintFileStore } from "../src/adapters/print-files.js";
import type { PushMessage, PushSender } from "../src/adapters/push.js";
import type { SmsSender } from "../src/adapters/sms.js";
import { FakeVerifier, type Verifier } from "../src/adapters/verification.js";
import { MongoClient, ObjectId } from "mongodb";
import { buildApp, type App } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { signAccessToken } from "../src/platform/auth.js";
import { createDatabase, Database, stamp, type UserRoles } from "../src/platform/db.js";
import { AppError } from "../src/platform/errors.js";
import { ensurePlatformIndexes, seedModuleSettings } from "../src/platform/indexes.js";

/** Stands in for Cloud Scheduler's Google ID token on /jobs routes. */
export const JOB_TOKEN = "test-job-token";

/**
 * A client for building every index at once. Hundreds of builds queue for connections, and that wait is capped by
 * server selection's limit, not timeoutMS, so the app's client runs out of time on the last ones.
 */
export const indexBuilder = (uri: string, dbName: string) =>
  new Database(() => new MongoClient(uri, { appName: "ruxstar-test-setup", maxPoolSize: 50, serverSelectionTimeoutMS: 120_000, timeoutMS: 120_000 }), dbName);

export interface Stack {
  app: App;
  db: Database;
  mongoUri: string;
  /** The last code texted to each number, keyed by E.164. */
  texts: Map<string, string>;
  /** Every text sent, and a switch that makes the next send fail like a provider outage. */
  sms: { sent: number; failNext: boolean };
  /** The last code emailed to each address. */
  emails: Map<string, string>;
  /** Saved photos by object key; deleted keys are removed. */
  photos: Map<string, Buffer>;
  /** Saved post photos by object key, in their own bucket. */
  media: Map<string, Buffer>;
  /** Customers' print files by key, and the keys whose 30-day countdown started. */
  printFiles: { objects: Map<string, Buffer>; expiring: Set<string> };
  /** Photos sent in chats by key, in their private bucket. */
  chatPhotos: Map<string, Buffer>;
  /** Phone notifications sent, and tokens that answer as removed apps. */
  pushes: { sent: PushMessage[]; uninstalled: Set<string> };
  /** Where typed addresses are, by the exact query the geocoder is asked; others are not found. */
  places: Map<string, { lat: number; lng: number }>;
  stop: () => Promise<void>;
}

/**
 * A real replica set, because transactions need one. Sessions are checked on every request unless
 * `authCacheSeconds` is given, since most tests change the database directly between requests.
 */
export const HOOK_TOKEN = "courier-hook-token-for-tests";

export async function startStack(
  extend?: (app: App) => void,
  { rateLimit = false, authCacheSeconds = 0, verifier, couriers }: { rateLimit?: boolean; authCacheSeconds?: number; verifier?: Verifier; couriers?: CourierDesk } = {},
): Promise<Stack> {
  // Many test files start their own mongod at once; the default 10 s launch limit is too short under that load.
  const replSet = await MongoMemoryReplSet.create({
    instanceOpts: [{ storageEngine: "wiredTiger", launchTimeout: 120_000 }],
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  const config = loadConfig({
    RUXSTAR_ENV: "dev",
    JWT_SECRET: "test-secret-that-is-long-enough-123456",
    MONGODB_URI: replSet.getUri(),
    MONGODB_DB: "ruxstar_test",
    MIN_APP_VERSION: "2.0.0",
    AUTH_CACHE_SECONDS: String(authCacheSeconds),
    PAYOUT_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    ...(couriers ? { SHIPROCKET_EMAIL: "ship@example.com", SHIPROCKET_PASSWORD: "x", SHIPROCKET_WEBHOOK_TOKEN: HOOK_TOKEN } : {}),
  });
  const db = createDatabase(config.mongo!.uri, config.mongo!.db);
  await db.client.connect();
  const builder = indexBuilder(config.mongo!.uri, config.mongo!.db);
  try {
    await ensurePlatformIndexes(builder);
  } finally {
    await builder.close();
  }
  await seedModuleSettings(db);
  db.ready = true;

  const texts = new Map<string, string>();
  const smsLog = { sent: 0, failNext: false };
  const sms: SmsSender = {
    sendOtp: async (phone, code) => {
      if (smsLog.failNext) {
        smsLog.failNext = false;
        throw new AppError("SMS_UNAVAILABLE");
      }
      smsLog.sent++;
      texts.set(phone, code);
    },
  };
  const emails = new Map<string, string>();
  const email: EmailSender = { sendCode: async (to, code) => void emails.set(to, code) };
  const places = new Map<string, { lat: number; lng: number }>([
    // Where the tests that type an address without a pin have it delivered.
    ["Flat 302, Green Towers, Madhapur, Hyderabad, 500081", { lat: 17.4483, lng: 78.3915 }],
  ]);
  const geocoder: Geocoder = { cityAt: async () => "Hyderabad", locate: async (query) => places.get(query) ?? null };
  const fakeBucket = (host: string) => {
    const objects = new Map<string, Buffer>();
    const store: PhotoStore = {
      save: async (key, data) => {
        objects.set(key, data);
        return `https://${host}/${key}`;
      },
      remove: async (key) => void objects.delete(key),
    };
    return { objects, store };
  };
  const profilePhotos = fakeBucket("photos.test");
  const postMedia = fakeBucket("media.test");
  const printFiles = { objects: new Map<string, Buffer>(), expiring: new Set<string>() };
  const printStore: PrintFileStore = {
    save: async (key, data) => void printFiles.objects.set(key, data),
    read: async (key) => {
      const data = printFiles.objects.get(key);
      if (!data) throw new AppError("FILES_UNAVAILABLE");
      return data;
    },
    expire: async (key) => void printFiles.expiring.add(key),
    remove: async (key) => void printFiles.objects.delete(key),
  };
  const chatPhotos = new Map<string, Buffer>();
  const chatStore: ChatPhotoStore = {
    save: async (key, data) => void chatPhotos.set(key, data),
    read: async (key) => {
      const data = chatPhotos.get(key);
      if (!data) throw new AppError("PHOTO_UNAVAILABLE");
      return data;
    },
    remove: async (key) => void chatPhotos.delete(key),
  };
  /** Phone notifications "sent"; tokens in `uninstalled` answer as removed apps. */
  const pushes = { sent: [] as PushMessage[], uninstalled: new Set<string>() };
  const push: PushSender = {
    send: async (messages) => {
      pushes.sent.push(...messages);
      return messages.map((m) => m.to).filter((to) => pushes.uninstalled.has(to));
    },
  };
  const app = await buildApp({
    config,
    db,
    logger: false,
    sms,
    email,
    geocoder,
    photos: profilePhotos.store,
    media: postMedia.store,
    printFiles: printStore,
    chatPhotos: chatStore,
    couriers: couriers ?? null,
    push,
    riderPush: push,
    jobAuth: async (token) => token === JOB_TOKEN,
    rateLimit,
    verifier: verifier ?? new FakeVerifier(),
  });
  extend?.(app);
  await app.ready();

  return {
    app,
    db,
    mongoUri: config.mongo!.uri,
    texts,
    sms: smsLog,
    emails,
    photos: profilePhotos.objects,
    media: postMedia.objects,
    printFiles,
    chatPhotos,
    pushes,
    places,
    stop: async () => {
      await app.close();
      await replSet.stop();
    },
  };
}

export async function signIn(stack: Stack, roles: UserRoles = {}, status: "active" | "locked" = "active") {
  const userId = new ObjectId();
  const sessionId = new ObjectId();
  await stack.db.users.insertOne({ _id: userId, phone: `+919${randomInt(1e8, 1e9)}`, status, roles, kyc: {}, ...stamp() });
  await stack.db.sessions.insertOne({
    _id: sessionId,
    userId,
    client: "web",
    expiresAt: new Date(Date.now() + 86_400_000),
    revokedAt: null,
    ...stamp(),
  });
  const token = await signAccessToken(stack.app.config.jwtSecret!, { userId, sessionId, client: "web" });
  return { userId, sessionId, token };
}

export const web = (token?: string, extra: Record<string, string> = {}) => ({
  "x-client": "web",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
  ...extra,
});

/** Lets an unpaid checkout run out, then has its payment come through after all, seen by several checks at once. */
export async function paysLate(stack: Stack, key: PaidModule["key"], id: string) {
  const m = PAID_MODULES.find((x) => x.key === key)!;
  const read = async () => (await m.coll(stack.db).findOne({ _id: new ObjectId(id) }))!;
  const sync = async () => m.sync(stack.app, stack.db, await read());
  const gateway = stack.app.payments as FakeGateway;
  const gatewayOrderId = paymentsOf(await read())[0]!.gatewayOrderId;
  gateway.orders.get(gatewayOrderId)!.status = "expired";
  await sync();
  const expired = (await read()).status;
  gateway.markPaid(gatewayOrderId);
  await Promise.allSettled([sync(), sync(), sync()]);
  await sync();
  const doc = await read();
  const refunds = doc.refunds ?? (doc.refund ? [doc.refund] : []);
  const payments = await stack.db.ledgerEntries.distinct("txnId", { "source.id": doc._id });
  return { expired, status: doc.status, refunds: refunds.length, txns: payments.length };
}
