import type { FastifyRequest } from "fastify";
import { ObjectId } from "mongodb";
import { requireDatabase } from "./context.js";
import type { Database } from "./db.js";
import { AppError } from "./errors.js";

/** What a staff member is limited to. An empty list means no limit of that kind. */
export interface StaffLimits {
  modules: string[];
  /** Lower case. */
  cities: string[];
}

/** Where a console record keeps the business it belongs to. */
const BUSINESS_KEY = {
  businesses: "_id",
  apptPlaces: "businessId",
  coachingCourses: "businessId",
  events: "businessId",
  gigs: "businessId",
  gigOrders: "businessId",
  gyms: "businessId",
  hallVenues: "businessId",
  hallBookings: "businessId",
  podOrders: "shopId",
  shopOrders: "businessId",
  shopProducts: "businessId",
  staysProperties: "businessId",
  staysReservations: "businessId",
  turfGrounds: "businessId",
} as const;
type Kind = keyof typeof BUSINESS_KEY;

/**
 * How a console route respects those limits. A route that says nothing is closed to limited staff.
 * - "list": the handler narrows its own query with `onlyMine`.
 * - "people": not tied to a module, so only a city limit closes it.
 * - in: the record in `params.id` must belong to a business within the limits.
 * - module: a whole module's settings, so only a city limit closes it when the module is theirs.
 */
export type Reach = "list" | "people" | { in: Kind | "delivery" | "institutions" } | { module: string | ((request: FastifyRequest) => string) };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const closed = () => new AppError("FORBIDDEN", "This isn't part of your access.");

export const businessFilter = (limits: StaffLimits) => ({
  ...(limits.modules.length ? { module: { $in: limits.modules } } : {}),
  ...(limits.cities.length ? { "location.city": { $in: limits.cities.map((c) => new RegExp(`^\\s*${escape(c)}\\s*$`, "i")) } } : {}),
});

/** Narrows a console list to the businesses within the signed-in person's limits. Nothing for everyone else. */
export async function onlyMine(request: FastifyRequest, key: "businessId" | "shopId" | "_id" = "businessId"): Promise<{ $and?: Record<string, unknown>[] }> {
  const limits = request.staffLimits;
  if (!limits) return {};
  const ids = await requireDatabase(request.server.db).businesses.distinct("_id", businessFilter(limits) as never);
  return { $and: [{ [key]: { $in: ids } }] };
}

export async function assertReach(db: Database, request: FastifyRequest, limits: StaffLimits, reach: Reach | undefined): Promise<void> {
  if (!reach) throw closed();
  if (reach === "list") return;
  if (reach === "people") {
    if (limits.cities.length) throw closed();
    return;
  }
  if ("module" in reach) {
    const module = typeof reach.module === "string" ? reach.module : reach.module(request);
    if (limits.cities.length || (limits.modules.length && !limits.modules.includes(module))) throw closed();
    return;
  }
  const params = request.params as { id: string; kind?: string };
  if (!ObjectId.isValid(params.id)) return;
  const _id = new ObjectId(params.id);
  if (reach.in === "institutions") {
    const found = await db.institutions.findOne({ _id }, { projection: { city: 1 } });
    if (found && limits.cities.length && !limits.cities.includes(found.city.trim().toLowerCase())) throw closed();
    return;
  }
  const kind: Kind = reach.in === "delivery" ? (params.kind === "print" ? "podOrders" : "shopOrders") : reach.in;
  const key = BUSINESS_KEY[kind];
  const doc = (await db[kind].findOne({ _id } as never, { projection: { [key]: 1 } })) as Record<string, unknown> | null;
  // Not there at all: the handler answers with its own "not found".
  if (!doc) return;
  const business = doc[key] ? await db.businesses.findOne({ _id: doc[key] as ObjectId, ...businessFilter(limits) } as never, { projection: { _id: 1 } }) : null;
  if (!business) throw closed();
}
