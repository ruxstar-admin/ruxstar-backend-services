import { CourierError, type CourierDesk } from "../../adapters/couriers.js";
import type { BusinessDoc, Database, PodOrderDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { rankCouriers, topCouriers, type RankedCourier } from "../delivery/rank.js";
import { deliveryRules, inAreas, isPaused, quotesSoon, USUAL_PARCEL } from "../delivery/rates.js";

/**
 * At a shop on Automatic, a customer outside the Ruxstar area picks the courier company and pays its price as the delivery fee.
 * Needs the product's packed weight; without it checkout works with the shop's own fee, as before.
 */
export type CourierPick = NonNullable<PodOrderDoc["pickedCourier"]>;
type To = { city?: string | undefined; pincode?: string | undefined };

/** The parcel form's limits. */
const MIN_GRAMS = 50;
const MAX_GRAMS = 30_000;
const DAY_MS = 24 * 60 * 60_000;
/** How long a price shown at checkout is kept. Paying always asks again. */
const PRICE_MS = 10 * 60_000;
const KEPT_MAX = 5000;
const kept = new WeakMap<CourierDesk, Map<string, { ranked: RankedCourier[]; until: number }>>();

const LABELS = { best: "Recommended", cheapest: "Cheapest", fastest: "Fastest" } as const;
const WHY = { best: "The best mix of price, speed and delivery record", cheapest: "The lowest price", fastest: "The earliest arrival" } as const;

const day = (at: Date) => at.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** Printing days, then the courier's own days. Null when the courier gives no time. */
export const arrivesOn = (hours: number | null, readyDays: number, now = new Date()) =>
  hours === null ? null : day(new Date(now.getTime() + (readyDays + Math.ceil(hours / 24)) * DAY_MS));

/** The couriers for this order, best first; null when the customer doesn't choose one here. */
export async function couriersFor(
  db: Database,
  desk: CourierDesk | null,
  shop: BusinessDoc,
  order: { product: string; units: number; pickup: boolean },
  to: To | undefined,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<RankedCourier[] | null> {
  const pod = shop.pod!;
  const each = pod.prices.find((p) => p.product === order.product)?.unitGrams;
  const from = shop.location?.pincode;
  if (!desk || order.pickup || !each || !from || !to?.pincode || pod.ownDelivery !== false) return null;
  const grams = Math.max(MIN_GRAMS, each * order.units);
  if (grams > MAX_GRAMS) return null;
  const rules = await deliveryRules(db);
  if (!rules.couriers || (rules.partners && inAreas(rules, to))) return null;

  const known = kept.get(desk) ?? new Map<string, { ranked: RankedCourier[]; until: number }>();
  kept.set(desk, known);
  const key = `${from}:${to.pincode}:${grams}`;
  const seen = known.get(key);
  let ranked = !fresh && seen && seen.until > Date.now() ? seen.ranked : null;
  if (!ranked) {
    try {
      ranked = rankCouriers(await quotesSoon(desk, from, to.pincode, { ...USUAL_PARCEL, grams }));
    } catch (err) {
      if (!(err instanceof CourierError)) throw err;
      if (!err.sure) throw refused(`We couldn't check delivery to this address. Try again in a minute${pod.pickup ? ", or choose pickup" : ""}.`);
      ranked = [];
    }
    if (known.size >= KEPT_MAX) known.clear();
    known.set(key, { ranked, until: Date.now() + PRICE_MS });
  }
  const free = ranked.filter((q) => !isPaused(rules, q.name, to));
  if (!free.length) throw refused(`${shop.name} can't deliver this order to this address. ${pod.pickup ? "Choose pickup instead." : "Try a smaller order or another address."}`);
  return free;
}
const refused = (message: string) => new AppError("VALIDATION_FAILED", message, [{ path: "body/address", message }]);

/** Up to three to choose from. One that is best in two ways is shown once, with both labels. */
export function courierChoices(ranked: RankedCourier[], readyDays: number) {
  const top = topCouriers(ranked);
  const keys = (["best", "cheapest", "fastest"] as const).filter((k) => top[k] !== null);
  return [...new Set(keys.map((k) => top[k]!))].map((id) => {
    const q = ranked.find((r) => r.id === id)!;
    const won = keys.filter((k) => top[k] === id);
    return { id, name: q.name, charge: q.charge, due: arrivesOn(q.hours, readyDays), labels: won.map((k) => LABELS[k]), why: WHY[won[0]!] };
  });
}

/** The courier the customer agreed to, at today's price. Dearer or later than what they saw, they have to agree again. */
export function agreedCourier(ranked: RankedCourier[] | null, agreed: { id: number; charge: number; due: string | null }, readyDays: number): CourierPick {
  const now = ranked?.find((q) => q.id === agreed.id);
  if (!now) throw new AppError("CONFLICT", "That delivery option isn't available any more. Choose another one and pay again.");
  const due = arrivesOn(now.hours, readyDays);
  if (now.charge > agreed.charge) throw new AppError("CONFLICT", "The delivery price just went up. Check the new total and pay again.");
  // The request reader turns a null date into "".
  if (agreed.due && (due === null || due > agreed.due)) throw new AppError("CONFLICT", "The arrival date just changed. Check it and pay again.");
  return { id: now.id, name: now.name, charge: now.charge, due };
}
