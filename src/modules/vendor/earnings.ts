import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { LedgerEntryDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { addDays, atTime, DAY_MS, dayOf } from "../coaching/rules.js";
import { requireVendor } from "./businesses.js";
import { ordersOf } from "./purchases.js";
import { BusinessQuery, Day, daysIn, DEFAULT_DAYS, MAX_DAYS, PeriodQuery, periodOf } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** The lines of a statement that change what a vendor earned. Money becoming available and withdrawals only move it. */
const EARNING_KINDS: LedgerEntryDoc["kind"][] = ["payment", "refund", "rider_pay", "courier", "forfeit"];

const Money = {
  sales: Type.Integer({ description: "Paise customers paid for orders in the period, before refunds" }),
  orders: Type.Integer({ description: "How many payments that was" }),
  refunds: Type.Integer({ description: "Paise taken back from your share for refunds in the period" }),
  delivery: Type.Integer({ description: "Paise taken from your share for riders and couriers" }),
  earnings: Type.Integer({ description: "Your share after fees, refunds and delivery: the statement's paid, refund and delivery lines added up" }),
};
interface Totals {
  sales: number;
  orders: number;
  refunds: number;
  delivery: number;
  earnings: number;
}
const none = (): Totals => ({ sales: 0, orders: 0, refunds: 0, delivery: 0, earnings: 0 });

/** What a vendor sold and earned, read from the same ledger as the statement, so the two always agree. */
const earnings: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/earnings",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Sales and earnings for a period: in total, for each day and for each business, and today's",
        description:
          `India's days, both included; the last ${DEFAULT_DAYS} days when none are given, ${MAX_DAYS} at most. Money counts on the day it moved: ` +
          "a sale when it was paid, a refund when it was made. A cancelled order is a sale and a refund.",
        querystring: PeriodQuery,
        response: {
          200: Envelope(
            Strict({
              from: Day,
              to: Day,
              ...Money,
              days: Type.Array(Strict({ day: Day, sales: Type.Integer(), earnings: Type.Integer() }), { description: "Every day of the period, quiet ones too" }),
              businesses: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), ...Money }), { description: "Those with money in or out, the highest earning first" }),
              today: Strict({ day: Day, ...Money }),
            }),
          ),
          ...Errors,
        },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const { business } = request.query;
      const today = dayOf(new Date());
      const { from, to } = periodOf(request.query);
      const length = daysIn(from, to);

      const between = (first: string, last: string) => ({ at: { $gte: atTime(first, "00:00"), $lt: new Date(atTime(last, "00:00").getTime() + DAY_MS) } });
      const mine = await db()
        .ledgerEntries.find(
          { accountId: `vendor:${vendorId.toHexString()}`, kind: { $in: EARNING_KINDS }, $or: [between(from, to), between(today, today)] },
          { projection: { txnId: 1, kind: 1, signedPaise: 1, source: 1, at: 1 } },
        )
        .toArray();
      const payments = [...new Set(mine.filter((e) => e.kind === "payment").map((e) => e.txnId))];
      const [owners, paid, shops] = await Promise.all([
        ordersOf(db(), mine.map((e) => e.source)),
        // What the customer paid is the gateway's side of the same transaction.
        db().ledgerEntries.find({ txnId: { $in: payments }, accountId: "gateway" }, { projection: { txnId: 1, signedPaise: 1 } }).toArray(),
        db().businesses.find({ ownerId: vendorId }, { projection: { name: 1 } }).toArray(),
      ]);
      const total = new Map(paid.map((e) => [e.txnId, -e.signedPaise]));

      const all = none();
      const now = none();
      const days = new Map(Array.from({ length }, (_, i) => [addDays(from, i), none()]));
      const byBusiness = new Map<string, Totals>();
      const counted = new Set<string>();
      for (const e of mine) {
        const owner = owners.get(e.source.id.toHexString())?.business;
        if (business && owner !== new ObjectId(business).toHexString()) continue;
        const day = dayOf(e.at);
        const into = day === today ? [now] : [];
        const row = days.get(day);
        if (row) {
          into.push(all, row);
          if (owner) into.push(byBusiness.get(owner) ?? byBusiness.set(owner, none()).get(owner)!);
        }
        // One payment is one sale, however many lines it has.
        const sale = e.kind === "payment" && !counted.has(e.txnId);
        if (sale) counted.add(e.txnId);
        for (const t of into) {
          t.earnings += e.signedPaise;
          if (e.kind === "refund" || e.kind === "forfeit") t.refunds -= e.signedPaise;
          else if (e.kind !== "payment") t.delivery -= e.signedPaise;
          if (sale) {
            t.sales += total.get(e.txnId) ?? 0;
            t.orders += 1;
          }
        }
      }
      return ok(request, {
        from,
        to,
        ...all,
        days: [...days].map(([day, t]) => ({ day, sales: t.sales, earnings: t.earnings })),
        businesses: [...byBusiness]
          .map(([id, t]) => ({ id, name: shops.find((b) => b._id.toHexString() === id)?.name ?? "A closed business", ...t }))
          .sort((a, b) => b.earnings - a.earnings || a.name.localeCompare(b.name)),
        today: { day: today, ...now },
      });
    },
  );
};

export default earnings;
