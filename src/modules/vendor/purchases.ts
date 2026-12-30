import type { ObjectId } from "mongodb";
import type { Database, LedgerEntryDoc } from "../../platform/db.js";

type Source = LedgerEntryDoc["source"];

export interface Order {
  id: string;
  business: string;
  customer: string;
}

/** Every kind of order a vendor sells, by its ID or by who bought it. */
async function findOrders(db: Database, filterFor: (...types: Source["type"][]) => object): Promise<Order[]> {
  const fields = { projection: { businessId: 1, customerId: 1 } };
  const lists = await Promise.all([
    db.podOrders.find(filterFor("pod_order"), { projection: { shopId: 1, customerId: 1 } }).map((o) => ({ _id: o._id, businessId: o.shopId, customerId: o.customerId })).toArray(),
    db.shopOrders.find(filterFor("shop_order", "grocery_order"), fields).toArray(),
    db.eventOrders.find(filterFor("event_order"), fields).toArray(),
    db.coachingOrders.find(filterFor("coaching_order"), fields).toArray(),
    db.turfBookings.find(filterFor("turf_booking"), fields).toArray(),
    db.staysReservations.find(filterFor("stay_reservation"), fields).toArray(),
    db.gigOrders.find(filterFor("gig_order"), fields).toArray(),
    db.apptBookings.find(filterFor("salon_booking", "clinic_booking"), fields).toArray(),
    db.hallBookings.find(filterFor("hall_booking"), fields).toArray(),
    db.gymMemberships.find(filterFor("gym_membership"), fields).toArray(),
  ]);
  return lists.flat().flatMap((o) => (o.businessId ? [{ id: o._id.toHexString(), business: o.businessId.toHexString(), customer: o.customerId.toHexString() }] : []));
}

/** The business and customer of each order, booking or membership behind some ledger lines, by its ID. */
export async function ordersOf(db: Database, sources: Source[]): Promise<Map<string, Order>> {
  const found = await findOrders(db, (...types) => ({ _id: { $in: sources.filter((s) => types.includes(s.type)).map((s) => s.id) } }));
  return new Map(found.map((o) => [o.id, o]));
}

export interface Purchase extends Order {
  at: Date;
  /** The vendor's share, in paise, after refunds. */
  earned: number;
}

/**
 * What customers bought from a vendor up to a moment, the earliest first: paid for and not refunded in full, dated when
 * it was first paid. With `customers`, only theirs.
 */
export async function purchasesOf(db: Database, vendorId: ObjectId, range: { from?: Date; to: Date }, customers?: ObjectId[]): Promise<Purchase[]> {
  const kept = await db.ledgerEntries
    .aggregate<{ _id: Source; at: Date; left: number }>([
      { $match: { accountId: `vendor:${vendorId.toHexString()}`, kind: { $in: ["payment", "refund", "forfeit"] } } },
      { $group: { _id: { type: "$source.type", id: "$source.id" }, left: { $sum: "$signedPaise" }, at: { $min: "$at" } } },
      { $match: { left: { $gt: 0 }, at: { $lt: range.to, ...(range.from ? { $gte: range.from } : {}) } } },
      { $project: { at: 1, left: 1 } },
    ])
    .toArray();
  const orders = customers
    ? new Map((await findOrders(db, () => ({ vendorId, customerId: { $in: customers } }))).map((o) => [o.id, o]))
    : await ordersOf(db, kept.map((k) => k._id));
  return kept
    .flatMap((k) => {
      const order = orders.get(k._id.id.toHexString());
      return order ? [{ ...order, at: k.at, earned: k.left }] : [];
    })
    .sort((x, y) => x.at.getTime() - y.at.getTime());
}
