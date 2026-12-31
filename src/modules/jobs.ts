import type { FastifyPluginAsync } from "fastify";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Config } from "../config.js";
import { requireDatabase } from "../platform/context.js";
import { AppError } from "../platform/errors.js";
import { sweepAppointments } from "./appointments/orders.js";
import { sweepCoaching } from "./coaching/orders.js";
import { sweepAuto } from "./delivery/auto.js";
import { sweepRiderPay } from "./delivery/pay.js";
import { sweepOffers } from "./delivery/trips.js";
import { sweepEvents } from "./events/orders.js";
import { sweepGigs } from "./gigs/orders.js";
import { sweepHalls } from "./halls/orders.js";
import { sweepGym } from "./gym/orders.js";
import { sweepLatePayments } from "./payments/registry.js";
import { sweepOrders, sweepPrintFiles } from "./pod/order-rules.js";
import { sweepShop } from "./shop/orders.js";
import { runInstitutionShares } from "./social/institution-shares.js";
import { sweepStays } from "./stays/orders.js";
import { sweepTurf } from "./turf/orders.js";
import { sweepPayouts } from "./vendor/payouts.js";
import { sweepLate } from "./ruxstar/case-work.js";

/** Whether a bearer token is the scheduler's. */
export type JobAuth = (token: string) => Promise<boolean>;

const GOOGLE_KEYS = "https://www.googleapis.com/oauth2/v3/certs";

/** Cloud Scheduler signs each call with a Google ID token for its service account. */
export function googleJobAuth(config: Config): JobAuth | null {
  if (!config.jobs) return null;
  const { invoker, audience } = config.jobs;
  const keys = createRemoteJWKSet(new URL(GOOGLE_KEYS));
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, keys, { issuer: ["https://accounts.google.com", "accounts.google.com"], audience });
      return payload.email === invoker && payload.email_verified === true;
    } catch {
      return false;
    }
  };
}

/**
 * Timed work, called by Cloud Scheduler. Outside /v1: no app calls it, so there is no X-Client header.
 * Each run is safe to repeat, and safe alongside the reads that catch orders up on their own.
 */
export function jobs(auth: JobAuth | null): FastifyPluginAsync {
  return async (app) => {
    app.post("/jobs/orders", { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, async (request) => {
      if (!auth) throw new AppError("NOT_FOUND");
      const header = request.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token || !(await auth(token))) throw new AppError("UNAUTHENTICATED");
      const db = requireDatabase(app.db);
      const offers = await sweepOffers(app, db);
      const auto = await sweepAuto(app, db);
      const counts = await sweepOrders(app, db);
      const riderPay = await sweepRiderPay(db);
      const events = await sweepEvents(app, db);
      const coaching = await sweepCoaching(app, db);
      const turf = await sweepTurf(app, db);
      const stays = await sweepStays(app, db);
      const shop = await sweepShop(app, db);
      const gigs = await sweepGigs(app, db);
      const appts = await sweepAppointments(app, db);
      const halls = await sweepHalls(app, db);
      const gym = await sweepGym(app, db);
      const latePayments = await sweepLatePayments(app, db);
      const payouts = await sweepPayouts(app, db);
      const printFiles = await sweepPrintFiles(app, db);
      const late = await sweepLate(app, db);
      request.log.info(
        { job: "orders", ...counts, ...late, printFiles, ...events, ...coaching, ...turf, ...stays, ...shop, ...gigs, ...appts, ...halls, ...gym, latePayments, riderPay, payouts, offers, auto },
        "Order, ticket, class, slot, stay, shop, freelance, appointment, hall and gym timers, renewal reminders, delivery offers, partners' pay, payouts and expired print files swept",
      );
      return { ok: true, ...counts, ...late, printFiles, ...events, ...coaching, ...turf, ...stays, ...shop, ...gigs, ...appts, ...halls, ...gym, latePayments, riderPay, payouts, offers, auto };
    });

    /** Every minute: rider offers that ran out and the next turn of automatic delivery, so a ready order isn't left waiting. */
    app.post("/jobs/deliveries", { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, async (request) => {
      if (!auth) throw new AppError("NOT_FOUND");
      const header = request.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token || !(await auth(token))) throw new AppError("UNAUTHENTICATED");
      const db = requireDatabase(app.db);
      const offers = await sweepOffers(app, db);
      const auto = await sweepAuto(app, db);
      request.log.info({ job: "deliveries", offers, auto }, "Delivery offers and automatic deliveries moved on");
      return { ok: true, offers, auto };
    });

    /** Daily: institutions' share of Ruxstar's commission on their students' purchases, and month closes. */
    app.post("/jobs/institutions", { schema: { hide: true }, config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, async (request) => {
      if (!auth) throw new AppError("NOT_FOUND");
      const header = request.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token || !(await auth(token))) throw new AppError("UNAUTHENTICATED");
      const counts = await runInstitutionShares(app, requireDatabase(app.db));
      request.log.info({ job: "institutions", ...counts }, "Institution shares booked and months closed");
      return { ok: true, ...counts };
    });
  };
}
