import type { ObjectId } from "mongodb";
import type { Database, LedgerEntryDoc } from "../../platform/db.js";

/** Pending money that is not Ruxstar's, netted per sale. A release on the same sale brings it to zero. */
export interface HeldNet {
  type: LedgerEntryDoc["source"]["type"];
  id: ObjectId;
  amount: number;
  at: Date;
}

const SOURCE_MODULE: Partial<Record<HeldNet["type"], string>> = {
  pod_order: "pod",
  event_order: "events",
  coaching_order: "coaching",
  turf_booking: "turf",
  stay_reservation: "stays",
  shop_order: "shop",
  grocery_order: "grocery",
  gig_order: "gigs",
  salon_booking: "salon",
  clinic_booking: "clinic",
  hall_booking: "halls",
  gym_membership: "gym",
};

export const moduleOfHold = (type: HeldNet["type"]) => SOURCE_MODULE[type] ?? null;

/**
 * What the dashboard calls held: each sale's pending balance for vendors and partners, ignoring rows that net to
 * nothing or less. The same rows are what `GET /held-orders?balances=true` lists, so the total is their sum.
 */
export async function heldNets(db: Database): Promise<HeldNet[]> {
  const rows = await db.ledgerEntries
    .aggregate<{ _id: { type: HeldNet["type"]; id: ObjectId }; amount: number; at: Date }>(
      [
        { $match: { bucket: "pending", accountId: { $ne: "ruxstar" } } },
        { $group: { _id: { type: "$source.type", id: "$source.id" }, amount: { $sum: "$signedPaise" }, at: { $max: "$at" } } },
        { $match: { amount: { $gt: 0 } } },
      ],
      { hint: "pending_by_source" },
    )
    .toArray();
  return rows.flatMap((row) => (moduleOfHold(row._id.type) ? [{ type: row._id.type, id: row._id.id, amount: row.amount, at: row.at }] : []));
}
