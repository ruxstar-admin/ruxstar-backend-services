import { MongoServerError, type ClientSession, type ObjectId, type WithId } from "mongodb";
import type { BusinessDoc, Database, GroceryOrderSlot, GrocerySetup, GrocerySlot, ShopOrderDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { addDays, atTime, dayOf, weekdayOf } from "../coaching/rules.js";
import { emptyGrocery } from "../shop/rules.js";
import { minutesOf } from "../turf/slots.js";

const IST_MS = 5.5 * 60 * 60_000;
const DAY_MINUTES = 24 * 60;

export const slotKey = (businessId: ObjectId, slotId: string, date: string) => `${businessId.toHexString()}:${slotId}:${date}`;

/** Minutes since midnight in India. */
const minuteNow = (now: Date) => Math.floor(((now.getTime() + IST_MS) % (DAY_MINUTES * 60_000)) / 60_000);

/** Whether `now` is within the store's ASAP hours; `to` before `from` runs past midnight. */
export function withinHours(hours: GrocerySetup["hours"], now: Date): boolean {
  const m = minuteNow(now);
  const from = minutesOf(hours.from);
  const to = minutesOf(hours.to);
  return from <= to ? m >= from && m < to : m >= from || m < to;
}

/** Why the store can't take an ASAP order now, or null when it can. */
export function asapProblem(store: Pick<BusinessDoc, "name" | "open" | "grocery">, now: Date): string | null {
  const setup = store.grocery;
  if (!setup?.asap) return `${store.name} doesn't deliver ASAP. Pick a delivery slot.`;
  if (!store.open || !withinHours(setup.hours, now)) return `${store.name} delivers ASAP between ${setup.hours.from} and ${setup.hours.to} while it's open. Pick a delivery slot.`;
  return null;
}

/** A grocery store's delivery as customers see it on its page. */
export function groceryInfo(store: Pick<BusinessDoc, "name" | "open" | "grocery">, now = new Date()) {
  const setup = store.grocery ?? emptyGrocery();
  return { asap: setup.asap, asapNow: asapProblem(store, now) === null, hours: setup.hours, cutoffMinutes: setup.cutoffMinutes, slots: setup.slots.length };
}

export interface SlotOption {
  slot: GrocerySlot;
  date: string;
  startAt: Date;
  endAt: Date;
  /** When it stops taking orders. */
  closesAt: Date;
  left: number;
}

/** Every slot on today and the next days, `days` in all, that hasn't closed, with its places left. */
export async function slotOptions(db: Database, store: WithId<BusinessDoc>, days: number, now = new Date()): Promise<SlotOption[]> {
  const setup = store.grocery;
  if (!setup?.slots.length) return [];
  const today = dayOf(now);
  const dates = Array.from({ length: days }, (_, i) => addDays(today, i));
  const candidates = dates.flatMap((date) =>
    setup.slots
      .filter((s) => s.day === weekdayOf(date))
      .map((slot) => {
        const startAt = atTime(date, slot.start);
        const endAt = new Date(startAt.getTime() + (((minutesOf(slot.end) - minutesOf(slot.start) + DAY_MINUTES) % DAY_MINUTES) || DAY_MINUTES) * 60_000);
        return { slot, date, startAt, endAt, closesAt: new Date(startAt.getTime() - setup.cutoffMinutes * 60_000) };
      }),
  );
  const open = candidates.filter((c) => c.closesAt > now);
  const counters = open.length
    ? await db.grocerySlots.find({ _id: { $in: open.map((c) => slotKey(store._id, c.slot.id, c.date)) } }).toArray()
    : [];
  return open
    .map((c) => ({ ...c, left: Math.max(0, c.slot.capacity - (counters.find((k) => k._id === slotKey(store._id, c.slot.id, c.date))?.count ?? 0)) }))
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

export type SlotPick = { kind: "slot"; slotId: string; date: string } | { kind: "asap" };

/**
 * Checks the customer's pick and, for a slot, takes one of its places for the order, in the order's transaction. The counter
 * only goes up while below capacity; at capacity the upsert finds no match and its insert hits the same `_id`, so the slot is
 * full. Two orders for the last place write the same document, so one waits for the other and then finds it full.
 */
export async function holdSlot(
  db: Database,
  store: WithId<BusinessDoc>,
  pick: SlotPick,
  days: number,
  session: ClientSession,
  now = new Date(),
): Promise<GroceryOrderSlot> {
  const refuse = (message: string) => new AppError("ORDER_INVALID", message, [{ path: "body/slot", message }]);
  if (pick.kind === "asap") {
    const problem = asapProblem(store, now);
    if (problem) throw refuse(problem);
    return { kind: "asap" };
  }
  const setup = store.grocery;
  const slot = setup?.slots.find((s) => s.id === pick.slotId);
  if (!setup || !slot) throw refuse("This delivery slot isn't offered any more. Pick another.");
  const today = dayOf(now);
  if (pick.date < today || pick.date > addDays(today, days - 1)) throw refuse(`Pick a slot in the next ${days} day${days === 1 ? "" : "s"}.`);
  if (weekdayOf(pick.date) !== slot.day) throw refuse("This slot isn't on that day.");
  const startAt = atTime(pick.date, slot.start);
  if (startAt.getTime() - setup.cutoffMinutes * 60_000 <= now.getTime()) {
    throw refuse(`This slot closed ${setup.cutoffMinutes} minutes before it starts. Pick a later one.`);
  }
  const key = slotKey(store._id, slot.id, pick.date);
  try {
    await db.grocerySlots.updateOne(
      { _id: key, count: { $lt: slot.capacity } },
      { $inc: { count: 1 }, $set: { updatedAt: now }, $setOnInsert: { businessId: store._id } },
      { upsert: true, session },
    );
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) throw new AppError("CONFLICT", "This slot is full. Pick another.", [{ path: "body/slot", message: "Full" }]);
    throw err;
  }
  const minutes = ((minutesOf(slot.end) - minutesOf(slot.start) + DAY_MINUTES) % DAY_MINUTES) || DAY_MINUTES;
  return { kind: "slot", slotId: slot.id, date: pick.date, start: slot.start, end: slot.end, startAt, endAt: new Date(startAt.getTime() + minutes * 60_000), held: true };
}

/** Gives an order's place in its slot back, once: the order is marked in the same transaction. */
export async function releaseSlot(db: Database, o: Pick<ShopOrderDoc, "_id" | "businessId" | "slot">, session: ClientSession): Promise<void> {
  const slot = o.slot;
  if (slot?.kind !== "slot" || !slot.held) return;
  const res = await db.shopOrders.updateOne({ _id: o._id, "slot.held": true }, { $set: { "slot.held": false } }, { session });
  if (res.modifiedCount === 0) return;
  await db.grocerySlots.updateOne({ _id: slotKey(o.businessId, slot.slotId, slot.date), count: { $gt: 0 } }, { $inc: { count: -1 } }, { session });
}
