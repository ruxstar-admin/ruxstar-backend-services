import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { Collection, Document, ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { Database } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { businessFilter } from "../../platform/staff-scope.js";
import { TrendsQuery, TrendsResult } from "./contracts.js";
import { accessOf, type Permission } from "./permissions.js";
import { IST_MS, SOURCE_MODULE, ordersOf, type BusinessModule } from "./stats.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const DAY_MS = 24 * 60 * 60_000;
const MOST_DAYS = 366;
const SEGMENT_DAYS = 30;
const MODULES = [...new Set(Object.values(SOURCE_MODULE).filter((m) => m !== null))];

const startOf = (day: string) => {
  const at = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== day) throw new AppError("VALIDATION_FAILED", "That isn't a day.");
  return at - IST_MS;
};

/** A range of days in India, both included: at most a year. */
export function daysFilter(from: string, to: string): { $gte: Date; $lt: Date } {
  const first = startOf(from);
  const end = startOf(to) + DAY_MS;
  if (end <= first) throw new AppError("VALIDATION_FAILED", "The last day is before the first.");
  if (end - first > MOST_DAYS * DAY_MS) throw new AppError("VALIDATION_FAILED", "Pick at most a year.");
  return { $gte: new Date(first), $lt: new Date(end) };
}

/** Days in India as a `createdAt` filter, both included. Empty without either. */
export function madeBetween(from?: string, to?: string): { $gte?: Date; $lt?: Date } | null {
  if (!from && !to) return null;
  return { ...(from ? { $gte: new Date(startOf(from)) } : {}), ...(to ? { $lt: new Date(startOf(to) + DAY_MS) } : {}) };
}

/** A city as typed, whatever its case or the spaces around it. */
export const inCity = (city: string) => new RegExp(`^\\s*${city.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");

/** Businesses with a paid (or free) order placed since then. */
async function sellingSince(d: Database, since: Date, module?: BusinessModule): Promise<ObjectId[]> {
  const lists = await Promise.all(
    (module ? [module] : MODULES).map((m) => {
      const { orders, filter, business } = ordersOf(d, m);
      return orders.distinct(business, { createdAt: { $gte: since }, ...filter }) as Promise<ObjectId[]>;
    }),
  );
  return lists.flat();
}

/** Vendors the team looks after differently: just started, selling, or gone quiet. */
export async function segmentFilter(d: Database, segment: "new" | "active" | "quiet", module?: BusinessModule): Promise<Document> {
  const since = new Date(Date.now() - SEGMENT_DAYS * DAY_MS);
  const live = { status: "live", suspension: { $exists: false } };
  if (segment === "new") return { $and: [live, { publishedAt: { $gte: since } }] };
  const ids = await sellingSince(d, since, module);
  return { $and: [live, segment === "active" ? { _id: { $in: ids } } : { _id: { $nin: ids }, publishedAt: { $lt: since } }] };
}

/** Growth over a range of days. Counted by the same rules as the dashboard, so its totals match the lists they open. */
const trends: FastifyPluginAsyncTypebox = async (app) => {
  app.get(
    "/trends",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["ruxstar"],
        summary: "People, businesses, orders and money for each day of a range",
        description: "For admins and active Ruxstar staff. Each part needs its view permission and is null without it. Staff limited to modules or cities get only their own.",
        querystring: TrendsQuery,
        response: { 200: TrendsResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const access = await accessOf(request);
      if (!access) throw new AppError("FORBIDDEN");
      const { from, to, module, city } = request.query;
      const range = daysFilter(from, to);
      const first = range.$gte.getTime();
      const count = Math.round((range.$lt.getTime() - first) / DAY_MS);

      const d = requireDatabase(app.db);
      const days = Array.from({ length: count }, (_, i) => new Date(first + IST_MS + i * DAY_MS).toISOString().slice(0, 10));
      const at = new Map(days.map((day, i) => [day, i]));
      const can = (p: Permission) => access.permissions.includes(p);
      const limits = { modules: access.onlyModules as string[], cities: access.onlyCities };
      const limited = limits.modules.length > 0 || limits.cities.length > 0;

      /** Adds up `{ day, n }` rows into one number a day. */
      const trendOf = (rows: { _id: string; n: number }[]) => {
        const out = days.map(() => 0);
        for (const row of rows) out[at.get(row._id)!]! += row.n;
        return { total: out.reduce((a, b) => a + b, 0), days: out };
      };
      const day = (field: string) => ({ $dateToString: { date: field, format: "%Y-%m-%d", timezone: "+05:30" } });
      const perDay = <T extends Document>(collection: Collection<T>, filter: Document) =>
        collection
          .aggregate<{ _id: string; n: number }>([{ $match: { createdAt: range, ...filter } }, { $group: { _id: day("$createdAt"), n: { $sum: 1 } } }])
          .toArray();

      const mine = businessFilter(limits);
      const where = { $and: [mine, module ? { module } : {}, city ? { "location.city": inCity(city) } : {}] };
      const theirs = (m: string) => (!module || m === module) && (!limits.modules.length || limits.modules.includes(m));
      // Orders name only their business, so a city is looked up through it.
      const ids = city || limits.cities.length ? await d.businesses.distinct("_id", where as never) : null;

      const orders = async () =>
        trendOf(
          (
            await Promise.all(
              MODULES.filter(theirs).map((m) => {
                const from = ordersOf(d, m);
                return perDay(from.orders, { ...from.filter, ...(ids ? { [from.business]: { $in: ids } } : {}) });
              }),
            )
          ).flat(),
        );

      const money = async (kind: "payment" | "refund") => {
        const types = Object.entries(SOURCE_MODULE).filter(([, m]) => m !== null && theirs(m));
        const sum = { $group: { _id: day("$at"), n: { $sum: kind === "payment" ? { $subtract: [0, "$signedPaise"] } : "$signedPaise" } } };
        const match = { accountId: "gateway", kind, at: range };
        const run = (steps: Document[]) => d.ledgerEntries.aggregate<{ _id: string; n: number }>(steps).toArray();
        if (!ids) return trendOf(await run([{ $match: { ...match, "source.type": { $in: types.map(([type]) => type) } } }, sum]));
        const rows = await Promise.all(
          types.map(([type, m]) => {
            const from = ordersOf(d, m!);
            return run([
              { $match: { ...match, "source.type": type } },
              {
                $lookup: {
                  from: from.orders.collectionName,
                  localField: "source.id",
                  foreignField: "_id",
                  pipeline: [{ $match: { [from.business]: { $in: ids } } }, { $project: { _id: 1 } }],
                  as: "order",
                },
              },
              { $match: { "order.0": { $exists: true } } },
              sum,
            ]);
          }),
        );
        return trendOf(rows.flat());
      };

      const seesMoney = can("payouts.view") && !limited;
      const [people, businesses, placed, collected, refunded, cities] = await Promise.all([
        can("users.view") && !limits.cities.length && !module
          ? perDay(d.users, { status: { $ne: "deleted" }, ...(city ? { "home.city": inCity(city) } : {}) }).then(trendOf)
          : null,
        can("businesses.view") ? perDay(d.businesses, where).then(trendOf) : null,
        can("orders.view") ? orders() : null,
        seesMoney ? money("payment") : null,
        seesMoney ? money("refund") : null,
        d.businesses.distinct("location.city", mine as never) as Promise<unknown[]>,
      ]);
      const names = cities.filter((c): c is string => typeof c === "string").map((c) => c.trim().toLowerCase());
      return ok(request, { days, people, businesses, orders: placed, collected, refunded, cities: [...new Set(names.filter((c) => c.length > 1))].sort() });
    },
  );
};

export default trends;
