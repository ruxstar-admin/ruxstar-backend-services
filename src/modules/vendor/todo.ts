import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type, type Static } from "typebox";
import { DateTime, Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import { ok } from "../../platform/envelope.js";
import { atTime, DAY_MS } from "../coaching/rules.js";
import { moduleOfDoc } from "../shop/rules.js";
import { requireVendor } from "./businesses.js";
import { BusinessModule } from "./contracts.js";
import { BusinessQuery } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const MAX_TODO = 50;

const Todo = Strict({
  id: ObjectIdString,
  kind: Type.Union([Type.Literal("accept"), Type.Literal("deliver"), Type.Literal("return"), Type.Literal("sending"), Type.Literal("visit"), Type.Literal("payout")], {
    description: "`visit`: open the venue in `listingId`. `payout`: open payments. The rest: open the order",
  }),
  module: Type.Union([BusinessModule, Type.Null()]),
  listingId: Type.Union([ObjectIdString, Type.Null()]),
  business: Type.Union([Type.String(), Type.Null()]),
  title: Type.String(),
  next: Type.String({ description: "What to do" }),
  dueAt: Type.Union([DateTime, Type.Null()]),
  overdue: Type.Boolean(),
});
type Todo = Static<typeof Todo>;

/** What a vendor has to act on now, worked out from the records, so doing it clears it. */
const todo: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/todo",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Orders to accept, work to deliver, returns and visits to answer, and what failed; overdue first, then the soonest",
        description: `Up to ${MAX_TODO}. \`total\` counts them all.`,
        querystring: BusinessQuery,
        response: { 200: Envelope(Strict({ total: Type.Integer(), items: Type.Array(Todo) })), ...Errors },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const one = request.query.business ? new ObjectId(request.query.business) : null;
      const mine = { vendorId, ...(one ? { businessId: one } : {}) };
      const now = new Date();
      const paid = { "payment.paidAt": { $type: "date" as const } };
      const print = { vendorId, ...(one ? { shopId: one } : {}), ...paid };
      const [prints, stores, gigs, late, returns, stuckPrints, stuckStores, visits, payout] = await Promise.all([
        db().podOrders.find({ ...print, status: "placed", acceptBy: { $gt: now } }, { projection: { orderNo: 1, shopName: 1, acceptBy: 1 } }).toArray(),
        db().shopOrders.find({ ...mine, ...paid, status: "paid", acceptBy: { $gt: now } }, { projection: { orderNo: 1, businessName: 1, acceptBy: 1, module: 1 } }).toArray(),
        db().gigOrders.find({ ...mine, status: "paid", acceptBy: { $gt: now } }, { projection: { orderNo: 1, businessName: 1, acceptBy: 1 } }).toArray(),
        db().gigOrders.find({ ...mine, status: "in_progress", dueAt: { $lte: new Date(now.getTime() + DAY_MS) } }, { projection: { orderNo: 1, businessName: 1, dueAt: 1 } }).toArray(),
        db().shopOrders.find({ ...mine, "return.status": "requested" }, { projection: { orderNo: 1, businessName: 1, module: 1 } }).toArray(),
        db().podOrders.find({ ...print, status: "ready", "auto.state": "stuck" }, { projection: { orderNo: 1, shopName: 1 } }).toArray(),
        db().shopOrders.find({ ...mine, status: "packed", "auto.state": "stuck" }, { projection: { orderNo: 1, businessName: 1, module: 1 } }).toArray(),
        db().hallVisits.find({ ...mine, status: "requested" }, { projection: { venueId: 1, venueName: 1, customerName: 1, day: 1, to: 1 } }).toArray(),
        // Only the newest withdrawal: once a later one goes through, an older failure is settled.
        one ? null : db().payouts.findOne({ vendorId, payee: { $exists: false } }, { sort: { createdAt: -1, _id: -1 } }),
      ]);
      const item = (id: ObjectId, kind: Todo["kind"], module: Todo["module"], business: string | null, title: string, next: string, due: Date | null = null, listing: ObjectId | null = null): Todo => ({
        id: id.toHexString(),
        kind,
        module,
        listingId: listing?.toHexString() ?? null,
        business,
        title,
        next,
        dueAt: due?.toISOString() ?? null,
        overdue: !!due && due < now,
      });
      const accept = "Accept it or turn it down";
      const items = [
        ...prints.map((o) => item(o._id, "accept", "pod", o.shopName, `Order #${o.orderNo}`, accept, o.acceptBy)),
        ...stores.map((o) => item(o._id, "accept", moduleOfDoc(o), o.businessName, `Order #${o.orderNo}`, accept, o.acceptBy)),
        ...gigs.map((o) => item(o._id, "accept", "gigs", o.businessName, `Order #${o.orderNo}`, accept, o.acceptBy)),
        ...late.map((o) => item(o._id, "deliver", "gigs", o.businessName, `Order #${o.orderNo}`, "Deliver the work", o.dueAt)),
        ...returns.map((o) => item(o._id, "return", moduleOfDoc(o), o.businessName, `Return for order #${o.orderNo}`, "Approve it or turn it down")),
        ...stuckPrints.map((o) => item(o._id, "sending", "pod", o.shopName, `Order #${o.orderNo} couldn't be sent`, "Check how it will be delivered")),
        ...stuckStores.map((o) => item(o._id, "sending", moduleOfDoc(o), o.businessName, `Order #${o.orderNo} couldn't be sent`, "Check how it will be delivered")),
        ...visits.map((v) => item(v._id, "visit", "halls", v.venueName, `Visit asked by ${v.customerName}`, "Accept it or suggest another time", atTime(v.day, v.to), v.venueId)),
        ...(payout?.status === "failed" ? [item(payout._id, "payout", null, null, "Your last withdrawal failed", "Check your payout details and try again")] : []),
      ];
      // Overdue is the earliest deadline, so one sort does both; no deadline goes last.
      items.sort((a, b) => (a.dueAt ?? "9").localeCompare(b.dueAt ?? "9"));
      return ok(request, { total: items.length, items: items.slice(0, MAX_TODO) });
    },
  );
};

export default todo;
