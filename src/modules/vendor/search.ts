import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type, type Static } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { InvoiceDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { escapeRegex } from "../pod/shops.js";
import { moduleOfDoc } from "../shop/rules.js";
import { requireVendor } from "./businesses.js";
import { BusinessModule } from "./contracts.js";
import { BusinessQuery } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const EACH = 10;

const Found = Strict({
  kind: Type.Union([Type.Literal("order"), Type.Literal("booking"), Type.Literal("product"), Type.Literal("invoice")]),
  id: ObjectIdString,
  module: BusinessModule,
  listingId: Type.Union([ObjectIdString, Type.Null()], { description: "The event or course of a booking" }),
  title: Type.String(),
  detail: Type.String(),
  business: Type.String(),
  businessId: ObjectIdString,
});
type Found = Static<typeof Found>;

const MODULE_OF: Record<InvoiceDoc["source"]["type"], Found["module"]> = {
  pod_order: "pod",
  shop_order: "shop",
  grocery_order: "grocery",
  event_order: "events",
  coaching_order: "coaching",
  turf_booking: "turf",
  stay_reservation: "stays",
  gig_order: "gigs",
  salon_booking: "salon",
  clinic_booking: "clinic",
  hall_booking: "halls",
  gym_membership: "gym",
};

/** One search over everything a vendor's businesses sold and sell. */
const search: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/search",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Find your orders, bookings, products and invoices",
        description: `By order number, whole or part, with or without #; by the customer's name; by a product's name; or by an invoice number. Up to ${EACH} of each kind of record, the newest first.`,
        querystring: Strict({ ...BusinessQuery.properties, q: Type.String({ minLength: 1, maxLength: 60 }) }),
        response: { 200: Envelope(Type.Array(Found)), ...Errors },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const text = request.query.q.trim().replace(/^#\s*/, "");
      if (!text) return ok(request, []);
      const one = request.query.business ? new ObjectId(request.query.business) : null;
      const mine = { vendorId, ...(one ? { businessId: one } : {}) };
      const words = { $regex: escapeRegex(text), $options: "i" };
      const number = /^\d+$/.test(text);
      const match = (name: string) => (number ? { $expr: { $regexMatch: { input: { $toString: "$orderNo" }, regex: text } } } : { [name]: words });
      const newest = { sort: { _id: -1 as const }, limit: EACH };
      const paid = { "payment.paidAt": { $type: "date" as const } };
      const sold = { status: { $nin: ["awaiting_payment"] as never[] } };

      const [prints, stores, gigs, events, courses, turf, stays, appts, halls, gyms, products, invoices] = await Promise.all([
        db().podOrders.find({ vendorId, ...(one ? { shopId: one } : {}), ...paid, ...match("address.name") }, newest).toArray(),
        db().shopOrders.find({ ...mine, ...paid, ...match("customerName") }, newest).toArray(),
        db().gigOrders.find({ ...mine, ...sold, ...match("customerName") }, newest).toArray(),
        db().eventOrders.find({ ...mine, ...sold, ...match("eventTitle") }, newest).toArray(),
        db().coachingOrders.find({ ...mine, ...sold, ...match("student.name") }, newest).toArray(),
        db().turfBookings.find({ ...mine, ...sold, ...match("customerName") }, newest).toArray(),
        db().staysReservations.find({ ...mine, ...sold, ...match("customerName") }, newest).toArray(),
        db().apptBookings.find({ ...mine, ...sold, ...match("customerName") }, newest).toArray(),
        db().hallBookings.find({ ...mine, ...sold, ...match("customerName") }, newest).toArray(),
        db().gymMemberships.find({ ...mine, ...sold, ...match("customerName") }, newest).toArray(),
        db().shopProducts.find({ ...mine, status: { $ne: "removed" }, title: words }, newest).toArray(),
        db().invoices.find({ ...mine, role: "supply", $or: [{ number: words }, ...(number ? [{ "source.orderNo": Number(text) }] : [])] }, newest).toArray(),
      ]);

      const sale = (kind: "order" | "booking", module: Found["module"], o: { _id: ObjectId; orderNo: number; businessId?: ObjectId | null }, business: string, detail: string, listing?: ObjectId): Found[] =>
        o.businessId
          ? [{ kind, id: o._id.toHexString(), module, listingId: listing?.toHexString() ?? null, title: `${kind === "order" ? "Order" : "Booking"} #${o.orderNo}`, detail, business, businessId: o.businessId.toHexString() }]
          : [];
      const shops = await db().businesses.find({ _id: { $in: products.map((p) => p.businessId) } }, { projection: { name: 1, module: 1 } }).toArray();
      const found: Found[] = [
        ...prints.flatMap((o) => sale("order", "pod", { ...o, businessId: o.shopId }, o.shopName, `${o.productLabel} · ${o.address?.name ?? "Pickup"}`)),
        ...stores.flatMap((o) => sale("order", moduleOfDoc(o), o, o.businessName, o.customerName)),
        ...gigs.flatMap((o) => sale("order", "gigs", o, o.businessName, `${o.title} · ${o.customerName}`)),
        ...events.flatMap((o) => sale("booking", "events", o, o.businessName, o.eventTitle, o.eventId)),
        ...courses.flatMap((o) => sale("booking", "coaching", o, o.businessName, `${o.courseTitle} · ${o.student.name}`, o.courseId)),
        ...turf.flatMap((o) => sale("booking", "turf", o, o.businessName, `${o.courtName} · ${o.customerName}`)),
        ...stays.flatMap((o) => sale("booking", "stays", o, o.businessName, `${o.propertyName} · ${o.customerName}`)),
        ...appts.flatMap((o) => sale("booking", o.module, o, o.businessName, `${o.placeName} · ${o.customerName}`)),
        ...halls.flatMap((o) => sale("booking", "halls", o, o.businessName, `${o.hallName} · ${o.customerName}`)),
        ...gyms.flatMap((o) => sale("booking", "gym", o, o.businessName, `${o.gymName} · ${o.customerName}`)),
        ...products.flatMap((p): Found[] => {
          const shop = shops.find((b) => b._id.equals(p.businessId));
          if (!shop) return [];
          const stock = p.variants.reduce((n, v) => n + v.stock, 0);
          return [{ kind: "product", id: p._id.toHexString(), module: shop.module, listingId: null, title: p.title, detail: p.status === "live" ? `${stock} in stock` : "Hidden", business: shop.name, businessId: shop._id.toHexString() }];
        }),
        ...invoices.map((i): Found => ({
          kind: "invoice",
          id: i._id.toHexString(),
          module: MODULE_OF[i.source.type],
          listingId: null,
          title: i.number,
          detail: `${i.kind === "credit_note" ? "Credit note" : "Invoice"} for order #${i.source.orderNo}`,
          business: i.businessName,
          businessId: i.businessId.toHexString(),
        })),
      ];
      return ok(request, found);
    },
  );
};

export default search;
