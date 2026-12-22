import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import account from "./account/index.js";
import { apptRoutes } from "./appointments/index.js";
import coaching from "./coaching/index.js";
import delivery from "./delivery/index.js";
import employment from "./employment/index.js";
import events from "./events/index.js";
import gigs from "./gigs/index.js";
import halls from "./halls/index.js";
import gym from "./gym/index.js";
import grocery from "./grocery/index.js";
import kyc from "./kyc/index.js";
import notifications from "./notifications/index.js";
import pod from "./pod/index.js";
import ruxstar from "./ruxstar/index.js";
import shop from "./shop/index.js";
import social from "./social/index.js";
import stays from "./stays/index.js";
import support from "./support/index.js";
import turf from "./turf/index.js";
import vendor from "./vendor/index.js";

/** The 20 resources, each mounted at `/v1/<name>`. A module is added here once it has routes. */
export const RESOURCES = [
  "account",
  "kyc",
  "social",
  "notifications",
  "vendor",
  "pod",
  "events",
  "coaching",
  "stays",
  "turf",
  "shop",
  "grocery",
  "gigs",
  "salon",
  "clinic",
  "halls",
  "gym",
  "employment",
  "delivery",
  "ledger",
  "support",
  "ruxstar",
] as const;

export type Resource = (typeof RESOURCES)[number];

const MODULES: Partial<Record<Resource, FastifyPluginAsync>> = {
  account,
  kyc,
  social,
  notifications,
  vendor,
  pod,
  events,
  coaching,
  stays,
  turf,
  shop,
  grocery: grocery as FastifyPluginAsync,
  gigs,
  salon: apptRoutes("salon") as FastifyPluginAsync,
  clinic: apptRoutes("clinic") as FastifyPluginAsync,
  halls,
  gym,
  employment,
  delivery,
  support,
  ruxstar,
};

export async function registerModules(app: FastifyInstance) {
  for (const resource of RESOURCES) {
    const plugin = MODULES[resource];
    if (plugin) await app.register(plugin, { prefix: `/v1/${resource}` });
  }
}
