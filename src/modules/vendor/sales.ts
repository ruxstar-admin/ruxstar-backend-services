import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { PodOrderDoc, PodOrderStatus, ShopOrderDoc, ShopOrderStatus } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { DEFAULT_LIMIT, encodeCursor, findPage } from "../../platform/pagination.js";
import { addDays, atTime, DAY_MS, dayOf } from "../coaching/rules.js";
import { ShopOrder } from "../pod/contracts.js";
import { dueApplied } from "../pod/order-rules.js";
import { photoLinks, shopOrderView } from "../pod/orders.js";
import { DeskOrder } from "../shop/contracts.js";
import { freshShop } from "../shop/orders.js";
import { moduleOfDoc } from "../shop/rules.js";
import { deskOrderViews } from "../shop/views.js";
import { requireVendor } from "./businesses.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

type View = "new" | "active" | "past";

/** The same three lists for both kinds of orders. */
export const PRINT_VIEWS: Record<View, PodOrderStatus[]> = {
  new: ["placed"],
  active: ["accepted", "printing", "ready", "out_for_delivery"],
  past: ["delivered", "rejected", "cancelled", "refunded"],
};
export const STORE_VIEWS: Record<View, ShopOrderStatus[]> = {
  new: ["paid"],
  active: ["accepted", "packed", "out_for_delivery", "ready_for_pickup"],
  past: ["delivered", "cancelled"],
};

export const Day = Type.String({ format: "date", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", description: "YYYY-MM-DD, India time" });

/** One of your businesses; left out for all of them. */
export const BusinessQuery = Strict({ business: Type.Optional(ObjectIdString) });

/** From the first day's start to the last day's end, in India. Both days count. */
export function dayRange(from: string | undefined, to: string | undefined) {
  if (from && to && from > to) {
    throw new AppError("VALIDATION_FAILED", "The end date is before the start date.", [{ path: "querystring/to", message: "Pick a date on or after the start date." }]);
  }
  return { ...(from ? { $gte: atTime(from, "00:00") } : {}), ...(to ? { $lt: atTime(addDays(to, 1), "00:00") } : {}) };
}

const Sale = Strict({
  kind: Type.Union([Type.Literal("print"), Type.Literal("shop"), Type.Literal("grocery")]),
  print: Type.Union([ShopOrder, Type.Null()], { description: "Set on print orders" }),
  store: Type.Union([DeskOrder, Type.Null()], { description: "Set on local shop and grocery orders" }),
});

const Counts = Envelope(Strict({ new: Type.Integer({ description: "Waiting for you to accept" }), active: Type.Integer({ description: "Accepted and not delivered yet" }) }));

/** Every paid order to a vendor's print shops, local shops and grocery stores, in one list. */
const sales: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/orders/counts",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "How many orders are new and in progress, counted as in GET /vendor/orders/all",
        querystring: BusinessQuery,
        response: { 200: Counts, ...Errors },
        security,
      },
    },
    async (request) => {
      const { business } = request.query;
      const mine = { vendorId: request.auth!.userId, "payment.paidAt": { $type: "date" as const } };
      const count = async (view: View) => {
        const [print, store] = await Promise.all([
          db().podOrders.countDocuments({ ...mine, status: { $in: PRINT_VIEWS[view] }, ...(business ? { shopId: new ObjectId(business) } : {}) }),
          db().shopOrders.countDocuments({ ...mine, status: { $in: STORE_VIEWS[view] }, ...(business ? { businessId: new ObjectId(business) } : {}) }),
        ]);
        return print + store;
      };
      const [fresh, active] = await Promise.all([count("new"), count("active")]);
      return ok(request, { new: fresh, active });
    },
  );

  app.get(
    "/orders/all",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Orders to all your print shops, local shops and grocery stores, newest first",
        description: "`from` and `to` are days in India and both are included.",
        querystring: Strict({
          ...PageQuery,
          business: Type.Optional(ObjectIdString),
          view: Type.Optional(Type.Union([Type.Literal("new"), Type.Literal("active"), Type.Literal("past")])),
          from: Type.Optional(Day),
          to: Type.Optional(Day),
        }),
        response: { 200: ListEnvelope(Sale), ...Errors },
        security,
      },
    },
    async (request) => {
      const { business, view, from, to, cursor } = request.query;
      const limit = request.query.limit ?? DEFAULT_LIMIT;
      const vendorId = request.auth!.userId;
      const views: View[] = view ? [view] : ["new", "active", "past"];
      const shared = { vendorId, "payment.paidAt": { $type: "date" as const }, ...(from || to ? { createdAt: dayRange(from, to) } : {}) };
      const print = { ...shared, status: { $in: views.flatMap((v) => PRINT_VIEWS[v]) }, ...(business ? { shopId: new ObjectId(business) } : {}) } as Filter<PodOrderDoc>;
      const store = { ...shared, status: { $in: views.flatMap((v) => STORE_VIEWS[v]) }, ...(business ? { businessId: new ObjectId(business) } : {}) } as Filter<ShopOrderDoc>;
      // A page of each, then the newest of both: the cursor is a date and an id, so it holds for either collection.
      const [prints, stores] = await Promise.all([
        findPage(db().podOrders, { filter: print, sortField: "createdAt", cursor, limit }),
        findPage(db().shopOrders, { filter: store, sortField: "createdAt", cursor, limit }),
      ]);
      const both = [...prints.items.map((o) => ({ print: o, store: null, at: o.createdAt, id: o._id })), ...stores.items.map((o) => ({ print: null, store: o, at: o.createdAt, id: o._id }))].sort(
        (a, b) => b.at.getTime() - a.at.getTime() || (a.id.toHexString() < b.id.toHexString() ? 1 : -1),
      );
      const rows = both.slice(0, limit);
      const last = rows.at(-1);
      const more = both.length > limit || prints.nextCursor !== null || stores.nextCursor !== null;

      const links = photoLinks(app, request);
      const printViews = (await dueApplied(app, db(), rows.flatMap((r) => (r.print ? [r.print] : [])))).map((o) => shopOrderView(o, links));
      const storeDocs = rows.flatMap((r) => (r.store ? [r.store] : []));
      const storeViews = storeDocs.length ? await deskOrderViews(db(), await freshShop(app, db(), storeDocs)) : [];
      return page(
        request,
        rows.map((r) =>
          r.store
            ? { kind: moduleOfDoc(r.store), print: null, store: storeViews.find((v) => v.id === r.id.toHexString())! }
            : { kind: "print" as const, print: printViews.find((v) => v.id === r.id.toHexString())!, store: null },
        ),
        more && last ? encodeCursor(last.at, last.id) : null,
      );
    },
  );
};

export default sales;

export const MAX_DAYS = 366;
export const DEFAULT_DAYS = 30;
export const PeriodQuery = Strict({ ...BusinessQuery.properties, from: Type.Optional(Day), to: Type.Optional(Day) });

/** The days asked for, or the last `DEFAULT_DAYS` in India. */
export function periodOf(query: { from?: string; to?: string }): { from: string; to: string } {
  const today = dayOf(new Date());
  const to = query.to ?? (query.from && query.from > today ? query.from : today);
  return { from: query.from ?? addDays(to, 1 - DEFAULT_DAYS), to };
}

/** How many days that is, both included. Refuses days the wrong way round and more than a year. */
export function daysIn(from: string, to: string): number {
  dayRange(from, to);
  const length = Math.round((atTime(to, "00:00").getTime() - atTime(from, "00:00").getTime()) / DAY_MS) + 1;
  if (length > MAX_DAYS) throw new AppError("VALIDATION_FAILED", "Choose a year or less.", [{ path: "query/from", message: "Choose a year or less." }]);
  return length;
}
