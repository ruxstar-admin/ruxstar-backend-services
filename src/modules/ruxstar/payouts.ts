import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Collection, type Document, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { Database, PayoutDoc, PodOrderDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, encodeCursor, findPage } from "../../platform/pagination.js";
import { releaseRiderPay, riderPayHeld } from "../delivery/pay.js";
import { dueApplied, releaseEarly } from "../pod/order-rules.js";
import { shopShareLeft } from "../pod/orders.js";
import { failureText, payeeOf, settlePayout } from "../vendor/payouts.js";
import { heldNets, moduleOfHold, type HeldNet } from "./held-balances.js";
import { indiaPeriods } from "./stats.js";
import {
  HeldList,
  HeldParams,
  HeldQuery,
  PayoutParams,
  PayoutsQuery,
  ReleaseBody,
  ReleaseResult,
  StaffPayoutList,
  StaffPayoutOne,
  type HeldOrder,
  type StaffPayout,
} from "./contracts.js";
import { askSecondPerson, secondPerson } from "./approvals.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const iso = (date: Date | null | undefined) => date?.toISOString() ?? null;

const salesOf = (db: Database, type: HeldNet["type"]): Collection<Document> | null => {
  switch (type) {
    case "pod_order":
      return db.podOrders as unknown as Collection<Document>;
    case "event_order":
      return db.eventOrders as unknown as Collection<Document>;
    case "coaching_order":
      return db.coachingOrders as unknown as Collection<Document>;
    case "turf_booking":
      return db.turfBookings as unknown as Collection<Document>;
    case "stay_reservation":
      return db.staysReservations as unknown as Collection<Document>;
    case "shop_order":
    case "grocery_order":
      return db.shopOrders as unknown as Collection<Document>;
    case "gig_order":
      return db.gigOrders as unknown as Collection<Document>;
    case "salon_booking":
    case "clinic_booking":
      return db.apptBookings as unknown as Collection<Document>;
    case "hall_booking":
      return db.hallBookings as unknown as Collection<Document>;
    case "gym_membership":
      return db.gymMemberships as unknown as Collection<Document>;
    default:
      return null;
  }
};

/** One page of pending balances, newest movement first. Amounts on every page add up to the dashboard held total. */
async function balancePage(db: Database, module: string | undefined, cursor: string | undefined, limit: number | undefined): Promise<[HeldOrder[], string | null]> {
  const cap = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const hex = (id: ObjectId) => id.toHexString();
  let rows = (await heldNets(db)).filter((row) => !module || moduleOfHold(row.type) === module);
  rows.sort((a, b) => b.at.getTime() - a.at.getTime() || hex(b.id).localeCompare(hex(a.id)));
  if (cursor) {
    const decoded = decodeCursor(cursor);
    const at = decoded.value instanceof Date ? decoded.value.getTime() : NaN;
    const id = hex(decoded.id);
    rows = rows.filter((row) => row.at.getTime() < at || (row.at.getTime() === at && hex(row.id) < id));
  }
  const chosen = rows.slice(0, cap);
  const last = chosen.at(-1);
  return [await balanceViews(db, chosen), rows.length > cap && last ? encodeCursor(last.at, last.id) : null];
}

async function balanceViews(db: Database, rows: HeldNet[]): Promise<HeldOrder[]> {
  const groups = new Map<HeldNet["type"], HeldNet[]>();
  for (const row of rows) groups.set(row.type, [...(groups.get(row.type) ?? []), row]);
  const sales = new Map<string, { orderNo: number; vendorId?: ObjectId; businessId?: ObjectId }>();
  await Promise.all(
    [...groups.entries()].map(async ([type, group]) => {
      const collection = salesOf(db, type);
      if (!collection) return;
      const docs = await collection.find({ _id: { $in: group.map((row) => row.id) } }, { projection: { orderNo: 1, vendorId: 1, shopId: 1, businessId: 1 } }).toArray();
      for (const doc of docs) {
        const vendorId = doc.vendorId instanceof ObjectId ? doc.vendorId : undefined;
        const businessId = doc.businessId instanceof ObjectId ? doc.businessId : doc.shopId instanceof ObjectId ? doc.shopId : undefined;
        sales.set(doc._id.toHexString(), { orderNo: typeof doc.orderNo === "number" ? doc.orderNo : 0, vendorId, businessId });
      }
    }),
  );
  const vendorIds = [...sales.values()].flatMap((sale) => (sale.vendorId ? [sale.vendorId] : []));
  const businessIds = [...sales.values()].flatMap((sale) => (sale.businessId ? [sale.businessId] : []));
  const [users, businesses] = await Promise.all([
    vendorIds.length ? db.users.find({ _id: { $in: vendorIds } }, { projection: { name: 1 } }).toArray() : [],
    businessIds.length ? db.businesses.find({ _id: { $in: businessIds } }, { projection: { name: 1 } }).toArray() : [],
  ]);
  return rows.map((row) => {
    const sale = sales.get(row.id.toHexString());
    const vendor = sale?.vendorId ? users.find((user) => user._id.equals(sale.vendorId!)) : undefined;
    const business = sale?.businessId ? businesses.find((shop) => shop._id.equals(sale.businessId!)) : undefined;
    return {
      id: row.id.toHexString(),
      orderNo: sale?.orderNo ?? 0,
      module: moduleOfHold(row.type) as HeldOrder["module"],
      business: business ? { id: business._id.toHexString(), name: business.name } : null,
      vendor: { id: (sale?.vendorId ?? row.id).toHexString(), name: vendor?.name || "Held balance" },
      amount: row.amount,
      deliveredAt: null,
      releaseAt: row.at.toISOString(),
      problemOpen: false,
      partner: null,
    };
  });
}

/** Vendors' and partners' withdrawals and the order shares still on hold, for the Ruxstar team. */
const payouts: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function names(ids: ObjectId[]) {
    const users = await db()
      .users.find({ _id: { $in: ids } }, { projection: { name: 1 } })
      .toArray();
    return (id: ObjectId) => ({ id: id.toHexString(), name: users.find((u) => u._id.equals(id))?.name || "Deleted account" });
  }

  async function payoutRows(docs: WithId<PayoutDoc>[]): Promise<StaffPayout[]> {
    const vendor = await names(docs.map((d) => d.vendorId));
    return docs.map((doc) => ({
      id: doc._id.toHexString(),
      payee: payeeOf(doc) === "rider" ? ("partner" as const) : ("vendor" as const),
      vendor: vendor(doc.vendorId),
      amount: doc.amount,
      fee: doc.fee,
      status: doc.status,
      to: doc.to,
      transferId: doc.transferId,
      utr: doc.utr,
      failure: doc.status === "failed" ? { code: doc.failure ?? "UNKNOWN", text: failureText(doc.failure) } : null,
      attempts: doc.attempts,
      checkedAt: iso(doc.checkedAt),
      paidAt: iso(doc.paidAt),
      createdAt: doc.createdAt.toISOString(),
    }));
  }

  async function heldRows(docs: PodOrderDoc[]): Promise<HeldOrder[]> {
    const [vendor, shops] = await Promise.all([
      names(docs.map((d) => d.vendorId)),
      db()
        .businesses.find({ _id: { $in: docs.map((d) => d.shopId) } }, { projection: { name: 1 } })
        .toArray(),
    ]);
    return docs.map((doc) => {
      const shop = shops.find((s) => s._id.equals(doc.shopId));
      const delivery = doc.delivery;
      const partnerHeld = delivery?.rider && delivery.releaseAt && !delivery.releasedAt;
      return {
        id: doc._id.toHexString(),
        orderNo: doc.orderNo,
        module: "pod" as const,
        business: shop ? { id: shop._id.toHexString(), name: shop.name } : null,
        vendor: vendor(doc.vendorId),
        amount: shopShareLeft(doc),
        deliveredAt: iso(doc.deliveredAt),
        releaseAt: doc.releaseAt!.toISOString(),
        problemOpen: doc.problem?.status === "open",
        partner: partnerHeld
          ? {
              rider: { id: delivery.rider!.id.toHexString(), name: delivery.rider!.name },
              amount: delivery.pay,
              releaseAt: delivery.releaseAt!.toISOString(),
              held: riderPayHeld(doc),
            }
          : null,
      };
    });
  }

  app.get(
    "/payouts",
    {
      preHandler: requireRuxstar("payouts.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Vendors' and delivery partners' withdrawals, newest first",
        description:
          "`pending` is on the way, `failed` came back to the payee's balance, `paid` reached their account. `payee` says whose it is. " +
          "`paidSince=month` is the dashboard's paid-this-month total.",
        querystring: PayoutsQuery,
        response: { 200: StaffPayoutList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { status = "pending", paidSince, cursor, limit } = request.query;
      const paidFrom = status === "paid" && paidSince ? (paidSince === "month" ? indiaPeriods(new Date()).month : new Date(paidSince)) : null;
      const { items, nextCursor } = await findPage(db().payouts, {
        filter: { status, ...(paidFrom ? { paidAt: { $gte: paidFrom } } : {}) },
        sortField: "createdAt",
        cursor,
        limit,
      });
      return page(request, await payoutRows(items), nextCursor);
    },
  );

  app.post(
    "/payouts/:id/check",
    {
      preHandler: requireRuxstar("payouts.manage"),
      schema: {
        tags: ["ruxstar"],
        summary: "Ask Cashfree about a withdrawal on the way now",
        description: "Settles it if Cashfree knows how it went, and sends it again only if Cashfree never got it. Safe to repeat; audited only when something changed.",
        params: PayoutParams,
        response: { 200: StaffPayoutOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const doc = await db().payouts.findOne({ _id: new ObjectId(request.params.id) });
      if (!doc) throw new AppError("NOT_FOUND", "Payout not found.");
      if (doc.status !== "pending") throw new AppError("CONFLICT", doc.status === "paid" ? "This payout was already paid." : "This payout already failed.");
      const after = await settlePayout(app, db(), doc);
      const diff = {
        ...(after.status !== doc.status ? { status: { from: doc.status, to: after.status } } : {}),
        ...(after.attempts !== doc.attempts ? { attempts: { from: doc.attempts, to: after.attempts } } : {}),
      };
      if (Object.keys(diff).length) {
        await writeAudit(db(), {
          actor: actorOf(request),
          scope: { module: payeeOf(doc) === "rider" ? "delivery" : "ledger" },
          action: "payout.check",
          target: { type: "payout", id: doc._id },
          diff,
          ip: request.ip,
        });
      }
      const [row] = await payoutRows([after]);
      return ok(request, row!);
    },
  );

  app.get(
    "/held-orders",
    {
      preHandler: requireRuxstar("payouts.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Delivered orders whose share is still on hold, latest release date first",
        description:
          "Without `balances`, print orders wait 48 hours after delivery, and while a reported problem is open. A Ruxstar partner's pay for the delivery " +
          "waits 48 hours too, and longer only while a report that it never arrived is open. With `balances`, each row is one sale's pending " +
          "vendor and partner balance, and the amounts add up to the dashboard held total for that module, or for every module.",
        querystring: HeldQuery,
        response: { 200: HeldList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { orderNo, balances, module, cursor, limit } = request.query;
      if (balances) {
        const [rows, next] = await balancePage(db(), module, cursor, limit);
        return page(request, rows, next);
      }
      const { items, nextCursor } = await findPage(db().podOrders, {
        filter: { status: "delivered", releasedAt: null, releaseAt: { $ne: null }, ...(orderNo ? { orderNo } : {}) },
        sortField: "releaseAt",
        cursor,
        limit,
      });
      const now = new Date();
      const current = (await dueApplied(app, db(), items)).filter((o) => !o.releasedAt);
      for (const order of current) {
        if (order.delivery && (await releaseRiderPay(db(), order, now))) order.delivery = { ...order.delivery, releasedAt: now };
      }
      return page(request, await heldRows(current), nextCursor);
    },
  );

  const held = async (target: string) => {
    const order = await db().podOrders.findOne({ _id: new ObjectId(target) });
    if (!order) throw new AppError("NOT_FOUND", "Order not found.");
    return order;
  };
  secondPerson.release = {
    permission: "payouts.manage",
    async prepare(_request, target) {
      const order = await held(target);
      if (order.status !== "delivered" || !order.releaseAt || order.releasedAt) throw new AppError("ORDER_STATE", "Only a delivered order whose share is still on hold can be released.");
      return { label: `Early release of ₹${shopShareLeft(order) / 100} for order #${order.orderNo}, ${order.shopName}`, module: "pod", change: { released: true } };
    },
    async before(target) {
      return { released: !!(await held(target)).releasedAt };
    },
    async apply(target, _change, by, reason) {
      await releaseEarly(app, db(), await held(target), { reason, staff: by });
    },
  };

  app.post(
    "/held-orders/:id/release",
    {
      preHandler: [requireRuxstar("payouts.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Release one order's share before its hold is over",
        description: "The vendor can withdraw it at once and is told. The reason goes to the audit log. A reported problem has to be settled first.",
        params: HeldParams,
        body: ReleaseBody,
        response: { 200: ReleaseResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await db().podOrders.findOne({ _id: new ObjectId(request.params.id) });
      if (!order) throw new AppError("NOT_FOUND", "Order not found.");
      askSecondPerson(request);
      const done = await releaseEarly(app, db(), order, {
        reason: request.body.reason.trim(),
        staff: { actor: actorOf(request), userId: request.auth!.userId, ip: request.ip },
      });
      return ok(request, { id: done._id.toHexString(), orderNo: done.orderNo, amount: shopShareLeft(done), releasedAt: done.releasedAt!.toISOString() });
    },
  );
};

export default payouts;
