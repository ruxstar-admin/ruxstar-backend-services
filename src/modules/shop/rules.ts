import type { ClientSession, ObjectId } from "mongodb";
import type {
  BusinessDoc,
  Database,
  GroceryPack,
  GroceryRules,
  GrocerySetup,
  LedgerEntryDoc,
  NotificationDoc,
  ShopModule,
  ShopOrderDoc,
  ShopRefundDoc,
  ShopRules,
  ShopSetup,
  TeamPermission,
} from "../../platform/db.js";
import { commissionOf, withCommission } from "../../platform/ledger.js";
import { FREE_DELIVERY } from "../delivery/rates.js";

export const DEFAULT_SHOP_RULES: ShopRules = {
  returnDays: 2,
  maxOptions: 2,
  releaseHours: 48,
  holdMinutes: 15,
  acceptHours: 6,
  maxProducts: 500,
  maxVariants: 50,
  maxValues: 10,
  maxLines: 20,
  maxQuantity: 20,
};

export const DEFAULT_GROCERY_RULES: GroceryRules = {
  returnDays: 2,
  releaseHours: 48,
  holdMinutes: 15,
  acceptHours: 2,
  maxProducts: 2000,
  maxPacks: 6,
  maxLines: 50,
  maxQuantity: 20,
  slotDays: 3,
  maxSlots: 42,
};

/** A grocery store's aisles. Keys never change; they also key the grocery GST defaults. */
export const GROCERY_CATEGORIES: readonly { key: string; label: string }[] = [
  { key: "fruits_vegetables", label: "Fruits & vegetables" },
  { key: "dairy_eggs", label: "Dairy & eggs" },
  { key: "bakery", label: "Bakery" },
  { key: "staples", label: "Staples" },
  { key: "snacks", label: "Snacks" },
  { key: "beverages", label: "Beverages" },
  { key: "household", label: "Household" },
  { key: "personal_care", label: "Personal care" },
  { key: "other", label: "Other" },
];

/** "500 g", "1 kg", "1 L", "250 ml", "Pack of 6" or "1 piece". */
export function packLabel(pack: GroceryPack): string {
  const n = Number.isInteger(pack.quantity) ? String(pack.quantity) : String(Number(pack.quantity.toFixed(3)));
  if (pack.unit === "pc") return pack.quantity === 1 ? "1 piece" : `Pack of ${n}`;
  return `${n} ${pack.unit === "l" ? "L" : pack.unit}`;
}

// The modules on this engine.

export const SHOP_MODULES: readonly ShopModule[] = ["shop", "grocery"];
/** Shop products and orders from before grocery have no `module`. */
export const moduleOfDoc = (doc: { module?: ShopModule | undefined }): ShopModule => doc.module ?? "shop";
/** Filters products or orders to one module's. */
export const ofModule = (module: ShopModule) => (module === "grocery" ? { module: "grocery" as const } : { module: { $ne: "grocery" as const } });
/** The ledger's and invoices' name for one module's orders. */
export const sourceTypeOf = (module: ShopModule) => (module === "grocery" ? ("grocery_order" as const) : ("shop_order" as const));
/** Its team permissions: `store.orders` at a shop, `grocery.orders` at a grocery store. */
export const permissionOf = (module: ShopModule, what: "orders" | "move" | "cancel" | "returns" | "stock" | "products"): TeamPermission =>
  `${module === "grocery" ? "grocery" : "store"}.${what}`;
/** Its notification types. */
export const eventOf = (module: ShopModule, what: "ordered" | "updated") => `${module}.${what}` as "shop.ordered" | "shop.updated" | "grocery.ordered" | "grocery.updated";
type Screen = NotificationDoc["link"]["screen"];
/** The screens its notifications open: the store, a product, a customer's order and the order at the desk. */
export const SCREENS: Record<ShopModule, { store: Screen; product: Screen; order: Screen; desk: Screen }> = {
  shop: { store: "store", product: "store_product", order: "store_order", desk: "vendor_store_order" },
  grocery: { store: "grocery", product: "grocery_product", order: "grocery_order", desk: "vendor_grocery_order" },
};
/** What customers call the business. */
export const STORE_WORD: Record<ShopModule, string> = { shop: "shop", grocery: "store" };
/** A shop route's words as the grocery module says them: stores, not shops, and its own permission names. */
export const say = (module: ShopModule, text: string) =>
  module === "shop"
    ? text
    : text
        .replace(/\blocal shop(s?)\b/g, "grocery store$1")
        .replace(/\bLocal shop(s?)\b/g, "Grocery store$1")
        .replace(/\bshop(s?)\b/g, "store$1")
        .replace(/\bShop(s?)\b/g, "Store$1")
        .replace(/\bstore\.(orders|move|cancel|returns|stock|products)\b/g, "grocery.$1");

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
/** ₹1,00,000 for one variant. */
export const MAX_PRICE = 1_00_000_00;
export const MAX_STOCK = 100_000;
/** A shop delivers up to this far, in road km. */
export const MAX_RADIUS_KM = 50;
/** Local shop orders are numbered from here, and grocery orders from the next, apart from the other modules' orders. */
const FIRST_ORDER_NO: Record<ShopModule, number> = { shop: 90_000_000, grocery: 100_000_000 };

export const nextShopOrderNo = async (db: Database, session?: ClientSession, module: ShopModule = "shop") =>
  FIRST_ORDER_NO[module] + (await db.nextNumber(`${module}-order`, session));

export type ShopSettings = ShopRules & {
  module: ShopModule;
  commissionBps: number;
  platformFee: number;
  live: boolean;
  deliveryEnabled: boolean;
  /** Grocery only; the defaults elsewhere. */
  slotDays: number;
  maxSlots: number;
};

/** A grocery store's rules as the engine reads them: one option, "Pack", with a value for each pack size. */
export const groceryAsShop = (rules: GroceryRules): ShopRules & Pick<ShopSettings, "slotDays" | "maxSlots"> => ({
  returnDays: rules.returnDays,
  maxOptions: 1,
  releaseHours: rules.releaseHours,
  holdMinutes: rules.holdMinutes,
  acceptHours: rules.acceptHours,
  maxProducts: rules.maxProducts,
  maxVariants: rules.maxPacks,
  maxValues: rules.maxPacks,
  maxLines: rules.maxLines,
  maxQuantity: rules.maxQuantity,
  slotDays: rules.slotDays,
  maxSlots: rules.maxSlots,
});

export async function shopSettings(db: Database, module: ShopModule = "shop"): Promise<ShopSettings> {
  const doc = await db.moduleSettings.findOne(
    { module },
    { projection: { shopRules: 1, groceryRules: 1, commissionBps: 1, platformFee: 1, live: 1, deliveryEnabled: 1 } },
  );
  const grocery = groceryAsShop({ ...DEFAULT_GROCERY_RULES, ...doc?.groceryRules });
  const rules =
    module === "grocery" ? grocery : { ...DEFAULT_SHOP_RULES, ...doc?.shopRules, slotDays: DEFAULT_GROCERY_RULES.slotDays, maxSlots: DEFAULT_GROCERY_RULES.maxSlots };
  return {
    ...rules,
    module,
    commissionBps: doc?.commissionBps ?? 0,
    platformFee: doc?.platformFee ?? 0,
    live: Boolean(doc?.live),
    deliveryEnabled: Boolean(doc?.deliveryEnabled),
  };
}

/** What a shop has before its owner sets delivery and returns: pickup only, no returns. */
/** The number at which an owner is warned, until they set their own. */
const LOW_STOCK_AT = 5;
export const lowStockOf = (doc: BusinessDoc) => doc.shop?.lowStockAt ?? LOW_STOCK_AT;

/** What a shop has before its owner sets delivery and returns: pickup only, no returns. */
export const emptyShop = (): ShopSetup => ({ delivery: false, pickup: true, radiusKm: null, deliveryFee: FREE_DELIVERY, minOrder: 0, returns: false, notes: null });
/** A grocery store before its owner sets slots: no slots, no ASAP. */
export const emptyGrocery = (): GrocerySetup => ({ slots: [], cutoffMinutes: 60, asap: false, hours: { from: "08:00", to: "21:00" } });

/** When the shop's money is released: the return window's end, or `releaseHours` after delivery if that is later. */
export function releaseAtOf(order: Pick<ShopOrderDoc, "returnRule">, deliveredAt: Date, rules: Pick<ShopRules, "releaseHours">): Date {
  const window = order.returnRule ? order.returnRule.days * DAY_MS : 0;
  return new Date(deliveredAt.getTime() + Math.max(window, rules.releaseHours * HOUR_MS));
}

/** "Return within 2 days of delivery" or "No returns". */
export const returnText = (rule: ShopOrderDoc["returnRule"], module: ShopModule = "shop") => {
  if (!rule) return "No returns.";
  const days = `${rule.days} day${rule.days === 1 ? "" : "s"}`;
  return module === "grocery"
    ? `Return non-perishable items within ${days} of delivery; fresh and perishable items can't be returned. The store pays the trip back if it sent the wrong or a damaged item.`
    : `Return within ${days} of delivery. The shop pays the trip back if it sent the wrong or a damaged item.`;
};

// Money.

const discountFrom = (o: Pick<ShopOrderDoc, "price">, fundedBy: "ruxstar" | "vendor") => (o.price.coupon?.fundedBy === fundedBy ? o.price.discount : 0);
/** The shop's share: items and delivery, less its own coupon and Ruxstar's commission. */
export const vendorShareOf = (o: Pick<ShopOrderDoc, "price">) => o.price.items + o.price.delivery - discountFrom(o, "vendor") - o.price.commission;
/** Ruxstar's commission and platform fee, less a Ruxstar coupon it pays for. */
export const ruxstarShareOf = (o: Pick<ShopOrderDoc, "price">) => o.price.commission + o.price.platformFee - discountFrom(o, "ruxstar");
/** A Ruxstar partner's pay, once it moved to them at delivery. */
export const riderPaidOf = (o: Pick<ShopOrderDoc, "delivery">) => (o.delivery?.paidAt ? o.delivery.pay : 0);
/** A Ruxstar partner's pay on a trip still under way. */
export const riderHeldOf = (o: Pick<ShopOrderDoc, "delivery">) =>
  o.delivery && !o.delivery.paidAt && o.delivery.status !== "cancelled" && o.delivery.status !== "delivered" ? o.delivery.pay : 0;
/** Returns and lines refunded one by one. */
const returned = (o: Pick<ShopOrderDoc, "refunds">, side: "vendor" | "ruxstar") => o.refunds.filter((r) => r.kind !== "full").reduce((s, r) => s + r[side], 0);
/** What the shop is still owed: its share less a partner's pay, a courier's charge and returns. */
export const vendorLeftOf = (o: Pick<ShopOrderDoc, "price" | "delivery" | "refunds" | "courierCost">) => vendorShareOf(o) - riderPaidOf(o) - (o.courierCost ?? 0) - returned(o, "vendor");
export const ruxstarLeftOf = (o: Pick<ShopOrderDoc, "price" | "refunds">) => ruxstarShareOf(o) - returned(o, "ruxstar");
export const refundedOf = (o: Pick<ShopOrderDoc, "refunds">) => o.refunds.reduce((s, r) => s + r.amount, 0);

/**
 * What a return gives back and who it comes out of. The items' value less their part of the discount; when the customer
 * pays the trip back, one delivery fee less too, which stays with the shop for carrying it. The shop gives up the items less
 * their commission; Ruxstar the commission, less its own coupon's part.
 */
export function returnSplit(
  o: Pick<ShopOrderDoc, "price" | "lines" | "method">,
  picked: { lineId: ObjectId; quantity: number }[],
  tripPaidBy: "shop" | "customer",
) {
  const value = picked.reduce((s, p) => s + (o.lines.find((l) => l.id.equals(p.lineId))?.unitPrice ?? 0) * p.quantity, 0);
  const part = (amount: number) => (o.price.items ? Math.round((amount * value) / o.price.items) : 0);
  const discount = part(o.price.discount);
  const commission = part(o.price.commission);
  const tripFee = tripPaidBy === "customer" && o.method === "delivery" ? Math.min(o.price.delivery, value - discount) : 0;
  const amount = value - discount - tripFee;
  const vendorPays = o.price.coupon?.fundedBy === "vendor" ? value - discount - commission - tripFee : value - commission - tripFee;
  return { value, tripFee, amount, vendor: vendorPays, ruxstar: amount - vendorPays };
}

const vendorAccount = (o: Pick<ShopOrderDoc, "vendorId">) => `vendor:${o.vendorId.toHexString()}`;
type Row = [string, LedgerEntryDoc["bucket"], number];
const entries = (txnId: string, kind: LedgerEntryDoc["kind"], o: Pick<ShopOrderDoc, "_id" | "module">, rows: Row[], at: Date): LedgerEntryDoc[] =>
  rows
    .filter(([, , paise]) => paise !== 0)
    .map(([accountId, bucket, signedPaise]) => ({ txnId, kind, accountId, bucket, signedPaise, source: { type: sourceTypeOf(moduleOfDoc(o)), id: o._id }, at }));

/**
 * A paid order: the shop's share and Ruxstar's wait in pending until the return window and the hold are over. A full refund
 * before then takes what's left of both back out (and a partner's pay out of Ruxstar's, as the partner keeps it); a release
 * moves what's left to the available balances.
 */
export function shopLedger(kind: "payment" | "release" | "refund", o: ShopOrderDoc, at: Date): LedgerEntryDoc[] {
  const shop = vendorLeftOf(o);
  const ruxstar = ruxstarLeftOf(o);
  const rider = riderPaidOf(o) + (o.courierCost ?? 0);
  const rows: Row[] =
    kind === "payment"
      ? [
          [vendorAccount(o), "pending", vendorShareOf(o)],
          ["ruxstar", "pending", ruxstarShareOf(o)],
          ["gateway", "withdrawable", -o.price.total],
        ]
      : kind === "release"
        ? [
            [vendorAccount(o), "pending", -shop],
            [vendorAccount(o), "withdrawable", shop],
            ["ruxstar", "pending", -ruxstar],
            ["ruxstar", "withdrawable", ruxstar],
          ]
        : [
            [vendorAccount(o), "pending", -shop],
            ["ruxstar", "pending", -ruxstar - rider],
            ["gateway", "withdrawable", shop + ruxstar + rider],
          ];
  const lines = entries(`${kind}:${o._id.toHexString()}`, kind, o, rows, at);
  return kind === "release" ? withCommission(lines, commissionOf(ruxstar, o.price.platformFee)) : lines;
}

/**
 * A return's refund, or a line's the store couldn't pack, comes out of the shop's pending share and Ruxstar's. A return's
 * transaction is `refund:<order>:<refundId>`; a line refund's `refund:<order>:<n>`, the nth on the order.
 */
export const returnLedger = (o: ShopOrderDoc, refund: ShopRefundDoc, key: string = refund.refundId): LedgerEntryDoc[] =>
  entries(
    `refund:${o._id.toHexString()}:${key}`,
    "refund",
    o,
    [
      [vendorAccount(o), "pending", -refund.vendor],
      ["ruxstar", "pending", -refund.ruxstar],
      ["gateway", "withdrawable", refund.amount],
    ],
    refund.at,
  );

/** The refund a ledger transaction is for: `refund:<order>` the full one, `refund:<order>:<refundId>` or `refund:<order>:<n>` a part. */
export function refundOfTxn(o: Pick<ShopOrderDoc, "_id" | "refunds">, txnId: string): ShopRefundDoc | null {
  const key = txnId.split(":")[2];
  if (!key) return o.refunds.find((r) => r.kind === "full") ?? null;
  return o.refunds.find((r) => r.refundId === key || r.refundId === lineRefundId(o, Number(key))) ?? null;
}
export const lineRefundId = (o: Pick<ShopOrderDoc, "_id">, n: number) => `rfs_${o._id.toHexString()}_${n}`;

/** At delivery, a Ruxstar partner's pay moves out of the shop's pending share to theirs, on hold for 48 hours. */
export const shopRiderPayLedger = (o: Pick<ShopOrderDoc, "_id" | "vendorId" | "module">, riderId: ObjectId, pay: number, at: Date): LedgerEntryDoc[] =>
  entries(
    `rider_pay:${o._id.toHexString()}`,
    "rider_pay",
    o,
    [
      [vendorAccount(o), "pending", -pay],
      [`rider:${riderId.toHexString()}`, "pending", pay],
    ],
    at,
  );

export const shopRiderReleaseLedger = (o: Pick<ShopOrderDoc, "_id" | "module">, riderId: ObjectId, pay: number, at: Date): LedgerEntryDoc[] =>
  entries(
    `rider_release:${o._id.toHexString()}`,
    "rider_release",
    o,
    [
      [`rider:${riderId.toHexString()}`, "pending", -pay],
      [`rider:${riderId.toHexString()}`, "withdrawable", pay],
    ],
    at,
  );
