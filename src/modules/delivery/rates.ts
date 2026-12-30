import { CourierError, type CourierDesk, type Parcel } from "../../adapters/couriers.js";
import type { BusinessDoc, Database, DeliveryFee, ModuleSettingsDoc } from "../../platform/db.js";

/** Defaults until a Ruxstar admin changes them on the delivery module (decision 57). Paise. */
export const DEFAULT_RIDER_RATE: DeliveryFee = { base: 3000, includedKm: 3, perKm: 800 };
export const DEFAULT_SHOP_FEE_MAX = { base: 20_000, perKm: 5000 };
export const DEFAULT_OFFER_MINUTES = 15;
/** Where Ruxstar partners deliver until an admin changes it: lower-case cities, or pincodes. */
export const DEFAULT_AREAS = ["hyderabad"];
export const FREE_DELIVERY: DeliveryFee = { base: 0, includedKm: 0, perKm: 0 };

/** Roads are longer than a straight line; this stands in until a routing service does it properly. */
const ROAD_FACTOR = 1.3;

export const BUSINESS_MODULES: ModuleSettingsDoc["module"][] = ["pod", "events", "coaching", "stays", "turf", "shop", "grocery", "gigs", "salon", "clinic", "halls", "gym"];

export interface DeliveryRules {
  riderRate: DeliveryFee;
  shopFeeMax: { base: number; perKm: number };
  offerMinutes: number;
  /** Lower-case cities and pincodes Ruxstar delivers in. */
  areas: string[];
  /** Print and local shop orders may go by courier company. */
  couriers: boolean;
  /** Couriers that get no new parcels. */
  paused: { courier: string; area: string | null }[];
  /** Ruxstar partners can be picked: the delivery module is live and print orders have delivery switched on. */
  partners: boolean;
  /** The same for local shops' orders: the delivery module is live and the shop module has delivery switched on. */
  shopPartners: boolean;
  /** The same for grocery orders: the grocery module has delivery switched on. */
  groceryPartners: boolean;
}

export const rulesOf = (
  delivery: ModuleSettingsDoc | null,
  pod: ModuleSettingsDoc | null,
  shop: ModuleSettingsDoc | null = null,
  grocery: ModuleSettingsDoc | null = null,
): DeliveryRules => ({
  riderRate: delivery?.riderRate ?? DEFAULT_RIDER_RATE,
  shopFeeMax: delivery?.shopFeeMax ?? DEFAULT_SHOP_FEE_MAX,
  offerMinutes: delivery?.offerMinutes ?? DEFAULT_OFFER_MINUTES,
  areas: delivery?.areas ?? DEFAULT_AREAS,
  couriers: Boolean(delivery?.live && delivery.couriers),
  paused: delivery?.pausedCouriers ?? [],
  partners: Boolean(delivery?.live && pod?.deliveryEnabled),
  shopPartners: Boolean(delivery?.live && shop?.deliveryEnabled),
  groceryPartners: Boolean(delivery?.live && grocery?.deliveryEnabled),
});

export async function deliveryRules(db: Database): Promise<DeliveryRules> {
  const docs = await db.moduleSettings.find({ module: { $in: ["delivery", "pod", "shop", "grocery"] } }).toArray();
  const of = (module: string) => docs.find((d) => d.module === module) ?? null;
  return rulesOf(of("delivery"), of("pod"), of("shop"), of("grocery"));
}

/** Ruxstar delivers to this address: its city or its pincode is one of the areas. */
export const inAreas = (rules: Pick<DeliveryRules, "areas">, to: { city?: string | undefined; pincode?: string | undefined } | null | undefined) =>
  rules.areas.some((area) => area === to?.pincode || area === to?.city?.trim().toLowerCase());

/** The Ruxstar team stopped sending this courier new parcels to this address. */
export const isPaused = (rules: Pick<DeliveryRules, "paused">, courier: string, to: { city?: string | undefined; pincode?: string | undefined } | null | undefined) =>
  rules.paused.some((p) => courier.toLowerCase().includes(p.courier.toLowerCase()) && (p.area === null || p.area === to?.pincode || p.area === to?.city?.trim().toLowerCase()));

export const AREA_REASON = "Ruxstar delivery partners don't cover this address yet.";

/** The parcel's real size is only known once it is packed, so an address is checked with an ordinary small one. */
export const USUAL_PARCEL = { grams: 500, length: 20, breadth: 15, height: 5 };
const SERVED_MS = 10 * 60_000;
const SERVED_MAX = 5000;
/** A customer is waiting at checkout, so a slow answer counts as none. */
const ANSWER_MS = 8000;
const served = new WeakMap<CourierDesk, Map<string, { names: string[]; until: number }>>();

/** Prices for a customer who is waiting. */
export async function quotesSoon(desk: CourierDesk, from: string, to: string, parcel: Parcel) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CourierError("Shiprocket was too slow", false)), ANSWER_MS);
  });
  try {
    return await Promise.race([desk.quotes(from, to, parcel), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The couriers that go from one pincode to the other; null when Shiprocket didn't answer. Remembered for ten minutes. */
async function courierServes(desk: CourierDesk, from: string, to: string): Promise<string[] | null> {
  const known = served.get(desk) ?? new Map<string, { names: string[]; until: number }>();
  served.set(desk, known);
  const key = `${from}:${to}`;
  const seen = known.get(key);
  if (seen && seen.until > Date.now()) return seen.names;
  try {
    const names = (await quotesSoon(desk, from, to, USUAL_PARCEL)).map((q) => q.name);
    if (known.size >= SERVED_MAX) known.clear();
    known.set(key, { names, until: Date.now() + SERVED_MS });
    return names;
  } catch (err) {
    if (!(err instanceof CourierError)) throw err;
    return err.sure ? [] : null;
  }
}

/**
 * Why nobody could bring an order to this address, or null. A shop with its own people delivers wherever it says it does; one that
 * relies on Ruxstar partners needs them switched on and the address in a Ruxstar area, or a courier company that goes there.
 * A half-typed address isn't judged yet.
 */
export async function undeliverable(
  db: Database,
  shop: { name: string; ownDelivery: boolean; pickup: boolean; pincode?: string | null | undefined },
  partners: "partners" | "shopPartners" | "groceryPartners",
  to: { city?: string | undefined; pincode?: string | undefined } | undefined,
  /** Courier companies, when they are set up. They never take groceries. */
  desk: CourierDesk | null = null,
): Promise<string | null> {
  if (shop.ownDelivery) return null;
  const rules = await deliveryRules(db);
  if (rules[partners] && (!to?.city || !to.pincode || inAreas(rules, to))) return null;
  const couriers = desk !== null && rules.couriers && partners !== "groceryPartners";
  if (couriers) {
    if (!to?.pincode) return null;
    const serves = shop.pincode ? await courierServes(desk, shop.pincode, to.pincode) : [];
    if (serves?.some((name) => !isPaused(rules, name, to))) return null;
    if (serves === null) return `We couldn't check delivery to this address. Try again in a minute${shop.pickup ? ", or choose pickup" : ""}.`;
  }
  const here = rules[partners] || couriers;
  return `${shop.name} can't deliver ${here ? "to this address" : "right now"}. ${shop.pickup ? "Choose pickup instead." : here ? "Try another address." : "Try again later."}`;
}

type Point = { lat: number; lng: number };

/** Road km between two points, rounded up to a whole km; null when either is missing. */
export function roadKm(from: Point | null | undefined, to: Point | null | undefined): number | null {
  if (!from || !to) return null;
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(to.lat - from.lat);
  const dLng = rad(to.lng - from.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(from.lat)) * Math.cos(rad(to.lat)) * Math.sin(dLng / 2) ** 2;
  const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * ROAD_FACTOR;
  return Math.max(1, Math.ceil(km));
}

/** `base` for the first `includedKm`, then `perKm` for each km after. Unknown distance: the base only. */
export const rateFor = (rate: DeliveryFee, km: number | null) => rate.base + rate.perKm * Math.max(0, (km ?? 0) - rate.includedKm);

export const shopFeeOf = (shop: BusinessDoc): DeliveryFee => shop.pod?.deliveryFee ?? FREE_DELIVERY;
