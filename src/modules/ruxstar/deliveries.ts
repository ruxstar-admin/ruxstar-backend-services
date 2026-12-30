import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type ClientSession } from "mongodb";
import { Type, type Static } from "typebox";
import { DateTime, Envelope, Errors, ListEnvelope, ObjectIdString, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { CourierClaim, DeliveryJobDoc, OrderCourier, PodOrderDoc, ShopOrderDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { AssignBody, DeliveryOptions } from "../delivery/contracts.js";
import { OPEN_TRIP, tripActive } from "../delivery/stop.js";
import { assignTrip, cancelTrip, deliveryOptions, tellShop } from "../delivery/trips.js";
import { notifyOrder, notifyShop } from "../notifications/notify.js";
import { eventOf, moduleOfDoc } from "../shop/rules.js";
import { courierView, moveOrder, sendingView } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { advance, answerAttempt, cancelCourier, courierOffers, fresh as freshOrder, MAX_ATTEMPTS, sendByCourier, unanswered } from "../delivery/auto.js";
import { hasHistory, topCouriers } from "../delivery/rank.js";
import { COURIER_HAS_IT, courierBusy } from "../delivery/stop.js";
import { CourierView, ParcelBody, SendingView } from "../pod/contracts.js";
import { itemsText, moveShopOrder, orderLink } from "../shop/orders.js";
import { assignShopTrip, cancelShopTrip, shopDeliveryOptions } from "../shop/trips.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T, options = {}) => Type.Union([schema, Type.Null()], options);

/** Ruxstar partners the team can send for one order before it has to go another way. */
const MAX_PARTNER_TRIES = 3;
const LIMIT = 100;
/** Waiting longer than this for the next step marks an order late. */
const LATE_MS = 60 * 60_000;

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
  late: Type.Boolean({ description: "Waiting over an hour to be accepted or sent" }),
  courier: Nullable(CourierView, { description: "The courier company that has it" }),
  sending: Type.Optional(Nullable(SendingView, { description: "Automatic delivery, while it is at work" })),
  hasParcel: Type.Optional(Type.Boolean({ description: "The parcel's weight and size are known" })),
  handler: Nullable(Strict({ id: ObjectIdString, name: Type.String(), at: DateTime }), { description: "Who on the Ruxstar team is looking after it" }),
};
const ClaimKind = Type.Union([Type.Literal("lost"), Type.Literal("damaged")]);
const Claim = Strict({
  id: ObjectIdString,
  kind: ClaimKind,
  courier: Type.String(),
  reference: Type.String({ description: "The tracking (AWB) number" }),
  note: Type.String(),
  status: Type.Union([Type.Literal("open"), Type.Literal("paid"), Type.Literal("refused")]),
  at: DateTime,
  by: Type.String(),
  amount: Nullable(Type.Integer({ description: "Paise the courier paid" })),
  closed: Nullable(Strict({ at: DateTime, by: Type.String(), note: Type.String() })),
});
const Row = Strict(rowFields);
const Detail = Strict({
  ...rowFields,
  trips: Type.Array(Trip, { description: "Every trip, newest first" }),
  partnerTriesLeft: Type.Integer({ minimum: 0, description: "Ruxstar partners the team can still send for this order" }),
  next: Type.String({ description: "What to do next, in one sentence" }),
  attempt: Type.Optional(
    Nullable(Strict({ canRetry: Type.Boolean({ description: "False after 3 tries" }) }), { description: "The courier couldn't deliver it, and nobody has told it what to do yet" }),
  ),
  proof: Type.Optional(
    Nullable(Strict({ how: Type.Union([Type.Literal("photo"), Type.Literal("code"), Type.Literal("none")]), url: Nullable(Type.String()) }), {
      description: "How the courier shows it was handed over, once delivered. none: it has shown nothing yet",
    }),
  ),
  options: DeliveryOptions.properties.data,
  rating: Type.Optional(Nullable(Strict({ stars: Type.Integer(), text: Nullable(Type.String()) }), { description: "The customer's rating of the delivery" })),
  claims: Type.Optional(Type.Array(Claim, { description: "What the courier was asked to pay for, newest first" })),
  canClaim: Type.Optional(Type.Boolean({ description: "A courier had this parcel" })),
});
const Params = Strict({ kind: Kind, id: ObjectIdString });
const Offers = Strict({
  left: Type.Integer({ description: "Paise of the shop's share a courier can cost" }),
  offers: Type.Array(
    Strict({
      id: Type.Integer(),
      name: Type.String(),
      charge: Type.Integer({ description: "Paise, out of the shop's share" }),
      returnCharge: Type.Integer({ description: "Paise, charged as well if the parcel comes back" }),
      hours: Nullable(Type.Number({ description: "Until it arrives, as the courier says" })),
      score: Type.Integer({ description: "Out of 100, by price, time, and how it picks up and delivers" }),
      best: Type.Boolean(),
      cheapest: Type.Boolean(),
      fastest: Type.Boolean(),
      history: Type.Boolean({ description: "False when Shiprocket has little history of it, so the score is partly a guess" }),
      affordable: Type.Boolean({ description: "The shop's share covers it" }),
    }),
    { description: "Best first" },
  ),
});
const Charge = Strict({
  id: Type.String(),
  kind: Kind,
  orderId: ObjectIdString,
  orderNo: Type.Integer(),
  business: Type.String(),
  courier: Type.String(),
  reference: Type.String({ description: "The tracking (AWB) number" }),
  taken: Type.Integer({ description: "Paise taken from the shop's share" }),
  charged: Type.Integer({ description: "Paise Shiprocket charged in the end; the same as `taken` until it says" }),
  noProof: Type.Optional(Type.Boolean({ description: "Delivered, but the courier has shown no photo or code for it" })),
  at: DateTime,
});

/** The courier that has the parcel, or had it last. */
const courierOf = ({ o }: { o: PodOrderDoc | ShopOrderDoc }) => {
  if (o.courier) return { name: o.courier.name, reference: o.courier.reference };
  const s = o.shipment;
  return s?.awb && !["booking", "cancelled", "failed"].includes(s.state) ? { name: s.options[s.at]!.name, reference: s.awb } : null;
};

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
      const asked = o.status === "placed" || o.status === "paid";
      const since = o.status === "delivered" ? (o.deliveredAt ?? o.updatedAt) : asked ? (o.payment.paidAt ?? o.updatedAt) : (job?.cancel?.at ?? o.updatedAt);
      const waiting = asked || ((o.status === "ready" || o.status === "packed") && !tripActive(o) && !courierBusy(o));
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
        since: since.toISOString(),
        late: waiting && Date.now() - since.getTime() > LATE_MS,
        courier: courierView(o).courier ?? null,
        ...sendingView(o),
        hasParcel: !!o.parcel,
        handler: o.handler ? { id: o.handler.id.toHexString(), name: o.handler.name, at: o.handler.at.toISOString() } : null,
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
    const auto = order.o.auto?.state === "running" && !tripActive(order.o);
    const withCourier = order.o.courier && order.o.status === "out_for_delivery";
    const next = order.o.status === "delivered"
      ? "Delivered. Nothing to do."
      : courierBusy(order.o)
      ? order.o.shipment!.state === "returning"
        ? "The courier couldn’t deliver it and is bringing it back. Call the customer, then send it again when it is back at the shop."
        : courierView(order.o).courier?.failed
        ? unanswered(order.o)
          ? "The courier couldn’t deliver it. Call the customer, then ask for another try or have it sent back. Without an answer, the courier brings it back."
          : order.o.shipment!.answer?.do === "return"
            ? "The courier was asked to bring it back. Nothing to do until it is at the shop."
            : "The courier was asked to try again. Nothing to do yet."
        : "The courier was booked automatically and updates the order itself. You can cancel it until it is collected."
      : auto
      ? "Automatic delivery is finding someone. Nothing to do yet."
      : withCourier
      ? "Follow the courier’s tracking. Mark it delivered when it arrives, or take it back if the courier returns it."
      : order.o.status === "placed" || order.o.status === "paid"
      ? "The shop hasn’t accepted it yet. Call the shop."
      : !options.canAssign
      ? (options.reason ?? "Nothing to do.")
      : partner.available
        ? "Send a Ruxstar partner, someone on the shop's team, or ask the shop to deliver it."
        : team
          ? "Send someone on the shop's team, or ask the shop to deliver it."
          : "Ask the shop to deliver it itself. If it can't, cancel and refund the order.";
    const failed = unanswered(order.o);
    const s = order.o.shipment;
    const attempt = failed ? { canRetry: failed.attempt < MAX_ATTEMPTS } : null;
    const proof = s?.state === "delivered" && s.proof !== undefined ? (s.proof ?? { how: "none" as const, url: null }) : null;
    return { ...row!, trips: jobs.map((j) => tripView(j, names)), partnerTriesLeft: left, next, attempt, proof, options: { ...options, partner },
      rating: order.o.deliveryRating ? { stars: order.o.deliveryRating.stars, text: order.o.deliveryRating.text } : null,
      claims: (order.o.courierClaims ?? []).map((c) => ({ ...c, id: c.id.toHexString(), at: c.at.toISOString(), closed: c.closed ? { ...c.closed, at: c.closed.at.toISOString() } : null })).reverse(),
      canClaim: !!courierOf(order),
    };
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
    "/courier-charges",
    {
      preHandler: requireRuxstar("orders.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Courier parcels to check: charged differently from what the shop paid, or delivered without proof. Newest first",
        description: "Up to 100. Couriers weigh parcels again, so the final charge can differ. Looked up daily for 30 days after booking. A report only: nothing is taken or given back.",
        response: { 200: ListEnvelope(Charge), ...Errors },
        security,
      },
    },
    async (request) => {
      const list = await db().courierCharges.find({ $or: [{ gap: { $nin: [null, 0] } }, { noProof: true }] }).sort({ createdAt: -1 }).limit(LIMIT).toArray();
      const items = list.map((c) => ({ id: c._id, kind: c.kind, orderId: c.orderId.toHexString(), orderNo: c.orderNo, business: c.business, courier: c.courier, reference: c.awb, taken: c.taken, charged: c.charged ?? c.taken, noProof: !!c.noProof, at: c.createdAt.toISOString() }));
      return page(request, items, null);
    },
  );

  app.get(
    "/deliveries",
    {
      preHandler: requireRuxstar("orders.view", "list"),
      schema: {
        tags: ["ruxstar"],
        summary: "Orders to deliver across print, shops and groceries, longest waiting first",
        description:
          "Up to 100 at a time. `stopped`: ready, but the last trip was cancelled. `waiting`: ready and nobody sent yet. `moving`: a rider was asked, or a rider or courier has it. `new`: paid, and the shop hasn't accepted it yet. `delivered`: in the last 90 days, newest first. Pickup and cancelled orders are never here.",
        querystring: Strict({
          status: Type.Optional(Type.Union([Type.Literal("stopped"), Type.Literal("waiting"), Type.Literal("moving"), Type.Literal("new"), Type.Literal("delivered")], { default: "stopped" })),
          kind: Type.Optional(Kind),
          q: Type.Optional(Type.String({ maxLength: 60, description: "A shop's name, the customer's city, or an order number" })),
        }),
        response: { 200: ListEnvelope(Row), ...Errors },
        security,
      },
    },
    async (request) => {
      const status = request.query.status ?? "stopped";
      const { kind } = request.query;
      const q = request.query.q?.trim().replace(/^#/, "");
      const [printMine, shopMine] = [await onlyMine(request, "shopId"), await onlyMine(request)];
      const match = (shopName: string) => {
        const mine = shopName === "shopName" ? printMine : shopMine;
        if (!q) return mine;
        const words = { $regex: escapeRegex(q), $options: "i" };
        return { $and: [...(mine.$and ?? []), { $or: [{ [shopName]: words }, { "address.city": words }, ...(/^\d{1,15}$/.test(q) ? [{ orderNo: Number(q) }] : [])] }] };
      };
      const booked = ["booking", "booked", "returning"];
      const past = status === "delivered";
      const trip =
        status === "new"
          ? {}
          : past
          ? { deliveredAt: { $gte: new Date(Date.now() - 90 * 86_400_000) } }
          : status === "moving"
            ? { $or: [{ "delivery.status": { $in: OPEN_TRIP } }, { "shipment.state": { $in: booked } }, { status: "out_for_delivery", courier: { $ne: null } }] }
            : { "shipment.state": { $nin: booked }, ...(status === "stopped" ? { "delivery.status": "cancelled" as const } : { delivery: null }) };
      const [print, shop] = await Promise.all([
        kind && kind !== "print"
          ? []
          : db()
              .podOrders.find({ status: status === "new" ? "placed" : past ? "delivered" : status === "moving" ? { $in: ["ready", "out_for_delivery"] } : "ready", method: { $ne: "pickup" }, ...trip, ...match("shopName") } as never)
              .sort(past ? { deliveredAt: -1 } : { updatedAt: 1 })
              .limit(LIMIT)
              .toArray(),
        kind === "print"
          ? []
          : db()
              .shopOrders.find({
                status: status === "new" ? "paid" : past ? "delivered" : status === "moving" ? { $in: ["packed", "out_for_delivery"] } : "packed",
                method: "delivery",
                ...(kind ? { module: kind === "grocery" ? "grocery" : { $ne: "grocery" } } : {}),
                ...trip,
                ...match("businessName"),
              } as never)
              .sort(past ? { deliveredAt: -1 } : { updatedAt: 1 })
              .limit(LIMIT)
              .toArray(),
      ]);
      const list = await rows([...print.map((o): Order => ({ kind: "print", o })), ...shop.map((o): Order => ({ kind: moduleOfDoc(o), o }))]);
      return page(request, list.sort((a, b) => a.since.localeCompare(b.since) * (past ? -1 : 1)).slice(0, LIMIT), null);
    },
  );

  app.get(
    "/deliveries/:kind/:id",
    {
      preHandler: requireRuxstar("orders.view", { in: "delivery" }),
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
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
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
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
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
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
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

  /** Moves an order for the team, in one transaction with its record. Refused when a rider was given the order meanwhile. */
  async function move(order: Order, to: "out_for_delivery" | "delivered" | "back", request: Parameters<typeof actorOf>[0], action: string, set: Record<string, unknown>, news: [string, string], note?: string) {
    const by = { kind: "rider" as const, actor: actorOf(request), ip: request.ip };
    const inside = async (session: ClientSession, after: Pick<PodOrderDoc, "delivery" | "shipment" | "_id">) => {
      if (courierBusy(after) && to !== "delivered") throw new AppError("ORDER_STATE", COURIER_HAS_IT);
      if (tripActive(after)) throw new AppError("ORDER_STATE", "A rider has this order. Stop that trip first.");
      await writeAudit(
        db(),
        {
          actor: by.actor,
          scope: { module: "delivery", businessId: order.kind === "print" ? order.o.shopId : order.o.businessId },
          action,
          target: { type: order.kind === "print" ? "pod_order" : "shop_order", id: after._id },
          ...(note ? { diff: { courier: { from: null, to: note } } } : {}),
          ip: request.ip,
        },
        session,
      );
    };
    if (order.kind === "print") await moveOrder(app, db(), order.o, to === "back" ? "ready" : to, by, { set, inside, news });
    else await moveShopOrder(app, db(), order.o, to === "back" ? "packed" : to, by, { set, inside, news });
  }

  const courierHasIt = (order: Order) => {
    if (!order.o.courier || order.o.status !== "out_for_delivery") throw new AppError("ORDER_STATE", "No courier has this order.");
    return order.o.courier;
  };

  app.post(
    "/deliveries/:kind/:id/courier",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Record the courier company taking a ready order, or correct its details",
        description:
          "For a courier the team booked itself: nothing is booked or paid from here. The order goes out for delivery, and the customer and the shop see the tracking number. Refused while a rider has it. Audited.",
        params: Params,
        body: Strict({
          name: Type.String({ minLength: 2, maxLength: 60 }),
          reference: Type.String({ minLength: 4, maxLength: 40, pattern: "^[A-Za-z0-9-]+$", description: "The tracking (AWB) number" }),
          trackingUrl: Type.Optional(Nullable(Type.String({ maxLength: 500, pattern: "^https://\\S+$" }))),
        }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const { reference, trackingUrl } = request.body;
      const name = request.body.name.trim();
      if (name.length < 2) throw new AppError("VALIDATION_FAILED", "Give the courier's name.", [{ path: "body/name", message: "Too short" }]);
      const courier: OrderCourier = { name, reference, url: trackingUrl ?? null, at: order.o.courier?.at ?? new Date(), by: request.auth!.userId };
      const no = `#${order.o.orderNo}`;
      const line = `${name} has it. Tracking number: ${reference}.`;
      if (courierBusy(order.o)) throw new AppError("ORDER_STATE", COURIER_HAS_IT);
      if (order.o.courier && order.o.status === "out_for_delivery") {
        const now = new Date();
        const filter = { _id: order.o._id, status: "out_for_delivery" as const, "courier.reference": order.o.courier.reference };
        const set = { $set: { courier, updatedAt: now } };
        const done = await db().transaction(async (session) => {
          const res = order.kind === "print" ? await db().podOrders.updateOne(filter, set, { session }) : await db().shopOrders.updateOne(filter, set, { session });
          if (!res.matchedCount) return false;
          await writeAudit(
            db(),
            {
              actor: actorOf(request),
              scope: { module: "delivery", businessId: order.kind === "print" ? order.o.shopId : order.o.businessId },
              action: "delivery.courier",
              target: { type: order.kind === "print" ? "pod_order" : "shop_order", id: order.o._id },
              diff: { courier: { from: `${order.o.courier!.name} ${order.o.courier!.reference}`, to: `${name} ${reference}` } },
              ip: request.ip,
            },
            session,
          );
          return true;
        });
        if (!done) throw new AppError("ORDER_STATE");
        await tell(order, request.auth!.userId, [`Tracking changed: ${no}`, line], [`Tracking changed: ${no}`, line]);
      } else {
        const { options } = await detail(order);
        if (!options.canAssign) throw new AppError("ORDER_STATE", options.reason ?? undefined);
        await move(order, "out_for_delivery", request, "delivery.courier", { courier }, ["On the way", line], `${name} ${reference}`);
        await tell(order, request.auth!.userId, [`${no} is going by courier`, `${line} Hand the parcel to them.`]);
      }
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/courier-prices",
    {
      preHandler: requireRuxstar("orders.manage", { in: "delivery" }),
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        tags: ["ruxstar"],
        summary: "What each courier asks for a ready order's parcel now, best first",
        description: "Asked from Shiprocket each time; nothing is booked. Give `parcel` when the order has no weight and size yet.",
        params: Params,
        body: Strict({ parcel: Type.Optional(ParcelBody) }),
        response: { 200: Envelope(Offers), ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await load(request.params.kind, request.params.id);
      const { options } = await detail(order);
      if (!options.canAssign) throw new AppError("ORDER_STATE", options.reason ?? undefined);
      const found = await courierOffers(app, db(), order, request.body.parcel ?? order.o.parcel);
      if (typeof found === "string") throw new AppError("ORDER_STATE", found);
      const top = topCouriers(found.ranked);
      return ok(request, {
        left: found.left,
        offers: found.ranked.map((q) => ({
          id: q.id, name: q.name, charge: q.charge, returnCharge: q.returnCharge, hours: q.hours, score: q.score,
          best: q.id === top.best, cheapest: q.id === top.cheapest, fastest: q.id === top.fastest, history: hasHistory(q), affordable: q.charge <= found.left,
        })),
      });
    },
  );

  app.post(
    "/deliveries/:kind/:id/courier-book",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Book one of the couriers for a ready order, at the price shown",
        description: "Takes the charge from Ruxstar's Shiprocket wallet and from the shop's share. Refused with CONFLICT when the price changed meanwhile. Audited.",
        params: Params,
        body: Strict({ courierId: Type.Integer({ minimum: 1 }), charge: Type.Integer({ minimum: 1, description: "Paise, as shown" }), parcel: Type.Optional(ParcelBody) }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const { options } = await detail(order);
      if (!options.canAssign) throw new AppError("ORDER_STATE", options.reason ?? undefined);
      await sendByCourier(app, db(), order, request.body, actorOf(request), request.ip);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/automatic",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Send a ready order automatically, or try again after nobody could take it",
        description:
          "The shop's own person, then Ruxstar partners, then a courier company, whoever can take it first. What a rider or courier costs comes out of the shop's share. Audited.",
        params: Params,
        body: Strict({ parcel: Type.Optional(ParcelBody) }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const { options } = await detail(order);
      if (!options.canAssign) throw new AppError("ORDER_STATE", options.reason ?? undefined);
      if (order.o.auto?.state === "running") throw new AppError("ORDER_STATE", "Automatic delivery is already finding someone.");
      const now = new Date();
      const update = { $set: { auto: { state: "running" as const, tried: [], why: null, at: now }, ...(request.body.parcel ? { parcel: request.body.parcel } : {}), updatedAt: now } };
      const filter = { _id: order.o._id, updatedAt: order.o.updatedAt };
      const res = order.kind === "print" ? await db().podOrders.updateOne(filter, update) : await db().shopOrders.updateOne(filter, update);
      if (!res.matchedCount) throw new AppError("CONFLICT", "This order just changed. Try again.");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "delivery", businessId: order.kind === "print" ? order.o.shopId : order.o.businessId },
        action: "delivery.automatic",
        target: { type: order.kind === "print" ? "pod_order" : "shop_order", id: order.o._id },
        ip: request.ip,
      });
      await advance(app, db(), await freshOrder(db(), order));
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/courier-cancel",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Cancel an automatic courier booking before it is collected",
        description: "Cancelled at Shiprocket first; then the shop gets the charge back. Audited.",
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
      await cancelCourier(app, db(), order, actorOf(request), reason);
      await tell(order, request.auth!.userId, [`Courier cancelled: #${order.o.orderNo}`, `Ruxstar cancelled it: ${reason} The charge is back in your share.`], [`Delivery is being arranged again: #${order.o.orderNo}`, "You pay nothing more."]);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/courier-attempt",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Tell the courier what to do after a failed delivery attempt",
        description: "`retry`: again on the next day that isn't a Sunday, up to 3 tries in all. `return`: back to the shop, which pays the return charge once it arrives. Once for each attempt. Audited.",
        params: Params,
        body: Strict({ do: Type.Union([Type.Literal("retry"), Type.Literal("return")]), reason: Type.String({ minLength: 5, maxLength: 200, description: "The courier and the shop read it" }) }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      await answerAttempt(app, db(), await load(kind, id), request.body.do, request.body.reason.trim(), actorOf(request), request.ip);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/courier-delivered",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Mark a courier's parcel delivered",
        description: "The customer's report or return time and the shop's hold start now, as with any delivery. Audited.",
        params: Params,
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const courier = courierHasIt(order);
      await move(order, "delivered", request, "delivery.courier_delivered", order.o.shipment ? { "shipment.state": "delivered" } : {}, ["Delivered", `${courier.name} delivered your order. If it didn't arrive, tell us from the order.`]);
      await tell(order, request.auth!.userId, [`#${order.o.orderNo} was delivered`, `${courier.name} delivered it.`]);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/courier-back",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Take an order back from its courier, so it can be sent another way",
        description: "When the courier didn't collect it or brought it back. The booking itself is cancelled with the courier. Audited.",
        params: Params,
        body: Strict({ reason: Type.String({ minLength: 5, maxLength: 300 }) }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const courier = courierHasIt(order);
      const reason = request.body.reason.trim();
      await move(order, "back", request, "delivery.courier_back", { courier: null }, ["Delivery is being arranged again", "The courier couldn't deliver it. You pay nothing more."], `${courier.name} ${courier.reference}: ${reason}`);
      await tell(order, request.auth!.userId, [`Courier stopped: #${order.o.orderNo}`, `Ruxstar took it back from ${courier.name}: ${reason}`]);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  const nameOf = async (id: ObjectId) => {
    const user = await db().users.findOne({ _id: id }, { projection: { name: 1, username: 1 } });
    return user?.name || (user?.username ? `@${user.username}` : "Someone");
  };

  /** Changes an order's claims and records it, together. False when the order moved on meanwhile. */
  const saveClaim = (order: Order, filter: Record<string, unknown>, update: Record<string, unknown>, action: string, change: { from: string | null; to: string }, request: Parameters<typeof actorOf>[0]) =>
    db().transaction(async (session) => {
      const where = { _id: order.o._id, ...filter } as never;
      const res = order.kind === "print" ? await db().podOrders.updateOne(where, update as never, { session }) : await db().shopOrders.updateOne(where, update as never, { session });
      if (!res.matchedCount) return false;
      await writeAudit(
        db(),
        {
          actor: actorOf(request),
          scope: { module: "delivery", businessId: order.kind === "print" ? order.o.shopId : order.o.businessId },
          action,
          target: { type: order.kind === "print" ? "pod_order" : "shop_order", id: order.o._id },
          diff: { claim: change },
          ip: request.ip,
        },
        session,
      );
      return true;
    });

  app.post(
    "/deliveries/:kind/:id/claims",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Record a claim against the courier for a lost or damaged parcel",
        description: "A record only: nothing is sent to the courier or paid, and the customer's own report and refund never wait for it. One open claim of each kind. Audited.",
        params: Params,
        body: Strict({ kind: ClaimKind, note: Type.String({ minLength: 5, maxLength: 500, description: "What happened, and the evidence" }) }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const courier = courierOf(order);
      if (!courier) throw new AppError("ORDER_STATE", "No courier had this parcel.");
      const claim: CourierClaim = {
        id: new ObjectId(), kind: request.body.kind, courier: courier.name, reference: courier.reference, note: request.body.note.trim(), status: "open", at: new Date(), by: await nameOf(request.auth!.userId), amount: null, closed: null,
      };
      const done = await saveClaim(order, { courierClaims: { $not: { $elemMatch: { kind: claim.kind, status: "open" } } } }, { $push: { courierClaims: claim } }, "delivery.claim", { from: null, to: `${claim.kind}: ${courier.name} ${courier.reference}` }, request);
      if (!done) throw new AppError("ORDER_STATE", `A claim for a ${claim.kind} parcel is already open.`);
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/claims/:claimId/close",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Close a courier claim with what the courier answered",
        description: "`paid` needs the amount. A record only. Audited.",
        params: Strict({ ...Params.properties, claimId: ObjectIdString }),
        body: Strict({
          result: Type.Union([Type.Literal("paid"), Type.Literal("refused")]),
          amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000_000, description: "Paise" })),
          note: Type.String({ minLength: 5, maxLength: 500 }),
        }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id, claimId } = request.params;
      const { result, amount } = request.body;
      if (result === "paid" && !amount) throw new AppError("VALIDATION_FAILED", "Give the amount the courier paid.", [{ path: "body/amount", message: "Needed" }]);
      const order = await load(kind, id);
      const closed = { at: new Date(), by: await nameOf(request.auth!.userId), note: request.body.note.trim() };
      const done = await saveClaim(
        order,
        { courierClaims: { $elemMatch: { id: new ObjectId(claimId), status: "open" } } },
        { $set: { "courierClaims.$.status": result, "courierClaims.$.amount": result === "paid" ? amount : null, "courierClaims.$.closed": closed } },
        "delivery.claim_closed",
        { from: "open", to: result === "paid" ? `paid ${amount} paise` : result },
        request,
      );
      if (!done) throw new AppError("ORDER_STATE", "This claim is closed already.");
      return ok(request, await detail(await load(kind, id)));
    },
  );

  app.post(
    "/deliveries/:kind/:id/handle",
    {
      preHandler: [requireRuxstar("orders.manage", { in: "delivery" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Take an order's delivery on yourself, or let it go",
        description: "Shown to the rest of the team, so two people don't work on one order. It stops nobody else from acting.",
        params: Params,
        body: Strict({ on: Type.Boolean() }),
        response: { 200: Envelope(Detail), ...Errors },
        security,
      },
    },
    async (request) => {
      const { kind, id } = request.params;
      const order = await load(kind, id);
      const me = request.auth!.userId;
      const user = await db().users.findOne({ _id: me }, { projection: { name: 1, username: 1 } });
      const handler = request.body.on ? { id: me, name: user?.name || (user?.username ? `@${user.username}` : "Someone"), at: new Date() } : null;
      if (order.kind === "print") await db().podOrders.updateOne({ _id: order.o._id }, { $set: { handler } });
      else await db().shopOrders.updateOne({ _id: order.o._id }, { $set: { handler } });
      return ok(request, await detail(await load(kind, id)));
    },
  );
};

export default deliveries;
