import type { CourierQuote } from "../../adapters/couriers.js";

/** Out of 100: what each part counts for. Missing history counts as middling, so a new courier is neither favoured nor shut out. */
export const COURIER_WEIGHTS = { charge: 30, time: 25, pickup: 15, onTime: 15, returns: 10, rating: 5 } as const;
const NEUTRAL = 0.5;

/** 1 for the lowest of the list, 0 for the highest. */
const low = (value: number | null, all: (number | null)[]) => {
  if (value === null) return NEUTRAL;
  const known = all.filter((v): v is number => v !== null);
  const [min, max] = [Math.min(...known), Math.max(...known)];
  return max === min ? 1 : (max - value) / (max - min);
};
const five = (value: number | null) => (value === null ? NEUTRAL : value / 5);

/** Couriers best first. Equal scores go to the cheaper, then the quicker, then the lower id, so the same offers always rank the same. */
export function rankCouriers(quotes: CourierQuote[]): (CourierQuote & { score: number })[] {
  const charges = quotes.map((q) => q.charge);
  const hours = quotes.map((q) => q.hours);
  return quotes
    .map((q) => ({
      ...q,
      score: Math.round(
        COURIER_WEIGHTS.charge * low(q.charge, charges) +
          COURIER_WEIGHTS.time * low(q.hours, hours) +
          COURIER_WEIGHTS.pickup * five(q.pickup) +
          COURIER_WEIGHTS.onTime * five(q.onTime) +
          COURIER_WEIGHTS.returns * five(q.returns) +
          COURIER_WEIGHTS.rating * five(q.rating),
      ),
    }))
    .sort((a, b) => b.score - a.score || a.charge - b.charge || (a.hours ?? Infinity) - (b.hours ?? Infinity) || a.id - b.id);
}
