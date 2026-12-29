import type { ShiprocketSettings } from "./adapters/couriers.js";
import type { OneSignalSettings } from "./adapters/push.js";

export type RuxstarEnv = "dev" | "staging" | "prod";

export interface Config {
  env: RuxstarEnv;
  port: number;
  logLevel: string;
  revision: string;
  mongo: { uri: string; db: string } | null;
  jwtSecret: Uint8Array | null;
  corsOrigins: string[];
  cookieDomain: string | undefined;
  minVersions: { app: string | null; delivery: string | null };
  /** `log` prints codes to the terminal and is refused in prod. */
  otp: { provider: "log" | "msg91"; msg91: { authKey: string; templateId: string; senderId?: string } | null };
  /** Texts per India day before the log warns. Sending carries on past it. */
  smsDailyLimit: number;
  /** `log` prints email codes to the terminal and is refused in prod. */
  email: {
    provider: "log" | "smtp";
    smtp: { host: string; port: number; user: string; pass: string; from: string } | null;
  };
  /** Profile photos. Null leaves uploads off; they answer PHOTO_UNAVAILABLE. */
  photos: BucketSettings | null;
  /** Post photos, in their own public bucket. Null leaves post photos off. */
  media: BucketSettings | null;
  /**
   * How long one instance trusts a checked session before reading it again. A logout or role change
   * on another instance can take this long to apply; 0 checks every request.
   */
  authCacheSeconds: number;
  /** The website, for links the API hands out (profile QR codes, the DigiLocker return page). */
  siteUrl: string;
  /** `fake` passes every check without calling Cashfree, for tests and local runs; refused in prod. */
  kyc: { provider: "fake" | "cashfree"; cashfree: CashfreeSettings | null; redirectUrl: string };
  /** AES-256 key that seals vendors' bank account numbers. Null leaves bank accounts off; UPI still works. */
  payoutKey: Buffer | null;
  /** Customer payments. `fake` marks orders paid from a test button and is refused in prod; Cashfree without keys takes no payments. */
  payments: { provider: "fake" | "cashfree"; cashfree: CashfreeSettings | null };
  /** Vendor withdrawals. `fake` settles them in memory and is refused in prod; Cashfree without keys sends none. */
  payouts: { provider: "fake" | "cashfree"; cashfree: CashfreeSettings | null };
  /**
   * This API's public origin, for the links Cashfree calls back (payment webhooks and returns).
   * Null on a laptop, where Cashfree cannot reach it; payments are then confirmed when the payer comes back.
   */
  apiUrl: string | null;
  /** Customers' print files, in a private bucket. Null leaves print orders off. */
  printFiles: { bucket: string } | null;
  /** Photos sent in chats, in a private bucket. Null leaves chat photos off; text and shared posts still work. */
  chatPhotos: { bucket: string } | null;
  /**
   * Cloud Scheduler's service account, which alone may run the order timers at /jobs/orders, and the audience its
   * Google ID token carries (API_URL). Null leaves the route off; orders still catch up whenever they are opened.
   */
  jobs: { invoker: string; audience: string } | null;
  /** Phone notifications. Null sends none; the notifications screen still fills up. */
  push: OneSignalSettings | null;
  /** Courier companies, booked on a live Shiprocket account. Null books none. */
  shiprocket: ShiprocketSettings | null;
  /** Google Routes API key for the rider's map. Null routes with OSRM's public server, then straight lines. */
  googleRoutesKey: string | null;
}

export interface CashfreeSettings {
  clientId: string;
  clientSecret: string;
  env: "sandbox" | "production";
  apiVersion: string;
  /** Cashfree's public key (PEM). With it, requests are signed and need no allow-listed IP. */
  publicKey: string | null;
}

export interface BucketSettings {
  bucket: string;
  publicBaseUrl: string;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

const SEMVER = /^\d+\.\d+\.\d+$/;
const ENVS: readonly RuxstarEnv[] = ["dev", "staging", "prod"];

type Env = Record<string, string | undefined>;

const read = (env: Env, key: string): string | undefined => {
  const value = env[key]?.trim();
  return value ? value : undefined;
};

/** Messages name the variable, never its value. */
export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];

  const ruxstarEnv = read(env, "RUXSTAR_ENV") ?? (env.NODE_ENV === "production" ? "prod" : "dev");
  if (!ENVS.includes(ruxstarEnv as RuxstarEnv)) problems.push("RUXSTAR_ENV must be dev, staging or prod");

  const port = Number(read(env, "PORT") ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT must be a whole number from 1 to 65535");

  const mongoUri = read(env, "MONGODB_URI");
  const mongoDb = read(env, "MONGODB_DB");
  if (mongoUri && !mongoDb) problems.push("MONGODB_DB is required when MONGODB_URI is set");
  if (mongoDb && !mongoUri) problems.push("MONGODB_URI is required when MONGODB_DB is set");
  if (mongoDb && !/^[A-Za-z0-9_-]{1,38}$/.test(mongoDb)) problems.push("MONGODB_DB may only use letters, digits, _ and -");

  const jwt = read(env, "JWT_SECRET");
  if (jwt && jwt.length < 32) problems.push("JWT_SECRET must be at least 32 characters");

  const minApp = read(env, "MIN_APP_VERSION") ?? null;
  const minDelivery = read(env, "MIN_DELIVERY_APP_VERSION") ?? null;
  if (minApp && !SEMVER.test(minApp)) problems.push("MIN_APP_VERSION must look like 1.2.3");
  if (minDelivery && !SEMVER.test(minDelivery)) problems.push("MIN_DELIVERY_APP_VERSION must look like 1.2.3");

  const corsOrigins = (read(env, "CORS_ORIGINS") ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  for (const origin of corsOrigins) {
    if (!/^https?:\/\/[^/\s]+$/.test(origin)) problems.push("CORS_ORIGINS must be origins like https://ruxstar.com, comma separated");
  }

  const otpProvider = read(env, "OTP_PROVIDER") ?? (ruxstarEnv === "prod" ? "msg91" : "log");
  if (otpProvider !== "log" && otpProvider !== "msg91") problems.push("OTP_PROVIDER must be log or msg91");
  if (otpProvider === "log" && ruxstarEnv === "prod") problems.push("OTP_PROVIDER=log is not allowed in prod");
  const msg91Key = read(env, "MSG91_AUTH_KEY");
  const msg91Template = read(env, "MSG91_TEMPLATE_ID");
  const msg91Sender = read(env, "MSG91_SENDER_ID");

  const smsDailyLimit = Number(read(env, "SMS_DAILY_LIMIT") ?? 5000);
  if (!Number.isInteger(smsDailyLimit) || smsDailyLimit < 1) problems.push("SMS_DAILY_LIMIT must be a whole number above 0");

  const emailProvider = read(env, "EMAIL_PROVIDER") ?? (ruxstarEnv === "prod" ? "smtp" : "log");
  if (emailProvider !== "log" && emailProvider !== "smtp") problems.push("EMAIL_PROVIDER must be log or smtp");
  if (emailProvider === "log" && ruxstarEnv === "prod") problems.push("EMAIL_PROVIDER=log is not allowed in prod");
  const smtpHost = read(env, "SMTP_HOST");
  const smtpPort = Number(read(env, "SMTP_PORT") ?? 587);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) problems.push("SMTP_PORT must be a whole number from 1 to 65535");
  const smtpUser = read(env, "SMTP_USER");
  const smtpPass = read(env, "SMTP_PASS");
  const emailFrom = read(env, "EMAIL_FROM") ?? smtpUser;

  const bucketOf = (nameKey: string, urlKey: string, example: string): BucketSettings | null => {
    const bucket = read(env, nameKey);
    if (bucket && !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket)) problems.push(`${nameKey} must be a bucket name like ${example}`);
    const publicBaseUrl = read(env, urlKey)?.replace(/\/+$/, "");
    if (publicBaseUrl && !/^https:\/\/[^\s]+$/.test(publicBaseUrl)) problems.push(`${urlKey} must start with https://`);
    return bucket ? { bucket, publicBaseUrl: publicBaseUrl ?? `https://storage.googleapis.com/${bucket}` } : null;
  };
  const photos = bucketOf("GCS_BUCKET", "GCS_PUBLIC_BASE_URL", "ruxstar-profile-pictures");
  const media = bucketOf("GCS_MEDIA_BUCKET", "GCS_MEDIA_PUBLIC_BASE_URL", "ruxstar-post-media");

  const authCacheSeconds = Number(read(env, "AUTH_CACHE_SECONDS") ?? 30);
  if (!Number.isInteger(authCacheSeconds) || authCacheSeconds < 0 || authCacheSeconds > 300) {
    problems.push("AUTH_CACHE_SECONDS must be a whole number from 0 to 300");
  }

  const siteUrl = (read(env, "SITE_URL") ?? "https://ruxstar.com").replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+$/.test(siteUrl)) problems.push("SITE_URL must be an origin like https://ruxstar.com");

  const cfId = read(env, "CASHFREE_CLIENT_ID");
  const cfSecret = read(env, "CASHFREE_CLIENT_SECRET");
  const cfEnv = read(env, "CASHFREE_ENV") ?? "sandbox";
  if (cfEnv !== "sandbox" && cfEnv !== "production") problems.push("CASHFREE_ENV must be sandbox or production");
  const kycProvider = read(env, "KYC_PROVIDER") ?? (cfId && cfSecret ? "cashfree" : ruxstarEnv === "prod" ? "cashfree" : "fake");
  if (kycProvider !== "fake" && kycProvider !== "cashfree") problems.push("KYC_PROVIDER must be fake or cashfree");
  if (kycProvider === "fake" && ruxstarEnv === "prod") problems.push("KYC_PROVIDER=fake is not allowed in prod");
  const kycRedirect = read(env, "KYC_REDIRECT_URL") ?? `${siteUrl}/kyc/done`;
  const localRedirect = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(kycRedirect) && ruxstarEnv !== "prod";
  if (!/^https:\/\/[^\s]+$/.test(kycRedirect) && !localRedirect) problems.push("KYC_REDIRECT_URL must start with https://");

  const payoutKeyText = read(env, "PAYOUT_ENCRYPTION_KEY");
  const payoutKey = payoutKeyText ? Buffer.from(payoutKeyText, "base64") : null;
  if (payoutKey && payoutKey.length !== 32) problems.push("PAYOUT_ENCRYPTION_KEY must be 32 bytes, base64 encoded");

  // Older .env files carry notes after these values ("sandbox   # or production"); none of them can contain a #.
  const plain = (key: string) => read(env, key)?.replace(/\s+#.*$/, "") || undefined;
  const pgId = read(env, "CASHFREE_PG_CLIENT_ID");
  const pgSecret = read(env, "CASHFREE_PG_SECRET");
  const pgEnv = plain("CASHFREE_PG_ENV") ?? "sandbox";
  if (pgEnv !== "sandbox" && pgEnv !== "production") problems.push("CASHFREE_PG_ENV must be sandbox or production");
  const paymentsProvider = plain("PAYMENTS_PROVIDER") ?? (pgId && pgSecret ? "cashfree" : ruxstarEnv === "prod" ? "cashfree" : "fake");
  if (paymentsProvider !== "fake" && paymentsProvider !== "cashfree") problems.push("PAYMENTS_PROVIDER must be fake or cashfree");
  if (paymentsProvider === "fake" && ruxstarEnv === "prod") problems.push("PAYMENTS_PROVIDER=fake is not allowed in prod");

  const payoutId = read(env, "CASHFREE_PAYOUT_CLIENT_ID");
  const payoutSecret = read(env, "CASHFREE_PAYOUT_SECRET");
  const payoutEnv = plain("CASHFREE_PAYOUT_ENV") ?? "sandbox";
  if (payoutEnv !== "sandbox" && payoutEnv !== "production") problems.push("CASHFREE_PAYOUT_ENV must be sandbox or production");
  if (!payoutId !== !payoutSecret) problems.push("CASHFREE_PAYOUT_CLIENT_ID and CASHFREE_PAYOUT_SECRET go together");
  const payoutsProvider = plain("PAYOUTS_PROVIDER") ?? (payoutId && payoutSecret ? "cashfree" : ruxstarEnv === "prod" ? "cashfree" : "fake");
  if (payoutsProvider !== "fake" && payoutsProvider !== "cashfree") problems.push("PAYOUTS_PROVIDER must be fake or cashfree");
  if (payoutsProvider === "fake" && ruxstarEnv === "prod") problems.push("PAYOUTS_PROVIDER=fake is not allowed in prod");

  const apiUrl = read(env, "API_URL")?.replace(/\/+$/, "") ?? null;
  if (apiUrl && !/^https:\/\/[^/\s]+$/.test(apiUrl)) problems.push("API_URL must be an https origin like https://api.ruxstar.com");

  const printBucket = read(env, "GCS_PRINT_BUCKET");
  if (printBucket && !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(printBucket)) problems.push("GCS_PRINT_BUCKET must be a bucket name like ruxstar-print-files");
  const chatBucket = read(env, "GCS_CHAT_BUCKET");
  if (chatBucket && !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(chatBucket)) problems.push("GCS_CHAT_BUCKET must be a bucket name like ruxstar-chat-media");
  const jobsInvoker = read(env, "JOBS_INVOKER");
  if (jobsInvoker && !/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(jobsInvoker)) problems.push("JOBS_INVOKER must be a service account email");
  if (jobsInvoker && !apiUrl) problems.push("JOBS_INVOKER needs API_URL, the audience of the scheduler's token");
  const oneSignalApp = read(env, "ONESIGNAL_APP_ID");
  const oneSignalKey = read(env, "ONESIGNAL_API_KEY");
  if (oneSignalApp && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(oneSignalApp)) {
    problems.push("ONESIGNAL_APP_ID must be the app's id, a UUID from OneSignal's Keys & IDs");
  }
  if (!oneSignalApp !== !oneSignalKey) problems.push("ONESIGNAL_APP_ID and ONESIGNAL_API_KEY go together");

  const shipEmail = read(env, "SHIPROCKET_EMAIL");
  const shipPassword = read(env, "SHIPROCKET_PASSWORD");
  const shipToken = read(env, "SHIPROCKET_WEBHOOK_TOKEN");
  const shiprocket = shipEmail && shipPassword && shipToken ? { email: shipEmail, password: shipPassword, hookToken: shipToken } : null;
  if (!shiprocket && (shipEmail || shipPassword || shipToken)) problems.push("SHIPROCKET_EMAIL, SHIPROCKET_PASSWORD and SHIPROCKET_WEBHOOK_TOKEN go together");
  if (shipToken && shipToken.length < 24) problems.push("SHIPROCKET_WEBHOOK_TOKEN must be at least 24 characters");

  if (problems.length) throw new ConfigError(problems);

  return {
    env: ruxstarEnv as RuxstarEnv,
    port,
    logLevel: read(env, "LOG_LEVEL") ?? "info",
    revision: read(env, "K_REVISION") ?? "local",
    mongo: mongoUri && mongoDb ? { uri: mongoUri, db: mongoDb } : null,
    jwtSecret: jwt ? new TextEncoder().encode(jwt) : null,
    corsOrigins,
    cookieDomain: read(env, "COOKIE_DOMAIN"),
    minVersions: { app: minApp, delivery: minDelivery },
    otp: {
      provider: otpProvider as "log" | "msg91",
      msg91:
        msg91Key && msg91Template
          ? { authKey: msg91Key, templateId: msg91Template, ...(msg91Sender ? { senderId: msg91Sender } : {}) }
          : null,
    },
    smsDailyLimit,
    email: {
      provider: emailProvider as "log" | "smtp",
      smtp:
        smtpHost && smtpUser && smtpPass && emailFrom
          ? { host: smtpHost, port: smtpPort, user: smtpUser, pass: smtpPass, from: emailFrom }
          : null,
    },
    photos,
    media,
    authCacheSeconds,
    siteUrl,
    kyc: {
      provider: kycProvider as "fake" | "cashfree",
      cashfree:
        cfId && cfSecret
          ? {
              clientId: cfId,
              clientSecret: cfSecret,
              env: cfEnv as "sandbox" | "production",
              apiVersion: read(env, "CASHFREE_API_VERSION") ?? "2024-12-01",
              publicKey: read(env, "CASHFREE_PUBLIC_KEY")?.replace(/\\n/g, "\n") ?? null,
            }
          : null,
      redirectUrl: kycRedirect,
    },
    payoutKey,
    payments: {
      provider: paymentsProvider as "fake" | "cashfree",
      cashfree:
        pgId && pgSecret
          ? { clientId: pgId, clientSecret: pgSecret, env: pgEnv as "sandbox" | "production", apiVersion: plain("CASHFREE_PG_API_VERSION") ?? "2023-08-01", publicKey: null }
          : null,
    },
    payouts: {
      provider: payoutsProvider as "fake" | "cashfree",
      cashfree:
        payoutId && payoutSecret
          ? {
              clientId: payoutId,
              clientSecret: payoutSecret,
              env: payoutEnv as "sandbox" | "production",
              apiVersion: plain("CASHFREE_PAYOUT_API_VERSION") ?? "2024-01-01",
              publicKey: read(env, "CASHFREE_PAYOUT_PUBLIC_KEY")?.replace(/\\n/g, "\n") ?? null,
            }
          : null,
    },
    apiUrl,
    printFiles: printBucket ? { bucket: printBucket } : null,
    chatPhotos: chatBucket ? { bucket: chatBucket } : null,
    jobs: jobsInvoker && apiUrl ? { invoker: jobsInvoker, audience: apiUrl } : null,
    push: oneSignalApp && oneSignalKey ? { appId: oneSignalApp, apiKey: oneSignalKey } : null,
    shiprocket,
    googleRoutesKey: read(env, "GOOGLE_ROUTES_API_KEY") ?? null,
  };
}
