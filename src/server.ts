import { buildApp } from "./app.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { migrateCommunities } from "./modules/social/communities.js";
import { createDatabase } from "./platform/db.js";
import { ensurePlatformIndexes, seedModuleSettings } from "./platform/indexes.js";

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const db = config.mongo ? createDatabase(config.mongo.uri, config.mongo.db) : null;
const app = await buildApp({ config, db });

if (!db) app.log.warn("MONGODB_URI and MONGODB_DB are not set. Only /health works until they are.");
if (!config.jwtSecret) app.log.warn("JWT_SECRET is not set. Every signed-in route will return 401.");

type ServerSeen = { type: string; roundTripTime?: number; error?: { message?: string } | null };

/** What the driver last saw of each server when selection gave up, so a failed start says why. */
function serversOf(err: unknown) {
  const servers = (err as { reason?: { servers?: Map<string, ServerSeen> } }).reason?.servers;
  return servers ? [...servers].map(([address, s]) => ({ address, type: s.type, rttMs: Math.round(s.roundTripTime ?? -1), error: s.error?.message })) : undefined;
}

/** Per operation while building indexes and seeding; requests keep the client's own limit. */
const SETUP_TIMEOUT_MS = 120_000;

/** Connects and builds the indexes once. A failed client is swapped for a new one before the next try. */
async function setUpDatabase(database: NonNullable<typeof db>, attempt: number): Promise<boolean> {
  const started = Date.now();
  let step = "connect";
  try {
    await database.client.connect();
    const setup = database.withTimeout(SETUP_TIMEOUT_MS);
    // The unique index on module must exist before seeding, or two instances starting together can insert twins.
    step = "indexes";
    await ensurePlatformIndexes(setup);
    step = "seed";
    await seedModuleSettings(setup);
    // Reads cope with communities it hasn't reached yet, so a failure is logged and the next start tries again.
    await migrateCommunities(setup).then(
      (done) => app.log.info(done, "Communities migrated"),
      (err: unknown) => app.log.error({ error: (err as Error).message }, "Communities not migrated"),
    );
    database.ready = true;
    app.log.info({ db: config.mongo!.db, attempt, ms: Date.now() - started }, "Database ready");
    return true;
  } catch (err) {
    const { name, message } = err as Error;
    const cause = (err as { cause?: Error }).cause;
    app.log.error(
      { attempt, error: name, step, ms: Date.now() - started, servers: serversOf(err), cause: cause ? `${cause.name}: ${cause.message}` : undefined },
      `Database setup failed: ${message}. Retrying with a new connection`,
    );
    database.renew();
    return false;
  }
}

/** On Cloud Run, after this many tries the instance exits so a fresh one starts with full CPU. */
const CLOUD_RUN_TRIES = 5;

/** Keeps trying with backoff. A failed first connect must not leave the instance unready forever. */
async function keepSettingUp(database: NonNullable<typeof db>) {
  for (let attempt = 2; ; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(30, 2 ** (attempt - 1)) * 1000).unref());
    if (await setUpDatabase(database, attempt)) return;
    // Throttled CPU between requests can starve every retry; one instance stayed unready for six hours that way.
    if (process.env.K_SERVICE && attempt >= CLOUD_RUN_TRIES) {
      app.log.error({ attempt }, "Database still not ready. Exiting so Cloud Run starts a new instance");
      process.exit(1);
    }
  }
}

// Cloud Run gives the container full CPU only until the port opens, then throttles it between requests,
// which starves a background TLS handshake. So the first try runs before listening; later ones run behind /ready.
if (db && !(await setUpDatabase(db, 1))) void keepSettingUp(db);

await app.listen({ port: config.port, host: "0.0.0.0" });

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "Shutting down");
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
