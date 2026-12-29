import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type, type Static } from "typebox";
import { DateTime, Envelope, Errors, ListEnvelope, ObjectIdString, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { DeliveryJobDoc, PodOrderDoc, ShopOrderDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { AssignBody, DeliveryOptions } from "../delivery/contracts.js";
import { OPEN_TRIP } from "../delivery/stop.js";
import { assignTrip, cancelTrip, deliveryOptions, tellShop } from "../delivery/trips.js";
import { notifyOrder, notifyShop } from "../notifications/notify.js";
import { eventOf, moduleOfDoc } from "../shop/rules.js";
import { itemsText, orderLink } from "../shop/orders.js";
import { assignShopTrip, cancelShopTrip, shopDeliveryOptions } from "../shop/trips.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T, options = {}) => Type.Union([schema, Type.Null()], options);

/** Ruxstar partners the team can send for one order before it has to go another way. */
const MAX_PARTNER_TRIES = 3;
const LIMIT = 100;

const Kind = Type.Union([Type.Literal("print"), Type.Literal("shop"), Type.Literal("grocery")]);
const Carrier = Type.Union([Type.Literal("team"), Type.Literal("partner")], { description: "`team`: the shop's own people. `partner`: a Ruxstar partner" });
const TripStatus = Type.Union([Type.Literal("offered"), Type.Literal("accepted"), Type.Literal("picked_up"), Type.Literal("delivered"), Type.Literal("cancelled")]);
const Trip = Strict({
  id: ObjectIdString,
  carrier: Carrier,
  status: TripStatus,
  rider: Nullable(Type.String()),
  cancel: Nullable(
    Strict({
      by: Type.Union([Type.Literal("rider"), Type.Literal("shop"), Type.Literal("system"), Type.Literal("staff")]),
      reason: Type.String(),
      at: DateTime,
    }),
  ),
  timeline: Type.Array(Strict({ status: TripStatus, at: DateTime })),
});
const rowFields = {
  id: ObjectIdString,
  kind: Kind,
  orderNo: Type.Integer(),
  item: Type.String(),
  orderStatus: Type.String({ description: "The order's own status; the trip's is separate" }),
  business: Strict({ id: ObjectIdString, name: Type.String() }),
  customer: Type.String(),
  to: Type.String({ description: "City and pincode" }),
  trip: Nullable(Trip, { description: "The latest trip, or null when nobody has been sent yet" }),
  since: DateTime,
};
const Row = Strict(rowFields);
const Detail = Strict({
  ...rowFields,
  trips: Type.Array(Trip, { description: "Every trip, newest first" }),
  partnerTriesLeft: Type.Integer({ minimum: 0, description: "Ruxstar partners the team can still send for this order" }),
  next: Type.String({ description: "What to do next, in one sentence" }),
  options: DeliveryOptions.properties.data,
});
const Params = Strict({ kind: Kind, id: ObjectIdString });

type Order = { kind: "print"; o: PodOrderDoc } | { kind: "shop" | "grocery"; o: ShopOrderDoc };

const tripView = (j: DeliveryJobDoc, names: Map<string, string>): Static<typeof Trip> => ({
  id: j._id.toHexString(),
  carrier: j.carrier,
  status: j.status,
  rider: j.riderId ? (names.get(j.riderId.toHexString()) ?? "Someone") : null,
  cancel: j.cancel ? { by: j.cancel.by, reason: j.cancel.reason, at: j.cancel.at.toISOString() } : null,
  timeline: j.timeline.map((t) => ({ status: t.status, at: t.at.toISOString() })),
});

/** The console's delivery list: orders to send, trips on their way, and those whose trip was cancelled, with what the team can do. */
const deliveries: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function rows(orders: Order[]): Promise<Static<typeof Row>[]> {
    const jobs = await db()
      .deliveryJobs.find({ _id: { $in: orders.flatMap(({ o }) => (o.delivery ? [o.delivery.jobId] : [])) } })
      .toArray();
    const names = await riderNames(jobs);
    return orders.map(({ kind, o }) => {
      const job = o.delivery && jobs.find((j) => j._id.equals(o.delivery!.jobId));
      const print = kind === "print";
      return {
        id: o._id.toHexString(),
        kind,
        orderNo: o.orderNo,
        item: print ? `${o.productLabel} × ${o.quantity}` : itemsText(o),
        orderStatus: o.status,
        business: print ? { id: o.shopId.toHexString(), name: o.shopName } : { id: o.businessId.toHexString(), name: o.businessName },
        customer: o.address?.name ?? "Customer",
        to: o.address ? `${o.address.city} ${o.address.pincode}` : "",
        trip: job ? tripView(job, names) : null,
        since: (job?.cancel?.at ?? o.updatedAt).toISOString(),
      };
    });
  }

  async function riderNames(jobs: DeliveryJobDoc[]) {
    const ids = jobs.flatMap((j) => (j.riderId ? [j.riderId] : []));
    const users = await db().users.find({ _id: { $in: ids } }, { projection: { name: 1 } }).toArray();
    return new Map(users.map((u) => [u._id.toHexString(), u.name ?? "Someone"]));
  }

  async function load(kind: Static<typeof Kind>, id: string): Promise<Order> {
    const _id = new ObjectId(id);
    if (kind === "print") {
      const o = await db().podOrders.findOne({ _id });
      if (o) return { kind, o };
    } else {
      const o = await db().shopOrders.findOne({ _id });
      if (o && moduleOfDoc(o) === kind) return { kind, o };
    }
    throw new AppError("NOT_FOUND", "Order not found.");
  }

  const partnerTries = (id: ObjectId) => db().deliveryJobs.countDocuments({ orderId: id, carrier: "partner", status: "cancelled" });

  async function detail(order: Order): Promise<Static<typeof Detail>> {
    const [[row], jobs, tried, options] = await Promise.all([
      rows([order]),
      db().deliveryJobs.find({ orderId: order.o._id }).sort({ createdAt: -1 }).toArray(),
      partnerTries(order.o._id),
      order.kind === "print" ? deliveryOptions(db(), order.o) : shopDeliveryOptions(db(), order.o),
    ]);
    const names = await riderNames(jobs);
    const left = Math.max(0, MAX_PARTNER_TRIES - tried);
    const partner = left ? options.partner : { ...options.partner, available: false, reason: `${MAX_PARTNER_TRIES} Ruxstar partner trips were already cancelled.` };
    const team = options.team.some((t) => t.ready);
    const next = !options.canAssign
      ? (options.reason ?? "Nothing to do.")
      : partner.available
        ? "Send a Ruxstar partner, someone on the shop's team, or ask the shop to deliver it."
        : team
          ? "Send someone on the shop's team, or ask the shop to deliver it."
          : "Ask the shop to deliver it itself. If it can't, cancel and refund the order.";
    return { ...row!, trips: jobs.map((j) => tripView(j, names)), partnerTriesLeft: left, next, options: { ...options, partner } };
  }

  /** Tells the shop, and the customer when `customer` is given. */
  async function tell(order: Order, actor: ObjectId, shop: [string, string], customer?: [string, string]) {
    const { o } = order;
    const shopId = order.kind === "print" ? order.o.shopId : order.o.businessId;
    await tellShop(app, db(), { orderId: o._id, shopId, vendorId: o.vendorId, ...(order.kind === "print" ? {} : { orderType: "shop_order" as const }) }, actor, ...shop);
    if (!customer) return;
    const [title, body] = customer;
    if (order.kind === "print") await notifyOrder(db(), app.log, { to: o.customerId, actor, orderId: o._id, type: "order.updated", forShop: false, title, body });
    else await notifyShop(db(), app.log, { actor, type: eventOf(order.kind, "updated"), title, body, to: [{ userId: o.customerId, link: orderLink(order.o) }] });
  }

  app.get(
    "/deliveries",
    {
      preHandler: requireRuxstar("orders.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Orders to deliver across print, shops and groceries, longest waiting first",
        description:
          "Up to 100 at a time. `stopped`: ready, but the last trip was cancelled. `waiting`: ready and nobody sent yet. `moving`: a rider was asked, or has it. Pickup and cancelled orders are never here.",
        querystring: Strict({
          status: Type.Optional(Type.Union([Type.Literal("stopped"), Type.Literal("waiting"), Type.Literal("moving")], { default: "stopped" })),
        }),
        response: { 200: ListEnvelope(Row), ...Errors },
        security,
      },
    },
    async (request) => {
      const status = request.query.status ?? "stopped";
      const trip =
        status === "moving" ? { "delivery.status": { $in: OPEN_TRIP } } : status === "stopped" ? { "delivery.status": "cancelled" as const } : { delivery: null };
      const [print, shop] = await Promise.all([
        db()
          .podOrders.find({ status: status === "moving" ? { $in: ["ready", "out_for_delivery"] } : "ready", method: { $ne: "pickup" }, ...trip } as never)
          .sort({ updatedAt: 1 })
          .limit(LIMIT)
          .toArray(),
        db()
          .shopOrders.find({ status: status === "moving" ? { $in: ["packed", "out_for_delivery"] } : "packed", method: "delivery", ...trip } as never)
          .sort({ updatedAt: 1 })
          .limit(LIMIT)
          .toArray(),
      ]);
      const list = await rows([...print.map((o): Order => ({ kind: "print", o })), ...shop.map((o): Order => ({ kind: moduleOfDoc(o), o }))]);
      return page(request, list.sort((a, b) => a.since.localeCompare(b.since)).slice(0, LIMIT), null);
    },
  );

  app.get(
    "/deliveries/:kind/:id",
    {
      preHandler: requireRuxstar("orders.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "One order's trips: who, when, why one was cancelled, and what can be done next",
        params: Params,
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => ok(request, await detail(await load(request.params.kind, request.params.id))),
  );

  app.post(
    "/deliveries/:kind/:id/assign",
    {
      preHandler: [requireRuxstar("orders.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Send a ready order again, with a Ruxstar partner or someone on the shop's team",
        description: "The same checks as the shop's own choice, so an order never has two riders. Partners up to 3 times an order. The customer pays nothing more. Audited.",
        params: Params,
        body: AssignBody,
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      if (request.body.carrier === "partner" && (await partnerTries(order.o._id)) >= MAX_PARTNER_TRIES) {
        throw new AppError("ORDER_STATE", `${MAX_PARTNER_TRIES} Ruxstar partner trips were already cancelled. Send the shop's team, or ask the shop to deliver it.`);
      }
      const by = { actor: actorOf(request), ip: request.ip };
      if (order.kind === "print") await assignTrip(app, db(), order.o, request.body, by);
      else await assignShopTrip(app, db(), order.o, request.body, by);
      const no = `#${order.o.orderNo}`;
      const who = request.body.carrier === "partner" ? "Ruxstar delivery partners" : "someone on your team";
      await tell(order, request.auth!.userId, [`Ruxstar is sending order ${no}`, `We asked ${who} to deliver it. Keep it packed.`], [`Finding a rider: ${no}`, "A rider is being arranged for your order. You pay nothing more."]);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/stop",
    {
      preHandler: [requireRuxstar("orders.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Cancel a trip before the rider picks the order up, so it can be sent another way",
        description: "Not once the rider has the parcel. The rider and the shop are told. Audited.",
        params: Params,
        body: Strict({ reason: Type.String({ minLength: 5, maxLength: 300 }) }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const reason = request.body.reason.trim();
      const by = { actor: actorOf(request), ip: request.ip, staffReason: reason };
      if (order.kind === "print") await cancelTrip(app, db(), order.o, by);
      else await cancelShopTrip(app, db(), order.o, by);
      await tell(order, request.auth!.userId, [`Delivery of #${order.o.orderNo} stopped`, `Ruxstar stopped it: ${reason}`]);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/ask-shop",
    {
      preHandler: [requireRuxstar("orders.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Ask the shop to deliver a ready order itself",
        description: "Only while nobody has it. The shop marks it out for delivery and delivered as usual. Audited.",
        params: Params,
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await load(request.params.kind, request.params.id);
      const now = await detail(order);
      if (!now.options.canAssign) throw new AppError("ORDER_STATE", now.options.reason ?? undefined);
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "delivery", businessId: new ObjectId(now.business.id) },
        action: "delivery.ask_shop",
        target: { type: order.kind === "print" ? "pod_order" : "shop_order", id: order.o._id },
        ip: request.ip,
      });
      await tell(order, request.auth!.userId, [`Please deliver order #${order.o.orderNo}`, "No rider is available. Deliver it yourself, then mark it out for delivery and delivered."]);
      return ok(request, now);
    },
  );
};

export default deliveries;
