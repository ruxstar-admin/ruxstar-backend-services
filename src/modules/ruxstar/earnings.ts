import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { Document, ObjectId as Id } from "mongodb";
import { ObjectId } from "mongodb";
import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, Errors, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAdmin, requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type Database, type LedgerEntryDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, encodeCursor } from "../../platform/pagination.js";
import { PAID_MODULES, orderAbout, type AnyDoc } from "../payments/registry.js";
import { BusinessModule } from "../vendor/contracts.js";
import { SOURCE_MODULE } from "./stats.js";
import { daysFilter } from "./trends.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Paise = Type.Integer();
const KEY = "earnings.gateway_rate";
const MAX_BPS = 1000;

type Source = LedgerEntryDoc["source"]["type"];
/** Cashfree's fee as an admin entered it, newest last. Each payment is estimated at the rate of its day. */
interface Rate {
  bps: number;
  from: Date;
}

const Day = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const RangeQuery = { from: Day, to: Day, module: Type.Optional(BusinessModule) };
const EarningsQuery = Strict({ ...RangeQuery, ...PageQuery });
const SummaryQuery = Strict(RangeQuery);
const RateBody = Strict({ bps: Type.Integer({ minimum: 0, maximum: MAX_BPS, description: "Hundredths of a percent, GST on the fee included: 236 is 2.36%" }) });

const Amounts = {
  paid: Type.Integer({ description: "What the customer paid, a hall's deposit included" }),
  refunded: Paise,
  vendor: Type.Integer({ description: "The vendor's share after refunds, riders and couriers: the same amount as in their own payments" }),
  rider: Type.Integer({ description: "Ruxstar delivery partners' pay" }),
  courier: Type.Integer({ description: "What the courier cost Ruxstar's wallet" }),
  deposit: Type.Integer({ description: "A refundable deposit still held" }),
  ruxstar: Type.Integer({ description: "Commission and platform fee kept, less coupons Ruxstar paid for. paid - refunded = vendor + rider + courier + deposit + ruxstar" }),
  college: Type.Integer({ description: "The part of Ruxstar's commission given to colleges" }),
  gatewayFee: Nullable(Type.Integer({ description: "Cashfree's fee, estimated from the rate an admin entered; null before there is one. Cashfree doesn't give it back on a refund." })),
  contribution: Type.Integer({ description: "ruxstar - college - gatewayFee: what is left before tax and other costs" }),
};
const EarningsRow = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  module: BusinessModule,
  business: Strict({ id: Nullable(ObjectIdString), name: Type.String() }),
  label: Type.String(),
  paidAt: DateTime,
  discount: Type.Integer({ description: "Coupon discount Ruxstar paid for, already taken off `ruxstar`" }),
  final: Type.Boolean({ description: "False while the vendor's or a partner's money is still on hold, so a refund can change it" }),
  ...Amounts,
});
type EarningsRow = Static<typeof EarningsRow>;
const RateView = Nullable(Strict({ bps: Type.Integer(), from: DateTime }));
const EarningsList = ListEnvelope(EarningsRow);
const EarningsSummary = Envelope(Strict({ orders: Type.Integer(), ...Amounts, rate: RateView }));
const RateResult = Envelope(Strict({ rate: RateView }));

async function ratesOf(db: Database): Promise<Rate[]> {
  const saved = (await db.platformSettings.findOne({ key: KEY }))?.value as { rates?: Rate[] } | undefined;
  return saved?.rates ?? [];
}
/** The rate on that day. Payments from before the first one use the first one. */
const rateOn = (rates: Rate[], at: Date) => rates.findLast((r) => r.from <= at) ?? rates[0];

/** Whose money a ledger line moves, as sums over one sale's lines. */
const from = (accountId: Document | string, kinds: Document | null, sign: 1 | -1 = 1) => ({
  $sum: { $cond: [{ $and: [typeof accountId === "string" ? { $eq: ["$lines.accountId", accountId] } : accountId, ...(kinds ? [kinds] : [])] }, sign === 1 ? "$lines.signedPaise" : { $subtract: [0, "$lines.signedPaise"] }, 0] },
});
const starts = (prefix: string) => ({ $eq: [{ $indexOfCP: ["$lines.accountId", prefix] }, 0] });
const kindIn = (...kinds: LedgerEntryDoc["kind"][]) => ({ $in: ["$lines.kind", kinds] });
const SUMS = {
  paid: from("gateway", kindIn("payment", "deposit"), -1),
  refunded: from("gateway", kindIn("refund", "deposit_return")),
  vendor: from(starts("vendor:"), null),
  rider: from(starts("rider:"), null),
  deposit: from("deposits", null),
  courier: from("ruxstar", kindIn("courier")),
  ruxstar: from("ruxstar", { $ne: ["$lines.kind", "courier"] }),
  onHold: { $sum: { $cond: [{ $and: [{ $eq: ["$lines.bucket", "pending"] }, { $ne: ["$lines.accountId", "ruxstar"] }] }, "$lines.signedPaise", 0] } },
};
interface Sums {
  _id: Id;
  type: Source;
  at: Date;
  paid: number;
  refunded: number;
  vendor: number;
  rider: number;
  deposit: number;
  courier: number;
  ruxstar: number;
  onHold: number;
}

/** What Ruxstar earned on each order, added up from the ledger that pays everyone. */
const earnings: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  /** Sales first paid in these days: a hall's later balance payment belongs to the day its booking was first paid. */
  async function sales({ from: first, to, module }: { from: string; to: string; module?: string }): Promise<Document[]> {
    const at = daysFilter(first, to);
    const types = Object.entries(SOURCE_MODULE).flatMap(([type, m]) => (m && (!module || m === module) ? [type as Source] : []));
    const match = { accountId: "gateway", kind: "payment" as const, "source.type": { $in: types } };
    const earlier = types.includes("hall_booking") ? await db().ledgerEntries.distinct("source.id", { ...match, "source.type": "hall_booking", at: { $lt: at.$gte } }) : [];
    return [{ $match: { ...match, at, ...(earlier.length ? { "source.id": { $nin: earlier } } : {}) } }, { $group: { _id: "$source.id", type: { $first: "$source.type" }, at: { $min: "$at" } } }];
  }
  const withLines = [
    { $lookup: { from: "ledger_entries", localField: "_id", foreignField: "source.id", as: "lines" } },
    { $unwind: "$lines" },
    { $match: { $expr: { $eq: ["$lines.source.type", "$type"] } } },
  ];
  const run = <T extends Document>(steps: Document[]) => db().ledgerEntries.aggregate<T>(steps).toArray();

  async function collegeParts(ids: Id[]): Promise<Map<string, number>> {
    const rows = ids.length
      ? await db()
          .institutionShares.aggregate<{ _id: Id; amount: number }>([
            { $match: { kind: { $in: ["share", "clawback"] }, "source.id": { $in: ids } } },
            { $group: { _id: "$source.id", amount: { $sum: "$amount" } } },
          ])
          .toArray()
      : [];
    return new Map(rows.map((r) => [r._id.toHexString(), r.amount]));
  }

  async function rowsOf(sums: Sums[]): Promise<EarningsRow[]> {
    const ids = sums.map((s) => s._id);
    const modules = PAID_MODULES.filter((m) => sums.some((s) => m.modules.includes(SOURCE_MODULE[s.type] as never)));
    const [rates, college, docs] = await Promise.all([ratesOf(db()), collegeParts(ids), Promise.all(modules.map((m) => m.coll(db()).find({ _id: { $in: ids } }).toArray()))]);
    const byId = new Map(docs.flat().map((d) => [d._id.toHexString(), d]));
    return sums.map((s) => {
      const id = s._id.toHexString();
      const doc = byId.get(id) as (AnyDoc & { price?: { discount?: number; coupon?: { fundedBy?: string } | null } }) | undefined;
      const module = SOURCE_MODULE[s.type]!;
      const about = doc ? orderAbout(doc, module) : { module, business: { id: null, name: "" }, label: "Order" };
      const rate = rateOn(rates, s.at);
      const gatewayFee = rate ? Math.round((s.paid * rate.bps) / 10_000) : null;
      const share = college.get(id) ?? 0;
      return {
        id,
        orderNo: doc?.orderNo ?? 0,
        ...about,
        paidAt: s.at.toISOString(),
        discount: doc?.price?.coupon?.fundedBy === "ruxstar" ? (doc.price.discount ?? 0) : 0,
        final: s.onHold <= 0,
        paid: s.paid,
        refunded: s.refunded,
        vendor: s.vendor,
        rider: s.rider,
        courier: s.courier,
        deposit: s.deposit,
        ruxstar: s.ruxstar,
        college: share,
        gatewayFee,
        contribution: s.ruxstar - share - (gatewayFee ?? 0),
      };
    });
  }

  app.get(
    "/earnings",
    {
      preHandler: requireRuxstar("payouts.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "What Ruxstar earned on each paid order, newest first",
        description: "Added up from the ledger, so each order's amounts reconcile with the customer's payment and the vendor's own payments page. Cashfree's fee is an estimate.",
        querystring: EarningsQuery,
        response: { 200: EarningsList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { cursor, limit } = request.query;
      const cap = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT);
      const after = cursor ? decodeCursor(cursor) : null;
      const sums = await run<Sums>([
        ...(await sales(request.query)),
        ...(after ? [{ $match: { $or: [{ at: { $lt: after.value } }, { at: after.value, _id: { $lt: after.id } }] } }] : []),
        { $sort: { at: -1, _id: -1 } },
        { $limit: cap + 1 },
        ...withLines,
        { $group: { _id: "$_id", type: { $first: "$type" }, at: { $first: "$at" }, ...SUMS } },
        { $sort: { at: -1, _id: -1 } },
      ]);
      const chosen = sums.slice(0, cap);
      const last = chosen.at(-1);
      return page(request, await rowsOf(chosen), sums.length > cap && last ? encodeCursor(last.at, last._id) : null);
    },
  );

  app.get(
    "/earnings/summary",
    {
      preHandler: requireRuxstar("payouts.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "The totals of that list",
        querystring: SummaryQuery,
        response: { 200: EarningsSummary, ...Errors },
        security,
      },
    },
    async (request) => {
      const steps = await sales(request.query);
      const rates = await ratesOf(db());
      // Rounded for each order, as the list does, so the two agree to the paisa.
      const bps = rates.length ? { $switch: { branches: [...rates].reverse().map((r) => ({ case: { $gte: ["$at", r.from] }, then: r.bps })), default: rates[0]!.bps } } : 0;
      const [[total], [college]] = await Promise.all([
        run<Omit<Sums, "_id"> & { orders: number; fee: number }>([
          ...steps,
          ...withLines,
          { $group: { _id: "$_id", at: { $first: "$at" }, ...SUMS } },
          { $set: { fee: { $floor: { $add: [{ $divide: [{ $multiply: ["$paid", bps] }, 10_000] }, 0.5] } } } },
          { $group: { _id: null, orders: { $sum: 1 }, ...Object.fromEntries(["paid", "refunded", "vendor", "rider", "courier", "deposit", "ruxstar", "fee"].map((k) => [k, { $sum: `$${k}` }])) } },
        ]),
        run<{ amount: number }>([
          ...steps,
          { $lookup: { from: "institution_shares", localField: "_id", foreignField: "source.id", pipeline: [{ $match: { kind: { $in: ["share", "clawback"] } } }], as: "shares" } },
          { $unwind: "$shares" },
          { $group: { _id: null, amount: { $sum: "$shares.amount" } } },
        ]),
      ]);
      const t = total ?? { orders: 0, paid: 0, refunded: 0, vendor: 0, rider: 0, courier: 0, deposit: 0, ruxstar: 0, fee: 0 };
      const share = college?.amount ?? 0;
      const rate = rates.at(-1);
      return ok(request, {
        orders: t.orders,
        paid: t.paid,
        refunded: t.refunded,
        vendor: t.vendor,
        rider: t.rider,
        courier: t.courier,
        deposit: t.deposit,
        ruxstar: t.ruxstar,
        college: share,
        gatewayFee: rate ? t.fee : null,
        contribution: t.ruxstar - share - t.fee,
        rate: rate ? { bps: rate.bps, from: rate.from.toISOString() } : null,
      });
    },
  );

  app.put(
    "/earnings/gateway-rate",
    {
      preHandler: [requireAdmin, idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Set the rate Cashfree's fee is estimated at",
        description: "Admins only. Payments from now on use it; earlier ones keep the rate of their day, except that the first rate also covers everything before it. No money moves.",
        body: RateBody,
        response: { 200: RateResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { bps } = request.body;
      const now = new Date();
      const next: Rate = { bps, from: now };
      const view = (r: Rate) => ok(request, { rate: { bps: r.bps, from: r.from.toISOString() } });
      const before = await ratesOf(db());
      const last = before.at(-1);
      if (last?.bps === bps) return view(last);
      await db().transaction(async (session) => {
        const saved = await db().platformSettings.findOne({ key: KEY }, { session });
        const rates = (saved?.value as { rates: Rate[] } | undefined)?.rates ?? [];
        if (rates.length !== before.length) throw new AppError("CONFLICT", "Someone else just changed the rate. Check it and try again.");
        await db().platformSettings.updateOne(
          { key: KEY },
          { $set: { value: { rates: [...rates, next] }, updatedBy: request.auth!.userId, updatedAt: now }, $setOnInsert: { _id: new ObjectId(), key: KEY, createdAt: now, schemaVersion: stamp(now).schemaVersion } },
          { upsert: true, session },
        );
        await writeAudit(
          db(),
          { actor: actorOf(request), scope: { module: "ledger" }, action: "earnings.gateway_rate", target: { type: "setting", id: KEY }, diff: { bps: { from: last?.bps ?? null, to: bps } }, ip: request.ip },
          session,
        );
      });
      return view(next);
    },
  );
};

export default earnings;
