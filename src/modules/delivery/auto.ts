import type { FastifyInstance } from "fastify";
import { ObjectId, type ClientSession, type Filter, type UpdateFilter } from "mongodb";
import { CourierError, type CourierDesk, type Parcel } from "../../adapters/couriers.js";
import { writeAudit } from "../../platform/audit.js";
import type { AuditLogDoc, AutoTurn, BusinessDoc, Database, LedgerEntryDoc, OrderShipment, PodOrderDoc, ShopOrderDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { notifyOrder, notifyShop } from "../notifications/notify.js";
import { moveOrder, rupees, shopRefundable, UNDELIVERED } from "../pod/orders.js";
import { itemsText, moveShopOrder, orderLink } from "../shop/orders.js";
import { eventOf, moduleOfDoc, riderHeldOf, sourceTypeOf, vendorLeftOf } from "../shop/rules.js";
import { assignShopTrip } from "../shop/trips.js";
import { rankCouriers, RANKING_VERSION, type RankedCourier } from "./rank.js";
import { deliveryRules, isPaused } from "./rates.js";
import { courierBusy, OPEN_TRIP, tripActive } from "./stop.js";
import { assignTrip, riderProfile, tellShop } from "./trips.js";

/**
 * A shop on Automatic: a ready order goes to its own delivery person, then Ruxstar partners, then a courier company, whoever
 * can take it first. Groceries never go by courier. Each turn is claimed on the order before it is tried, so two workers can't
 * both send it, and a turn that fails or runs out leads to the next.
 */
export type Order = { kind: "print"; o: PodOrderDoc } | { kind: "shop" | "grocery"; o: ShopOrderDoc };
type AnyOrder = PodOrderDoc & ShopOrderDoc;

const TURNS: AutoTurn[] = ["team", "partner", "courier"];
/** How long the shop's own person has to accept. */
export const TEAM_MINUTES = 5;
/** Couriers tried for one parcel before giving up. */
const MAX_COURIERS = 3;
/** One worker at a time talks to Shiprocket about a parcel; another takes over when it stops. */
const LEASE_MS = 90_000;
/** How long an unclear booking is repeated before it is cancelled. */
const GIVE_UP_MS = 2 * 60 * 60_000;
/** Updates can be lost, so a moving parcel is looked up this often. */
const LOOK_MS = 60 * 60_000;
/** Couriers weigh parcels again and correct the charge for weeks, so it is looked up daily this long. */
const CHARGE_LOOK_MS = 24 * 60 * 60_000;
const CHARGE_DAYS_MS = 30 * CHARGE_LOOK_MS;

const SYSTEM: AuditLogDoc["actor"] = { id: null, kind: "system" };
export const orderKind = (o: PodOrderDoc | ShopOrderDoc): Order => ("businessId" in o ? { kind: moduleOfDoc(o), o } : { kind: "print", o });
const shopIdOf = (order: Order) => (order.kind === "print" ? order.o.shopId : order.o.businessId);
const readyOf = (order: Order) => (order.kind === "print" ? "ready" : "packed");
const targetOf = (order: Order) => (order.kind === "print" ? ("pod_order" as const) : ("shop_order" as const));
/** What the shop can still give up for this order. */
const leftOf = (order: Order) => (order.kind === "print" ? shopRefundable(order.o) : Math.max(0, vendorLeftOf(order.o) - riderHeldOf(order.o)));

/** Both kinds of order keep these fields the same way. */
const collection = (db: Database, order: Order) => (order.kind === "print" ? db.podOrders : db.shopOrders) as unknown as Database["podOrders"];
async function change(db: Database, order: Order, filter: Record<string, unknown>, update: UpdateFilter<AnyOrder>, session?: ClientSession): Promise<Order | null> {
  const after = await collection(db, order).findOneAndUpdate({ _id: order.o._id, ...filter } as Filter<PodOrderDoc>, update as UpdateFilter<PodOrderDoc>, {
    returnDocument: "after",
    ...(session ? { session } : {}),
  });
  return after ? orderKind(after) : null;
}
export const fresh = async (db: Database, order: Order): Promise<Order> => orderKind((await collection(db, order).findOne({ _id: order.o._id })) ?? order.o);

const NOT_BUSY = { "shipment.state": { $nin: ["booking", "booked", "returning"] } };

async function tell(app: FastifyInstance, db: Database, order: Order, shop: [string, string] | null, customer?: [string, string]) {
  const { o } = order;
  const actor = o.vendorId;
  if (shop) await tellShop(app, db, { orderId: o._id, shopId: shopIdOf(order), vendorId: o.vendorId, ...(order.kind === "print" ? {} : { orderType: "shop_order" as const }) }, actor, ...shop);
  if (!customer) return;
  const [title, body] = customer;
  if (order.kind === "print") await notifyOrder(db, app.log, { to: o.customerId, actor, orderId: o._id, type: "order.updated", forShop: false, title, body });
  else await notifyShop(db, app.log, { actor, type: eventOf(order.kind, "updated"), title, body, to: [{ userId: o.customerId, link: orderLink(order.o) }] });
}

/** Marking an order ready at a shop on Automatic starts the turns. Never throws: the order is ready either way. */
export async function startAuto<T extends PodOrderDoc | ShopOrderDoc>(app: FastifyInstance, db: Database, o: T, parcel?: Parcel | null): Promise<T> {
  const order = orderKind(o);
  if (o.status !== readyOf(order) || o.method === "pickup") return o;
  try {
    const shop = await db.businesses.findOne({ _id: shopIdOf(order) }, { projection: { "pod.ownDelivery": 1, "shop.ownDelivery": 1 } });
    // The customer paid for a courier company, so it goes straight to one, whatever the shop chose since.
    const picked = order.kind === "print" && Boolean(order.o.pickedCourier);
    const auto = picked || (order.kind === "print" ? shop?.pod?.ownDelivery : shop?.shop?.ownDelivery) === false;
    const set = { ...(parcel ? { parcel } : {}), ...(auto ? { auto: { state: "running" as const, tried: picked ? (["team", "partner"] as AutoTurn[]) : [], why: null, at: new Date() } } : {}) };
    if (!Object.keys(set).length) return o;
    const started = await change(db, order, { status: readyOf(order) }, { $set: set });
    return (started && auto ? (await advance(app, db, started)).o : (started ?? order).o) as T;
  } catch (err) {
    app.log.warn({ err: (err as Error).message, order: o._id.toHexString() }, "Ready order not sent automatically");
    return (await fresh(db, order)).o as T;
  }
}

/** Gives the order to the next one who can take it, or says why nobody can. */
export async function advance(app: FastifyInstance, db: Database, from: Order): Promise<Order> {
  let order = await fresh(db, from);
  const why: string[] = order.o.auto?.why ? [order.o.auto.why] : [];
  while (order.o.auto?.state === "running" && order.o.status === readyOf(order) && !tripActive(order.o) && !courierBusy(order.o)) {
    const turn = TURNS.find((t) => !order.o.auto!.tried.includes(t));
    if (!turn) {
      const reason = why.at(-1) ?? "Nobody could take it.";
      const stuck = await change(db, order, { "auto.state": "running", "auto.tried": { $size: order.o.auto.tried.length } }, { $set: { "auto.state": "stuck", "auto.why": reason, "auto.at": new Date(), updatedAt: new Date() } });
      if (stuck) await tell(app, db, stuck, [`Order #${stuck.o.orderNo} needs you`, `Nobody could take it automatically. ${reason} Deliver it yourself, or wait for Ruxstar to arrange it.`]);
      return stuck ?? (await fresh(db, order));
    }
    const claimed = await change(
      db,
      order,
      { status: readyOf(order), "auto.state": "running", "auto.tried": { $ne: turn }, "delivery.status": { $nin: OPEN_TRIP }, ...NOT_BUSY },
      { $push: { "auto.tried": turn }, $set: { "auto.at": new Date() } } as unknown as UpdateFilter<AnyOrder>,
    );
    if (!claimed) return fresh(db, order);
    try {
      const reason = turn === "team" ? await toTeam(app, db, claimed) : turn === "partner" ? await toPartners(app, db, claimed) : await toCourier(app, db, claimed);
      if (reason) {
        why.push(reason);
        await change(db, claimed, { "auto.state": "running" }, { $set: { "auto.why": reason } });
      }
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      why.push(err.message);
      await change(db, claimed, { "auto.state": "running" }, { $set: { "auto.why": err.message } });
    }
    order = await fresh(db, claimed);
  }
  return order;
}

const BY = { actor: SYSTEM, ip: null };

/** The shop's own person: verified, online and free. */
async function toTeam(app: FastifyInstance, db: Database, order: Order): Promise<string | null> {
  const places = await db.employments.find({ businessId: shopIdOf(order), status: "active", current: true, permissions: "orders.deliver" }).toArray();
  if (!places.length) return "The shop has no delivery person.";
  const ids = places.map((p) => p.userId);
  const [online, busy] = await Promise.all([
    db.riderStates.find({ _id: { $in: ids }, online: true }, { projection: { _id: 1 } }).toArray(),
    db.deliveryJobs.find({ riderId: { $in: ids }, busy: true }, { projection: { riderId: 1 } }).toArray(),
  ]);
  for (const place of places) {
    if (!online.some((r) => r._id.equals(place.userId)) || busy.some((j) => j.riderId!.equals(place.userId)) || !(await riderProfile(db, place.userId))) continue;
    const choice = { carrier: "team" as const, placeId: place._id.toHexString(), minutes: TEAM_MINUTES };
    if (order.kind === "print") await assignTrip(app, db, order.o, choice, BY);
    else await assignShopTrip(app, db, order.o, choice, BY);
    return null;
  }
  return "The shop's delivery person isn't free.";
}

async function toPartners(app: FastifyInstance, db: Database, order: Order): Promise<string | null> {
  if (order.kind === "print") await assignTrip(app, db, order.o, { carrier: "partner" }, BY);
  else await assignShopTrip(app, db, order.o, { carrier: "partner" }, BY);
  return null;
}

// Couriers.

const placeLine = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(", ");
const pickupName = (shop: BusinessDoc, line: string) => {
  let hash = 0;
  for (const c of `${line}|${shop.location?.pincode}|${shop.phone}`) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return `rx-${shop._id.toHexString()}-${hash.toString(36)}`;
};

/** What each courier asks for this parcel now, best first, and what the shop's share covers. Answers with why not, when there are none. */
export async function courierOffers(app: FastifyInstance, db: Database, order: Order, parcel = order.o.parcel): Promise<{ ranked: RankedCourier[]; left: number } | string> {
  const desk = app.couriers;
  if (order.kind === "grocery") return "Groceries don't go by courier.";
  const rules = await deliveryRules(db);
  if (!desk || !rules.couriers) return "Couriers are switched off.";
  const { o } = order;
  if (!parcel) return "The parcel's weight and size are missing.";
  const shop = await db.businesses.findOne({ _id: shopIdOf(order) });
  const to = o.address?.pincode;
  if (!shop?.location?.pincode) return "The shop's address has no PIN code.";
  if (!to) return "The customer's address has no PIN code.";
  let quotes;
  try {
    quotes = await desk.quotes(shop.location.pincode, to, parcel);
  } catch (err) {
    if (!(err instanceof CourierError)) throw err;
    return "Shiprocket didn't give prices.";
  }
  const ranked = rankCouriers(quotes.filter((q) => !isPaused(rules, q.name, o.address)));
  if (ranked.length) return { ranked, left: leftOf(order) };
  return quotes.length ? "Every courier that serves this address is paused." : "No courier serves this address.";
}

/** Picks the customer's courier, else the best one, that the shop's share covers and books it. Answers with why not, when nothing was booked. */
async function toCourier(app: FastifyInstance, db: Database, order: Order): Promise<string | null> {
  const found = await courierOffers(app, db, order);
  if (typeof found === "string") return found;
  const { ranked, left } = found;
  const picked = order.kind === "print" ? order.o.pickedCourier?.id : undefined;
  const options = ranked
    .filter((q) => q.charge <= left)
    .sort((a, b) => Number(b.id === picked) - Number(a.id === picked))
    .slice(0, MAX_COURIERS);
  if (!options.length) return `The cheapest courier costs ${rupees(Math.min(...ranked.map((q) => q.charge)))}, more than the shop's share.`;
  return send(app, db, order, options, ranked, "auto");
}

/** The Ruxstar team chose this courier at this price. The price is asked again first, so nobody books an old one. */
export async function sendByCourier(app: FastifyInstance, db: Database, from: Order, choice: { courierId: number; charge: number; parcel?: Parcel }, actor: AuditLogDoc["actor"], ip: string | null) {
  if (from.o.auto?.state === "running") throw new AppError("ORDER_STATE", "Automatic delivery is already finding someone.");
  const order = choice.parcel ? ((await change(db, from, { status: readyOf(from), ...NOT_BUSY }, { $set: { parcel: choice.parcel } })) ?? from) : from;
  const found = await courierOffers(app, db, order);
  if (typeof found === "string") throw new AppError("ORDER_STATE", found);
  const chosen = found.ranked.find((q) => q.id === choice.courierId);
  if (!chosen || chosen.charge !== choice.charge) throw new AppError("CONFLICT", "The prices just changed. Look at them again.");
  if (chosen.charge > found.left) throw new AppError("ORDER_STATE", `${chosen.name} costs ${rupees(chosen.charge)}, more than the shop's share.`);
  const best = found.ranked[0]!;
  await writeAudit(db, { actor, scope: { module: "delivery", businessId: shopIdOf(order) }, action: "delivery.courier_chosen", target: { type: targetOf(order), id: order.o._id }, diff: { courier: { from: `Recommended: ${best.name} ${rupees(best.charge)}`, to: `${chosen.name} ${rupees(chosen.charge)}` } }, ip });
  const reason = await send(app, db, order, [chosen], found.ranked, "staff");
  if (reason) throw new AppError("ORDER_STATE", reason);
}

/** Claims the order for these couriers, tried in turn, and books the first that takes it. */
async function send(app: FastifyInstance, db: Database, order: Order, options: RankedCourier[], ranked: RankedCourier[], by: "auto" | "staff"): Promise<string | null> {
  const now = new Date();
  const shipment: OrderShipment = {
    key: `RX-${order.o._id.toHexString()}-${now.getTime().toString(36)}`,
    state: "booking",
    options: options.map(({ id, name, charge, returnCharge, hours, score }) => ({ id, name, charge, returnCharge, hours, score })),
    at: 0,
    orderId: null,
    shipmentId: null,
    awb: null,
    labelUrl: null,
    status: null,
    statusLabel: null,
    lease: null,
    checkedAt: null,
    createdAt: now,
    ranking: { version: RANKING_VERSION, by, offers: ranked.slice(0, 30).map(({ id, name, charge, hours, pickup, onTime, returns, rating, score }) => ({ id, name, charge, hours, pickup, onTime, returns, rating, score })) },
  };
  const taken = by === "staff" ? { auto: { state: "off" as const, tried: ["courier" as const], why: null, at: now } } : {};
  const claimed = await change(db, order, { status: readyOf(order), "delivery.status": { $nin: OPEN_TRIP }, ...NOT_BUSY }, { $set: { shipment, ...taken, updatedAt: now } });
  if (!claimed) return by === "staff" ? "This order just changed. Try again." : null;
  await book(app, db, claimed);
  const after = await fresh(db, claimed);
  return after.o.shipment?.key === shipment.key && after.o.shipment.state === "failed" ? "No courier would take the parcel." : null;
}

const lease = (db: Database, order: Order, states: OrderShipment["state"][], now = new Date()) =>
  change(
    db,
    order,
    { "shipment.key": order.o.shipment!.key, "shipment.state": { $in: states }, $or: [{ "shipment.lease": null }, { "shipment.lease": { $lte: now } }] },
    { $set: { "shipment.lease": new Date(now.getTime() + LEASE_MS) } },
  );
const note = (db: Database, order: Order, fields: Partial<OrderShipment>) =>
  change(db, order, { "shipment.key": order.o.shipment!.key }, { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`shipment.${k}`, v])) });

/**
 * Books the claimed parcel, step by step. Each step is kept, and each call is safe to repeat, so a booking cut off half-way is
 * finished by the next run instead of being made twice.
 */
export async function book(app: FastifyInstance, db: Database, from: Order): Promise<void> {
  const desk = app.couriers;
  let order = desk && from.o.shipment ? await lease(db, from, ["booking"]) : null;
  if (!desk || !order) return;
  try {
    const { o } = order;
    const s = o.shipment!;
    if (!s.shipmentId) {
      const shop = (await db.businesses.findOne({ _id: shopIdOf(order) }))!;
      const at = shop.location!;
      const line = placeLine([at.doorNo, at.building, at.street, at.area]);
      const pickup = pickupName(shop, line);
      await desk.addPickup(pickup, { name: shop.name, phone: shop.phone ?? "", line, city: at.city, state: at.state, pincode: at.pincode! });
      const to = o.address!;
      const made = await desk.createOrder({
        key: s.key,
        pickup,
        to: { name: to.name, phone: to.phone, line: placeLine([to.line, to.landmark]), city: to.city, state: await desk.stateOf(to.pincode), pincode: to.pincode },
        items:
          order.kind === "print"
            ? [{ name: order.o.productLabel, units: order.o.quantity, price: Math.round(order.o.price.items / order.o.quantity) }]
            : [{ name: itemsText(order.o), units: 1, price: order.o.price.items }],
        value: o.price.items,
        parcel: o.parcel!,
        at: s.createdAt,
      });
      order = (await note(db, order, { orderId: made.orderId, shipmentId: made.shipmentId, ...(made.awb ? { awb: made.awb } : {}) })) ?? order;
    }
    while (!order.o.shipment!.awb) {
      const now: OrderShipment = order.o.shipment!;
      const option = now.options[now.at];
      if (!option) return await giveUp(db, desk, order);
      try {
        const { awb }: { awb: string } = await desk.assign(now.shipmentId!, option.id);
        order = (await note(db, order, { awb })) ?? order;
      } catch (err) {
        if (!(err instanceof CourierError && err.sure)) throw err;
        app.log.warn({ order: o._id.toHexString(), courier: option.name }, "Courier refused the parcel; trying the next");
        order = (await note(db, order, { at: now.at + 1 })) ?? order;
      }
    }
    await settle(app, db, order);
  } catch (err) {
    if (err instanceof CourierError && err.sure && !order.o.shipment!.awb) return giveUp(db, desk, order);
    // Hours of unclear answers: Shiprocket has to confirm the cancel before anyone else may take the order. Without that, it stays as it is.
    const s = (await fresh(db, order)).o.shipment!;
    if (s.key === order.o.shipment!.key && s.state === "booking" && Date.now() - s.createdAt.getTime() > GIVE_UP_MS) {
      try {
        if (s.orderId) await desk.cancel(s.orderId);
        await note(db, order, { state: "failed", lease: null });
        await change(db, order, { "auto.state": "running" }, { $set: { "auto.why": "Shiprocket didn't answer." } });
        return;
      } catch (again) {
        app.log.error({ err: (again as Error).message, order: from.o._id.toHexString() }, "Courier booking unclear for hours and it can't be cancelled; check it in Shiprocket");
      }
    }
    // Unknown: the lease runs out and the next run repeats the same step.
    app.log.warn({ err: (err as Error).message, order: from.o._id.toHexString() }, "Courier booking not finished; it is continued on the next run");
  }
}

/** Nothing was charged: the Shiprocket order is closed and the shop's share is free again. */
async function giveUp(db: Database, desk: CourierDesk, order: Order) {
  await note(db, order, { state: "failed", lease: null });
  if (order.o.shipment!.orderId) await desk.cancel(order.o.shipment!.orderId).catch(() => undefined);
}

const courierLedger = (order: Order, key: string, amount: number, at: Date): LedgerEntryDoc[] => {
  const source = { type: order.kind === "print" ? ("pod_order" as const) : sourceTypeOf(order.kind), id: order.o._id };
  return [
    { txnId: `courier:${key}`, kind: "courier", accountId: `vendor:${order.o.vendorId.toHexString()}`, bucket: "pending", signedPaise: -amount, source, at },
    { txnId: `courier:${key}`, kind: "courier", accountId: "ruxstar", bucket: "withdrawable", signedPaise: amount, source, at },
  ];
};

/** The courier is booked and paid from Ruxstar's wallet: the shop's share gives it back, in the same step that records it. */
async function settle(app: FastifyInstance, db: Database, order: Order) {
  const s = order.o.shipment!;
  const option = s.options[s.at]!;
  const now = new Date();
  const courier = { name: option.name, reference: s.awb!, url: `https://shiprocket.co/tracking/${encodeURIComponent(s.awb!)}`, at: now, by: null };
  const done = await db.transaction(async (session) => {
    const after = await change(
      db,
      order,
      { status: readyOf(order), "shipment.key": s.key, "shipment.state": "booking" },
      { $set: { "shipment.state": "booked", "shipment.lease": null, "shipment.checkedAt": now, courier, updatedAt: now }, $inc: { courierCost: option.charge } } as UpdateFilter<AnyOrder>,
      session,
    );
    if (!after) return null;
    for (const entry of courierLedger(after, s.key, option.charge, now)) await db.ledgerEntries.insertOne(entry, { session });
    await db.courierCharges.insertOne(
      {
        _id: s.key, kind: order.kind, orderId: order.o._id, orderNo: order.o.orderNo, business: order.kind === "print" ? order.o.shopName : order.o.businessName, courier: option.name, awb: s.awb!,
        shipmentId: s.shipmentId!, taken: option.charge, charged: null, gap: null, checkedAt: now, createdAt: now,
      },
      { session },
    );
    await writeAudit(db, { actor: SYSTEM, scope: { module: "delivery", businessId: shopIdOf(order) }, action: "delivery.courier_booked", target: { type: targetOf(order), id: order.o._id }, diff: { courier: { from: null, to: `${option.name} ${s.awb} ${rupees(option.charge)}` } }, ip: null }, session);
    return after;
  });
  if (!done) {
    // The order was cancelled meanwhile: the booking goes too, and the shop was never charged.
    const current = await fresh(db, order);
    if (current.o.status !== readyOf(order) && current.o.shipment?.key === s.key && current.o.shipment.state === "booking") {
      await app.couriers!.cancel(s.orderId!);
      await note(db, current, { state: "cancelled", lease: null });
    }
    return;
  }
  await pickupAndLabel(app, db, done);
  await tell(app, db, done, [`${option.name} is collecting #${done.o.orderNo}`, `Print the label and stick it on the parcel. ${rupees(option.charge)} of your share pays for it.`], [`Courier booked: #${done.o.orderNo}`, `${option.name} will bring your order. Tracking number: ${s.awb}.`]);
}

async function pickupAndLabel(app: FastifyInstance, db: Database, order: Order) {
  const s = order.o.shipment!;
  try {
    await app.couriers!.requestPickup(s.shipmentId!);
    const labelUrl = await app.couriers!.label(s.shipmentId!);
    if (labelUrl) await note(db, order, { labelUrl });
  } catch (err) {
    app.log.warn({ err: (err as Error).message, order: order.o._id.toHexString() }, "Courier pickup or label not ready; it is asked for again");
  }
}

// What happens to the parcel. Shiprocket is always asked, so a repeated, late or made-up update changes nothing.

const MOVING = [6, 17, 18, 21, 22, 38, 39, 42, 76, 77];
const DELIVERED = 7;
const RETURNING = [9, 40, 41, 46, 74, 78];
const RETURNED = [10, 14];
const CANCELLED = [8, 45];
const GONE = [12, 24, 25, 44];

export async function followParcel(app: FastifyInstance, db: Database, from: Order): Promise<void> {
  const desk = app.couriers;
  if (!desk || !from.o.shipment?.awb) return;
  const order = await lease(db, from, ["booked", "returning"]);
  if (!order) return;
  const s = order.o.shipment!;
  try {
    // Ruxstar closed the order before the courier came: the booking is cancelled, and the wallet gets it back.
    if (["cancelled", "refunded", "rejected"].includes(order.o.status)) {
      await desk.cancel(s.orderId!);
      await note(db, order, { state: "cancelled", lease: null });
      return;
    }
    if (order.o.status === "delivered") {
      await note(db, order, { state: "delivered", lease: null });
      return;
    }
    if (order.o.status === readyOf(order) && !s.labelUrl) await pickupAndLabel(app, db, order);
    const seen = await desk.track(s.awb!);
    await note(db, order, { lease: null, checkedAt: new Date(), ...(seen ? { status: seen.status, statusLabel: seen.label, due: seen.due ?? null, ...(seen.status === DELIVERED ? { proof: seen.proof ?? null } : {}) } : {}) });
    if (seen) await applyStatus(app, db, await fresh(db, order), seen.status);
  } catch (err) {
    await note(db, order, { lease: null, checkedAt: new Date() });
    if (!(err instanceof CourierError || (err instanceof AppError && err.code === "ORDER_STATE"))) throw err;
    app.log.warn({ err: err.message, order: order.o._id.toHexString() }, "Courier update not applied; it is looked up again");
  }
}

const by = { kind: "rider" as const, actor: SYSTEM, ip: null };
const step = (app: FastifyInstance, db: Database, order: Order, to: "out_for_delivery" | "delivered" | "back", extra: { set?: Record<string, unknown>; inside?: (session: ClientSession) => Promise<void>; news: [string, string] }) =>
  order.kind === "print"
    ? moveOrder(app, db, order.o, to === "back" ? "ready" : to, by, extra)
    : moveShopOrder(app, db, order.o, to === "back" ? "packed" : to, by, extra);

async function applyStatus(app: FastifyInstance, db: Database, order: Order, status: number) {
  const s = order.o.shipment!;
  const option = s.options[s.at]!;
  const no = `#${order.o.orderNo}`;
  const waiting = order.o.status === readyOf(order);
  const out = order.o.status === "out_for_delivery";
  if (waiting && (MOVING.includes(status) || status === DELIVERED || RETURNING.includes(status) || RETURNED.includes(status))) {
    await step(app, db, order, "out_for_delivery", { news: ["On the way", `${option.name} has your order. Tracking number: ${s.awb}.`] });
    return applyStatus(app, db, await fresh(db, order), status);
  }
  if (out && status === DELIVERED) {
    await step(app, db, order, "delivered", { set: { "shipment.state": "delivered" }, inside: async (session) => void (s.proof || (await db.courierCharges.updateOne({ _id: s.key }, { $set: { noProof: true } }, { session }))), news: ["Delivered", `${option.name} delivered your order. If it didn't arrive, tell us from the order.`] });
    await tell(app, db, order, [`${no} was delivered`, `${option.name} delivered it.`]);
  } else if (out && status === UNDELIVERED && s.state === "booked") {
    await attemptFailed(app, db, order);
  } else if (out && RETURNING.includes(status) && s.state === "booked") {
    if (await change(db, order, { "shipment.key": s.key, "shipment.state": "booked" }, { $set: { "shipment.state": "returning" } })) {
      await tell(app, db, order, [`${no} is coming back`, `${option.name} couldn't deliver it and is returning it to you.`], [`Delivery problem: ${no}`, "The courier couldn't deliver it. Ruxstar will contact you about it."]);
    }
  } else if (out && RETURNED.includes(status)) {
    // The return is charged too, never beyond what the shop still has in this order.
    const charge = Math.min(option.returnCharge, leftOf(order));
    const now = new Date();
    await step(app, db, order, "back", {
      set: { "shipment.state": "returned", courier: null, courierCost: (order.o.courierCost ?? 0) + charge, "auto.state": "stuck", "auto.why": "The courier brought it back.", "auto.at": now },
      inside: async (session) => {
        if (charge) for (const entry of courierLedger(order, `${s.key}:return`, charge, now)) await db.ledgerEntries.insertOne(entry, { session });
        await db.courierCharges.updateOne({ _id: s.key }, { $inc: { taken: charge }, $set: { gap: null } }, { session });
      },
      news: ["Delivery is being arranged again", "The courier couldn't deliver it. You pay nothing more."],
    });
    await tell(app, db, order, [`${no} came back`, `${option.name} returned it.${charge ? ` ${rupees(charge)} of your share paid for the return.` : ""}`]);
  } else if (waiting && CANCELLED.includes(status)) {
    await credit(db, order, "The courier cancelled the pickup.");
    await advance(app, db, order);
  } else if (out && GONE.includes(status)) {
    if (await change(db, order, { "auto.state": { $ne: "stuck" } }, { $set: { "auto.state": "stuck", "auto.why": "The courier lost or damaged the parcel.", "auto.at": new Date() } })) {
      await tell(app, db, order, [`Problem with ${no}`, `${option.name} reported the parcel lost or damaged. Ruxstar is looking into it.`]);
    }
  }
}

/** The courier couldn't deliver this time: the shop and the customer are told once for each attempt, with the courier's reason. */
async function attemptFailed(app: FastifyInstance, db: Database, order: Order) {
  const s = order.o.shipment!;
  const told = s.failed?.attempt ?? 0;
  // Without an answer the first attempt is still told, just without the reason.
  const seen = await app.couriers!.failedAttempt(s.awb!).catch((err: unknown) => {
    if (!(err instanceof CourierError)) throw err;
    return null;
  });
  const failed = seen ?? { attempt: Math.max(told, 1), reason: null };
  if (failed.attempt <= told) return;
  if (!(await change(db, order, { "shipment.key": s.key, "shipment.failed.attempt": { $not: { $gte: failed.attempt } } }, { $set: { "shipment.failed": failed, updatedAt: new Date() } }))) return;
  const no = `#${order.o.orderNo}`;
  const why = `${s.options[s.at]!.name} couldn't deliver it${failed.reason ? `: ${failed.reason}` : ""}.`;
  await tell(app, db, order, [`Delivery attempt failed: ${no}`, `${why} Ruxstar is looking into it.`], [`Delivery attempt failed: ${no}`, `${why} Keep your phone on so the courier can reach you.`]);
}

/** After this many failed tries the courier brings it back anyway. */
export const MAX_ATTEMPTS = 3;
/** The next day couriers deliver on, in India: not today, and not a Sunday. */
export function nextTryDay(now = new Date()) {
  const day = new Date(now.getTime() + 5.5 * 60 * 60_000 + 24 * 60 * 60_000);
  if (day.getUTCDay() === 0) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}
/** The failed attempt still waiting for the team's answer, or null. */
export const unanswered = (o: Pick<PodOrderDoc | ShopOrderDoc, "status" | "shipment">) => {
  const s = o.shipment;
  if (o.status !== "out_for_delivery" || s?.state !== "booked" || s.status !== UNDELIVERED || !s.failed) return null;
  return (s.answer?.attempt ?? 0) < s.failed.attempt ? s.failed : null;
};

/** The Ruxstar team answers a failed attempt: try again on the next day, or bring it back. Asked once for each attempt. */
export async function answerAttempt(app: FastifyInstance, db: Database, order: Order, what: "retry" | "return", note: string, actor: AuditLogDoc["actor"], ip: string | null) {
  const s = order.o.shipment;
  const failed = unanswered(order.o);
  if (!app.couriers || !s || !failed) throw new AppError("ORDER_STATE", "There is no failed attempt waiting for an answer.");
  if (what === "retry" && failed.attempt >= MAX_ATTEMPTS) throw new AppError("ORDER_STATE", `The courier has tried ${failed.attempt} times already. Send it back.`);
  const now = new Date();
  const answer = { attempt: failed.attempt, do: what, date: what === "retry" ? nextTryDay(now) : null, at: now };
  const mine = { "shipment.key": s.key, "shipment.state": "booked", "shipment.failed.attempt": failed.attempt };
  if (!(await change(db, order, { ...mine, "shipment.answer.attempt": { $not: { $gte: failed.attempt } } }, { $set: { "shipment.answer": answer, updatedAt: now } }))) throw new AppError("ORDER_STATE", "Someone answered this attempt already.");
  try {
    await app.couriers.answerFailed(s.awb!, answer.date ? { do: "retry", date: answer.date, note } : { do: "return", note });
  } catch (err) {
    // Asking twice is harmless there, so an unclear answer is simply asked again.
    await change(db, order, { ...mine, "shipment.answer.at": now }, { $set: { "shipment.answer": s.answer ?? null } });
    if (!(err instanceof CourierError)) throw err;
    throw new AppError("ORDER_STATE", err.sure ? "Shiprocket refused it. Look at the parcel in Shiprocket." : "Shiprocket didn't answer. Try again in a minute.");
  }
  await writeAudit(db, { actor, scope: { module: "delivery", businessId: shopIdOf(order) }, action: `delivery.courier_${what}`, target: { type: targetOf(order), id: order.o._id }, diff: { attempt: { from: null, to: failed.attempt }, date: { from: null, to: answer.date }, reason: { from: null, to: note } }, ip });
  const no = `#${order.o.orderNo}`;
  const name = s.options[s.at]!.name;
  if (answer.date) {
    const day = new Date(`${answer.date}T06:00:00Z`).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
    await tell(app, db, order, [`Another try: ${no}`, `Ruxstar asked ${name} to deliver it again on ${day}.`], [`Another try: ${no}`, `We asked ${name} to deliver it again on ${day}. Keep your phone on.`]);
  } else {
    await tell(app, db, order, [`${no} is being sent back`, `Ruxstar asked ${name} to bring it back to you: ${note}`]);
  }
}

/** What Shiprocket charged in the end, against what the shop paid. Only noted for the team; no money moves. */
async function checkCharges(app: FastifyInstance, db: Database, now: Date) {
  const due = await db.courierCharges.find({ checkedAt: { $lte: new Date(now.getTime() - CHARGE_LOOK_MS) }, createdAt: { $gte: new Date(now.getTime() - CHARGE_DAYS_MS) } }).limit(50).toArray();
  for (const row of due) {
    try {
      const charged = await app.couriers!.charged(row.shipmentId);
      // `taken` in the filter: a return booked meanwhile changes it, and the next look compares again.
      await db.courierCharges.updateOne({ _id: row._id, taken: row.taken }, { $set: { checkedAt: now, ...(charged === null ? {} : { charged, gap: charged - row.taken }) } });
    } catch (err) {
      await db.courierCharges.updateOne({ _id: row._id }, { $set: { checkedAt: now } });
      app.log.warn({ err: (err as Error).message, order: row.orderId.toHexString() }, "Courier charge not looked up; it is asked for again tomorrow");
    }
    if (!row.noProof) continue;
    // Couriers often add the photo a day later.
    const proof = (await app.couriers!.track(row.awb).catch(() => null))?.proof;
    if (!proof) continue;
    const orders = (row.kind === "print" ? db.podOrders : db.shopOrders) as unknown as Database["podOrders"];
    await orders.updateOne({ _id: row.orderId, "shipment.key": row._id }, { $set: { "shipment.proof": proof } });
    await db.courierCharges.updateOne({ _id: row._id }, { $set: { noProof: false } });
  }
}

/** A booking cancelled before pickup: Shiprocket gives the charge back to the wallet, and the shop gets it back here, once. */
async function credit(db: Database, order: Order, why: string, actor = SYSTEM, off = false) {
  const s = order.o.shipment!;
  const charge = s.options[s.at]!.charge;
  const now = new Date();
  await db.transaction(async (session) => {
    const after = await change(
      db,
      order,
      { status: readyOf(order), "shipment.key": s.key, "shipment.state": "booked" },
      { $set: { "shipment.state": "cancelled", "shipment.lease": null, courier: null, ...(order.o.auto ? { "auto.why": why, ...(off ? { "auto.state": "off" as const } : {}) } : {}), updatedAt: now }, $inc: { courierCost: -charge } } as UpdateFilter<AnyOrder>,
      session,
    );
    if (!after) throw new AppError("ORDER_STATE");
    for (const entry of courierLedger(order, `${s.key}:cancel`, -charge, now)) await db.ledgerEntries.insertOne(entry, { session });
    await db.courierCharges.deleteOne({ _id: s.key }, { session });
    await writeAudit(db, { actor, scope: { module: "delivery", businessId: shopIdOf(order) }, action: "delivery.courier_cancelled", target: { type: targetOf(order), id: order.o._id }, diff: { courier: { from: s.awb, to: null } }, ip: null }, session);
  });
}

/** The Ruxstar team stops a courier before it collects the parcel. */
export async function cancelCourier(app: FastifyInstance, db: Database, order: Order, actor: AuditLogDoc["actor"], reason: string) {
  const s = order.o.shipment;
  if (!app.couriers || s?.state !== "booked" || order.o.status !== readyOf(order)) throw new AppError("ORDER_STATE", "The courier has it already, or none is booked.");
  try {
    await app.couriers.cancel(s.orderId!);
  } catch (err) {
    if (!(err instanceof CourierError)) throw err;
    throw new AppError("ORDER_STATE", err.sure ? "Shiprocket can't cancel it any more." : "Shiprocket didn't answer. Try again in a minute.");
  }
  await credit(db, order, reason, actor, true);
}

/** Every minute or so: bookings cut off half-way, turns that ran out, and parcels not heard about for an hour. */
export async function sweepAuto(app: FastifyInstance, db: Database, now = new Date()) {
  const quiet = new Date(now.getTime() - LEASE_MS);
  const free = { $or: [{ "shipment.lease": null }, { "shipment.lease": { $lte: now } }] };
  const count = { sent: 0, booked: 0, followed: 0 };
  const each = async (filter: Record<string, unknown>, run: (order: Order) => Promise<unknown>, key: keyof typeof count) => {
    const found = [...(await db.podOrders.find(filter as Filter<PodOrderDoc>).limit(50).toArray()), ...(await db.shopOrders.find(filter as Filter<ShopOrderDoc>).limit(50).toArray())];
    for (const o of found) {
      try {
        await run(orderKind(o));
        count[key] += 1;
      } catch (err) {
        app.log.error({ err: (err as Error).message, order: o._id.toHexString() }, "Automatic delivery step failed; it is retried on the next run");
      }
    }
  };
  if (app.couriers) {
    await each({ "shipment.state": "booking", ...free }, async (order) => (await book(app, db, order), advance(app, db, order)), "booked");
    await each({ "shipment.state": { $in: ["booked", "returning"] }, "shipment.checkedAt": { $lte: new Date(now.getTime() - LOOK_MS) }, ...free }, (order) => followParcel(app, db, order), "followed");
    await checkCharges(app, db, now);
  }
  await each({ "auto.state": "running", "auto.at": { $lte: quiet }, status: { $in: ["ready", "packed"] }, "delivery.status": { $nin: OPEN_TRIP }, ...NOT_BUSY }, (order) => advance(app, db, order), "sent");
  return count;
}

export async function orderByAwb(db: Database, awb: string): Promise<Order | null> {
  const o = (await db.podOrders.findOne({ "shipment.awb": awb })) ?? (await db.shopOrders.findOne({ "shipment.awb": awb }));
  return o ? orderKind(o) : null;
}

export const orderById = async (db: Database, id: ObjectId, shopOrder: boolean): Promise<Order | null> => {
  const o = shopOrder ? await db.shopOrders.findOne({ _id: id }) : await db.podOrders.findOne({ _id: id });
  return o ? orderKind(o) : null;
};
