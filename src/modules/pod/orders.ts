import { deliveryRatingView } from "../delivery/feedback.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { ObjectId, type ClientSession } from "mongodb";
import { PDFDocument } from "pdf-lib";
import { writeAudit } from "../../platform/audit.js";
import type {
  AuditLogDoc,
  BusinessDoc,
  Database,
  LedgerEntryDoc,
  OrderCourier,
  OrderDelivery,
  PodOrderDoc,
  PodOrderStatus,
  PodRefundDoc,
  PrintFileDoc,
} from "../../platform/db.js";
import type { GatewayPayment } from "../../adapters/payments.js";
import { AppError } from "../../platform/errors.js";
import { commissionOf, withCommission } from "../../platform/ledger.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { appliedView, giveBack, redeem } from "../coupons/coupons.js";
import { rateFor, roadKm, shopFeeOf } from "../delivery/rates.js";
import { creditOrder, invoicePodOrder } from "../invoices/issue.js";
import { invoiceRefs } from "../invoices/views.js";
import { notifyOrder } from "../notifications/notify.js";
import { askRefunds } from "../payments/refunds.js";
import { askPayment, catchLatePayment, LATE_REASON, paymentPending, revive } from "../payments/track.js";
import { reviewUntil } from "../reviews/reviews.js";
import { pickupPlace, unpricedOf } from "../vendor/businesses.js";
import { customSizeProblem, isCustomSize, offeredOf, productOf, type PodProduct, type SizeUnit } from "../vendor/catalog.js";
import type { Order, ShopOrder } from "./contracts.js";
import { visibleShops } from "./shops.js";

/** Cashfree takes up to ₹5,00,000 in one payment. */
const MAX_ORDER_TOTAL = 5_00_000_00;

export const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
export const invalid = (path: string, message: string) => new AppError("ORDER_INVALID", message, [{ path, message }]);

// Files.

const EXTENSION: Record<PrintFileDoc["contentType"], string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

/** The type from the first bytes, whatever the upload claimed. */
export function sniff(data: Buffer): PrintFileDoc["contentType"] | null {
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

export const countPages = async (data: Buffer, type: PrintFileDoc["contentType"]): Promise<number> => (await inspectFile(data, type)).pages;

export async function inspectFile(data: Buffer, type: PrintFileDoc["contentType"]): Promise<{ pages: number; locked: boolean }> {
  if (type !== "application/pdf") return { pages: 1, locked: false };
  try {
    const pdf = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false });
    const pages = pdf.getPageCount();
    if (pages < 1) throw new Error("no pages");
    return { pages, locked: pdf.isEncrypted };
  } catch {
    throw new AppError("FILE_INVALID", "This PDF can't be opened. Save it again and retry.");
  }
}

/** "1-3, 5" as page numbers in order, each once. Throws what to fix as a plain message. */
export function pagesIn(range: string, total: number): number[] {
  const picked = new Set<number>();
  for (const part of range.split(",")) {
    const match = /^\s*(\d{1,5})(?:\s*[-–]\s*(\d{1,5}))?\s*$/.exec(part);
    const from = Number(match?.[1]);
    const to = Number(match?.[2] ?? match?.[1]);
    if (!match || from < 1 || to < from) throw new Error("Type the pages like 1-3, 5.");
    if (to > total) throw new Error(`There is no page ${Math.max(from, total + 1)}. This file has ${total} ${total === 1 ? "page" : "pages"}.`);
    for (let n = from; n <= to; n++) picked.add(n);
  }
  return [...picked].sort((a, b) => a - b);
}

/** [1, 2, 3, 5] → "1-3, 5" */
export function rangeText(pages: number[]): string {
  const runs: [number, number][] = [];
  for (const n of pages) {
    const last = runs.at(-1);
    if (last && last[1] === n - 1) last[1] = n;
    else runs.push([n, n]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

/** The files with only their chosen pages counted. A choice of every page is the same as none. */
export function withRanges(product: PodProduct, files: PrintFileDoc[], ranges: { fileId: string; pages: string }[] = []): (PrintFileDoc & { pageRange?: string })[] {
  if (ranges.length && productOf(product).pricing !== "per_page") throw invalid("body/pageRanges", "Pages can only be chosen for documents.");
  const chosen = new Map(ranges.map((r, i) => [r.fileId, { pages: r.pages, i }]));
  if (chosen.size !== ranges.length || ranges.some((r) => !files.some((f) => f._id.toHexString() === r.fileId))) {
    throw invalid("body/pageRanges", "Choose pages once for each file in this order.");
  }
  return files.map((file) => {
    const range = chosen.get(file._id.toHexString());
    if (file.design && productOf(product).pricing === "per_page") {
      if (file.design.book || range) throw invalid("body/fileIds", `The design of ${file.name} changed. Open it and confirm it again.`);
      // The file opens with only the chosen pages, so the colour pages are counted among those.
      const kept = file.design.pageRange ? pagesIn(file.design.pageRange, file.pages) : null;
      const inColour = file.design.colourPages ? pagesIn(file.design.colourPages, file.pages) : [];
      const colourPages = rangeText(kept ? inColour.map((n) => kept.indexOf(n) + 1) : inColour);
      return { ...file, colourPages, ...(kept && { pages: kept.length, pageRange: file.design.pageRange! }) };
    }
    if (!range) return file;
    const path = `body/pageRanges/${range.i}/pages`;
    if (file.locked) throw invalid(path, `${file.name} is locked with a password, so pages can't be chosen. Upload an unlocked copy, or print every page.`);
    let pages: number[];
    try {
      pages = pagesIn(range.pages, file.pages);
    } catch (err) {
      throw invalid(path, `${file.name}: ${(err as Error).message}`);
    }
    return pages.length === file.pages ? file : { ...file, pages: pages.length, pageRange: rangeText(pages) };
  });
}

/** What the files add up to: pages in each colour, and covers. A page with no choice of its own prints in the order's colour. */
export interface PrintCounts {
  pages: number;
  colour: number;
  covers: ("bw" | "color")[];
}
export function countsOf(files: (Pick<PrintFileDoc, "pages" | "colourPages" | "cover"> & { pageRange?: string })[], colour: "bw" | "color" | undefined): PrintCounts {
  const counts: PrintCounts = { pages: 0, colour: 0, covers: [] };
  for (const f of files) {
    if (f.cover) {
      counts.covers.push(f.cover.colour);
      continue;
    }
    counts.pages += f.pages;
    counts.colour += f.colourPages === undefined ? (colour === "color" ? f.pages : 0) : f.colourPages ? pagesIn(f.colourPages, 100_000).length : 0;
  }
  return counts;
}

/** A book's cover only fits the binding and sides it was designed for. */
export function checkCovers(files: Pick<PrintFileDoc, "cover" | "madeFrom">[], options: Record<string, string>) {
  for (const f of files) {
    const set = f.madeFrom ? files.filter((o) => o.madeFrom?.equals(f.madeFrom!)) : [];
    if (f.madeFrom && (set.length !== 2 || set.filter((o) => o.cover).length !== 1)) throw invalid("body/fileIds", "Order a book's cover and inside pages together. Open the design and confirm it again.");
  }
  for (const { cover } of files) {
    if (cover && (cover.binding !== (options.binding ?? "None") || cover.doubleSided !== !!options.doubleSided)) {
      throw invalid("body/options/binding", "The binding or sides changed after you designed the book. Open the design and confirm it again.");
    }
  }
}

/** A copy of the PDF with only these pages, in order. */
export async function onlyPages(data: Buffer, range: string): Promise<Buffer> {
  const source = await PDFDocument.load(data, { updateMetadata: false });
  const copy = await PDFDocument.create();
  const pages = await copy.copyPages(
    source,
    pagesIn(range, source.getPageCount()).map((n) => n - 1),
  );
  for (const p of pages) copy.addPage(p);
  return Buffer.from(await copy.save());
}

export const fileKey = (userId: ObjectId, fileId: ObjectId, type: PrintFileDoc["contentType"]) =>
  `print/${userId.toHexString()}/${fileId.toHexString()}.${EXTENSION[type]}`;

/** Names are kept for the shop, without paths or control characters. */
export function cleanName(header: unknown, type: PrintFileDoc["contentType"]): string {
  let name = typeof header === "string" ? header : "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep it as sent.
  }
  name = name
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 120);
  return name || `file.${EXTENSION[type]}`;
}

/** The customer's own files, not yet in another order. */
export async function filesFor(db: Database, userId: ObjectId, ids: string[]): Promise<PrintFileDoc[]> {
  if (!ids.length) return [];
  const objectIds = ids.map((id) => new ObjectId(id));
  const docs = await db.printFiles.find({ _id: { $in: objectIds }, userId, orderId: null }).toArray();
  const byId = new Map(docs.map((d) => [d._id.toHexString(), d]));
  return ids.map((id, i) => {
    const doc = byId.get(id);
    if (!doc) throw invalid(`body/fileIds/${i}`, "This file is gone. Upload it again.");
    return doc;
  });
}

// Shops and prices.

export async function orderableShop(db: Database, shopId: string, customerId: ObjectId | null): Promise<BusinessDoc> {
  const shop = await db.businesses.findOne({ ...visibleShops, _id: new ObjectId(shopId) });
  if (!shop?.pod || !(await isModuleLive(db, "pod"))) throw new AppError("NOT_FOUND", "This shop is not on Ruxstar right now.");
  if (customerId && shop.ownerId.equals(customerId)) throw invalid("body/shopId", "You can't order from your own shop.");
  return shop;
}

export function deliversTo(shop: BusinessDoc, city: string): boolean {
  const name = city.trim().toLowerCase();
  return !!shop.pod && (shop.pod.serveAll || shop.pod.cities.includes(name) || shop.location?.city.toLowerCase() === name);
}

/** Where a pickup order is collected. */
export function collectAt(shop: BusinessDoc) {
  const place = shop.pod?.pickup ? pickupPlace(shop) : null;
  if (!place) throw invalid("body/method", `${shop.name} doesn't do pickup. Choose delivery.`);
  return place;
}

/** Shown when a delivery address has neither a pin nor a map match. */
export const LOCATION_NEEDED = "We couldn't find this address on the map. Add a pin so a rider can reach you.";

type DropAddress = {
  line?: string | undefined;
  city?: string | undefined;
  pincode?: string | undefined;
  landmark?: string | null | undefined;
  point?: { lat: number; lng: number } | null | undefined;
};

/** Enough of an address was sent that delivery has to be placed on the map. */
export const addressAsksLocation = (address: DropAddress | undefined) =>
  Boolean(address?.point || (address?.line?.trim() && address?.city?.trim()));

/** A gate or landmark worth keeping, or nothing. */
export const keptLandmark = (value: string | null | undefined) => {
  const text = value?.trim();
  return text ? text : undefined;
};

/** Where the customer is: their pin, or the typed address (and gate) looked up on the map. Null when neither works. */
export async function dropPoint(app: FastifyInstance, address: DropAddress | undefined): Promise<{ lat: number; lng: number } | null> {
  if (!address) return null;
  if (address.point) return { lat: address.point.lat, lng: address.point.lng };
  const line = address.line?.trim();
  const city = address.city?.trim();
  if (!line || !city) return null;
  const landmark = keptLandmark(address.landmark);
  const base = [line, city, address.pincode].filter(Boolean).join(", ");
  if (landmark) {
    const atGate = await app.geocoder.locate([line, landmark, city, address.pincode].filter(Boolean).join(", "));
    if (atGate) return atGate;
  }
  return app.geocoder.locate(base);
}

/** Delivery cannot be priced or dispatched without a point. */
export function requireDrop(point: { lat: number; lng: number } | null): { lat: number; lng: number } {
  if (!point) throw invalid("body/address", LOCATION_NEEDED);
  return point;
}

export interface Choice {
  method?: "delivery" | "pickup" | undefined;
  product: PodProduct;
  options: Record<string, string>;
  colour?: "bw" | "color" | undefined;
  quantity: number;
  customSize?: { width: number; height: number; unit: SizeUnit } | undefined;
}

const twoPlaces = (n: number) => Math.round(n * 100) / 100;

export async function chargesOf(db: Database): Promise<{ commissionBps: number; platformFee: number }> {
  const settings = await db.moduleSettings.findOne({ module: "pod" });
  return { commissionBps: settings?.commissionBps ?? 0, platformFee: settings?.platformFee ?? 0 };
}

const checkTotal = (total: number) => {
  if (total > MAX_ORDER_TOTAL) throw invalid("body/quantity", "Orders over ₹5,00,000 can't be paid online. Split it into smaller orders.");
};

/** The courier's price instead of the shop's own delivery fee. */
export function withCourierFee<P extends { items: number; platformFee: number }>(price: P, charge: number) {
  const total = price.items + charge + price.platformFee;
  checkTotal(total);
  return { ...price, delivery: charge, deliveryKm: null, total };
}

/**
 * What an order costs. A unit is a piece, or a page of one copy for documents. The bulk tier with the
 * highest `from` the order reaches sets the unit price when it is lower; extras for the chosen
 * option values are added per unit; Ruxstar's platform fee is added once.
 */
export function priceOf(
  shop: BusinessDoc,
  choice: Choice,
  printed: number | PrintCounts,
  charges: { commissionBps: number; platformFee: number },
  drop: { lat: number; lng: number } | null = null,
) {
  const pod = shop.pod!;
  const info = productOf(choice.product);
  const price = pod.prices.find((p) => p.product === choice.product);
  if (!price || !pod.products.includes(choice.product) || unpricedOf(pod).includes(choice.product)) {
    throw invalid("body/product", `${shop.name} doesn't print ${info.label} right now.`);
  }

  const offered = offeredOf(info, price.offered);
  const options: Record<string, string> = {};
  for (const [option, value] of Object.entries(choice.options)) {
    const values = info.options[option as keyof typeof info.options];
    if (!values) throw invalid(`body/options/${option}`, `${info.label} has no ${option} option.`);
    if (!values.includes(value)) throw invalid(`body/options/${option}`, `${value} is not a ${option} for ${info.label}.`);
    if (value !== "None" && !offered[option]?.includes(value)) throw invalid(`body/options/${option}`, `${shop.name} doesn't offer ${value} for ${info.label} right now.`);
    options[option] = value;
  }
  const perPage = info.pricing === "per_page";
  const required = perPage ? "paperSize" : "size";
  if (info.options[required] && !options[required]) throw invalid(`body/options/${required}`, perPage ? "Choose a paper size." : "Choose a size.");

  const custom = isCustomSize(options[required]);
  if (custom) {
    if (!choice.customSize) throw invalid("body/customSize", "Enter the width and height for the custom size.");
    const problem = customSizeProblem(choice.product, choice.customSize);
    if (problem) throw invalid("body/customSize", problem);
  }

  const counts: PrintCounts = typeof printed === "number" ? { pages: printed, colour: choice.colour === "color" ? printed : 0, covers: [] } : printed;
  const pages = counts.pages;
  let rate = price.basePrice ?? 0;
  let colour: "bw" | "color" | null = null;
  if (perPage) {
    if (!choice.colour) throw invalid("body/colour", "Choose black and white or colour.");
    colour = pages ? (counts.colour ? "color" : "bw") : choice.colour;
    const used = new Set<"bw" | "color">([colour, ...(pages > counts.colour ? (["bw"] as const) : []), ...counts.covers]);
    for (const c of used) {
      if (((c === "bw" ? price.bw : price.color) ?? 0) <= 0) throw invalid("body/colour", c === "bw" ? "This shop prints in colour only." : "This shop prints in black and white only.");
    }
    rate = ((pages ? counts.colour >= pages : colour === "color") ? price.color : price.bw) ?? 0;
  }

  const units = perPage ? Math.max(pages, 1) * choice.quantity : choice.quantity;
  const minimum = Math.max(price.minQuantity, info.minQuantity);
  if (units < minimum) throw invalid("body/quantity", perPage ? `The smallest order is ${minimum} pages.` : `The smallest order is ${minimum}.`);

  const tier = [...price.tiers].sort((a, b) => b.from - a.from).find((t) => t.from <= units);
  const tiered = (r: number) => (tier && tier.unitPrice > 0 ? Math.min(r, tier.unitPrice) : r);
  const unitPrice = tiered(rate);
  const mixed = perPage && counts.colour > 0 && counts.colour < pages;
  const parts: NonNullable<PodOrderDoc["price"]["parts"]> = [];
  if (perPage && (mixed || counts.covers.length)) {
    if (mixed) {
      parts.push({ what: "bw", units: (pages - counts.colour) * choice.quantity, unitPrice: tiered(price.bw ?? 0) });
      parts.push({ what: "color", units: counts.colour * choice.quantity, unitPrice: tiered(price.color ?? 0) });
    } else parts.push({ what: colour!, units, unitPrice });
    // A cover is one more printed page a copy, without the per-page extras.
    for (const c of counts.covers) parts.push({ what: "cover", units: choice.quantity, unitPrice: tiered((c === "bw" ? price.bw : price.color) ?? 0) });
  }
  const extras = price.extras.filter((e) => e.price > 0 && options[e.option] === e.value).map((e) => ({ option: e.option as string, value: e.value, price: e.price }));
  const extrasPerUnit = extras.reduce((sum, e) => sum + e.price, 0);
  const items = (parts.length ? parts.reduce((sum, p) => sum + p.units * p.unitPrice, 0) : units * unitPrice) + units * extrasPerUnit;
  if (items < pod.minOrder) throw invalid("body/quantity", `${shop.name}'s smallest order is ${rupees(pod.minOrder)}.`);
  const pickup = choice.method === "pickup";
  const deliveryKm = pickup ? null : roadKm(shop.location?.point, drop);
  const delivery = pickup ? 0 : rateFor(shopFeeOf(shop), deliveryKm);
  const total = items + delivery + charges.platformFee;
  checkTotal(total);

  return {
    label: info.label,
    pricing: info.pricing,
    // Kept in the option itself, so the shop, the invoice and older apps all show it.
    options: custom ? { ...options, [required]: `${options[required]} (${twoPlaces(choice.customSize!.width)} × ${twoPlaces(choice.customSize!.height)} ${choice.customSize!.unit})` } : options,
    colour,
    turnaroundDays: price.turnaroundDays ?? pod.turnaroundDays,
    minOrder: pod.minOrder,
    price: {
      units,
      unitPrice,
      extrasPerUnit,
      extras,
      ...(parts.length && { parts }),
      items,
      platformFee: charges.platformFee,
      delivery,
      deliveryKm,
      total,
      commissionBps: charges.commissionBps,
      commission: Math.round((items * charges.commissionBps) / 10_000),
    },
  };
}

// The order's clock.

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Orders are numbered from here, so every order number has 8 digits: the first reads 10000001. */
const FIRST_ORDER_NO = 10_000_000;

export const nextOrderNo = async (db: Database, session?: ClientSession) =>
  FIRST_ORDER_NO + (await db.nextNumber("pod-order", session));
/** A paid order the shop hasn't accepted by then is cancelled and refunded. */
export const ACCEPT_WINDOW_MS = 6 * HOUR_MS;
/** After delivery, the shop's share waits this long, so a customer can report a problem first. */
export const HOLD_MS = 48 * HOUR_MS;
/** An order not marked delivered this long after its ready date counts as delivered. */
export const LATE_LIMIT_MS = 7 * DAY_MS;
/** A customer can open their order's files this long after delivery; then they are deleted. */
export const FILES_KEPT_MS = 7 * DAY_MS;
/** The shop can open them, to reprint, for this long after delivery. */
export const SHOP_FILES_MS = 24 * HOUR_MS;
/** The print bucket deletes an order's design pictures 30 days after it ends. */
const PICTURES_KEPT_MS = 30 * DAY_MS;
/** Orders from before the ready-in days were kept. */
const FALLBACK_TURNAROUND_DAYS = 3;

/** Accepted and not delivered yet. */
export const IN_HAND: PodOrderStatus[] = ["accepted", "printing", "ready", "out_for_delivery"];

/** Every refund on an order, including the single one older orders kept. */
export function refundsOf(order: PodOrderDoc): PodRefundDoc[] {
  if (order.refunds) return order.refunds;
  return order.refund ? [{ ...order.refund, kind: "full", reason: null, by: "system" }] : [];
}

const sum = (refunds: PodRefundDoc[]) => refunds.reduce((total, r) => total + r.amount, 0);
/** Whoever funded the coupon gives up the discount: the shop out of its share, or Ruxstar out of its own (below zero if it must). */
const discountFrom = (order: PodOrderDoc, funder: "ruxstar" | "vendor") => (order.price.coupon?.fundedBy === funder ? (order.price.discount ?? 0) : 0);
export const shopShare = (order: PodOrderDoc) =>
  order.price.items + (order.price.delivery ?? 0) - order.price.commission - discountFrom(order, "vendor");
export const ruxstarShare = (order: PodOrderDoc) => order.price.commission + order.price.platformFee - discountFrom(order, "ruxstar");
/** A Ruxstar partner's pay, once it moved to them at delivery. */
export const riderPaid = (order: PodOrderDoc) => (order.delivery?.paidAt ? order.delivery.pay : 0);
/** A Ruxstar partner's pay on a trip still under way: the shop can't refund it away. */
export const riderHeld = (order: PodOrderDoc) =>
  order.delivery && !order.delivery.paidAt && order.delivery.status !== "cancelled" && order.delivery.status !== "delivered" ? order.delivery.pay : 0;
/** A courier's charge while it is being booked: the shop can't refund it away. */
export const courierHeld = (order: Pick<PodOrderDoc, "shipment">) =>
  order.shipment?.state === "booking" ? Math.max(0, ...order.shipment.options.map((q) => q.charge)) : 0;
/** Partial refunds, a partner's pay and a courier's charge come out of the shop's share, so this is what the shop is still owed. */
export const shopShareLeft = (order: PodOrderDoc) =>
  shopShare(order) - sum(refundsOf(order).filter((r) => r.kind === "partial")) - riderPaid(order) - (order.courierCost ?? 0);
/** The most the shop can refund now. */
export const shopRefundable = (order: PodOrderDoc) => Math.max(0, shopShareLeft(order) - riderHeld(order) - courierHeld(order));

/** The shop's share hasn't moved to its balance yet, so money can still come back out of it. */
export const unreleased = (order: PodOrderDoc) =>
  !order.releasedAt && (IN_HAND.includes(order.status) || (order.status === "delivered" && !!order.releaseAt));

/** Why the customer or the shop can't open the order's files any more, or null while they can. */
export function filesGone(order: Pick<PodOrderDoc, "status" | "deliveredAt">, who: "customer" | "shop", now = Date.now()): string | null {
  if (["rejected", "cancelled", "refunded"].includes(order.status)) return "This order was closed, so its files are gone.";
  if (order.status !== "delivered" || !order.deliveredAt) return null;
  const since = now - order.deliveredAt.getTime();
  if (who === "shop" && since > SHOP_FILES_MS) return "Shops can open files for 24 hours after delivery, so this order's are closed.";
  if (since > FILES_KEPT_MS) return "Files are kept for 7 days after delivery, so this order's are gone.";
  return null;
}

/** When the shop says it will be ready now. */
export const readyDate = (order: Pick<PodOrderDoc, "readyBy" | "readyMoved">) => order.readyMoved?.to ?? order.readyBy ?? null;

/** A customer can report a problem within 48 hours of delivery, or any time after the ready date while it hasn't arrived. */
export function canReport(order: PodOrderDoc, now = Date.now()): boolean {
  if (order.problem) return false;
  if (order.status === "delivered") return !!order.deliveredAt && !order.releasedAt && now <= order.deliveredAt.getTime() + HOLD_MS;
  return IN_HAND.includes(order.status) && !!order.readyBy && now > order.readyBy.getTime();
}

// Moving an order.

/** What a shop can move an order to from each step. Later steps can be skipped to; turning down is only before accepting. */
const SHOP_STEPS: PodOrderStatus[] = ["accepted", "printing", "ready", "out_for_delivery", "delivered"];
export function shopCanMove(from: PodOrderStatus, to: PodOrderStatus, method?: PodOrderDoc["method"]): boolean {
  if (method === "pickup" && to === "out_for_delivery") return false;
  if (to === "rejected") return from === "placed";
  if (from === "placed") return to === "accepted";
  const at = SHOP_STEPS.indexOf(from);
  return at >= 0 && SHOP_STEPS.indexOf(to) > at;
}

const vendorAccount = (order: PodOrderDoc) => `vendor:${order.vendorId.toHexString()}`;

type Row = [string, LedgerEntryDoc["bucket"], number];
const entries = (txnId: string, kind: LedgerEntryDoc["kind"], order: PodOrderDoc, rows: Row[], at: Date): LedgerEntryDoc[] =>
  rows
    .filter(([, , paise]) => paise !== 0)
    .map(([accountId, bucket, signedPaise]) => ({ txnId, kind, accountId, bucket, signedPaise, source: { type: "pod_order", id: order._id }, at }));

/**
 * Money each side is owed: the shop its items and delivery less commission, Ruxstar the commission and fee. Partial refunds
 * and a partner's pay already came out of the shop's pending share, so a release or full refund moves only what is left of it.
 * A full refund after a partner or a courier was paid gives the customer that back out of Ruxstar's share: they keep it.
 */
export function ledgerFor(kind: "payment" | "release" | "refund", order: PodOrderDoc, at: Date): LedgerEntryDoc[] {
  const shop = shopShareLeft(order);
  const ruxstar = ruxstarShare(order);
  const rider = riderPaid(order) + (order.courierCost ?? 0);
  const rows: Row[] =
    kind === "payment"
      ? [
          [vendorAccount(order), "pending", shopShare(order)],
          ["ruxstar", "pending", ruxstar],
          ["gateway", "withdrawable", -order.price.total],
        ]
      : kind === "release"
        ? [
            [vendorAccount(order), "pending", -shop],
            [vendorAccount(order), "withdrawable", shop],
            ["ruxstar", "pending", -ruxstar],
            ["ruxstar", "withdrawable", ruxstar],
          ]
        : [
            [vendorAccount(order), "pending", -shop],
            ["ruxstar", "pending", -ruxstar - rider],
            ["gateway", "withdrawable", shop + ruxstar + rider],
          ];
  const lines = entries(`${kind}:${order._id.toHexString()}`, kind, order, rows, at);
  return kind === "release" ? withCommission(lines, commissionOf(ruxstar, order.price.platformFee)) : lines;
}

/** At delivery, a Ruxstar partner's pay moves out of the shop's pending share to theirs, on hold for 48 hours. */
export const riderPayLedger = (order: PodOrderDoc, riderId: ObjectId, pay: number, at: Date): LedgerEntryDoc[] =>
  entries(
    `rider_pay:${order._id.toHexString()}`,
    "rider_pay",
    order,
    [
      [vendorAccount(order), "pending", -pay],
      [`rider:${riderId.toHexString()}`, "pending", pay],
    ],
    at,
  );

/** The hold is over: the partner can withdraw their pay. */
export const riderReleaseLedger = (order: PodOrderDoc, riderId: ObjectId, pay: number, at: Date): LedgerEntryDoc[] =>
  entries(
    `rider_release:${order._id.toHexString()}`,
    "rider_release",
    order,
    [
      [`rider:${riderId.toHexString()}`, "pending", -pay],
      [`rider:${riderId.toHexString()}`, "withdrawable", pay],
    ],
    at,
  );

/** The customer never answered about the design: as agreed at checkout, all that is left of the payment is Ruxstar's. */
export function forfeitLedger(order: PodOrderDoc, at: Date): LedgerEntryDoc[] {
  const shop = shopShareLeft(order);
  const ruxstar = ruxstarShare(order);
  return entries(
    `forfeit:${order._id.toHexString()}`,
    "forfeit",
    order,
    [
      [vendorAccount(order), "pending", -shop],
      ["ruxstar", "pending", -ruxstar],
      ["ruxstar", "withdrawable", shop + ruxstar],
    ],
    at,
  );
}

/** Part of the shop's pending share goes back to the customer. */
export const partialRefundLedger = (order: PodOrderDoc, refund: PodRefundDoc): LedgerEntryDoc[] =>
  entries(
    `refund:${order._id.toHexString()}:${refund.refundId}`,
    "refund",
    order,
    [
      [vendorAccount(order), "pending", -refund.amount],
      ["gateway", "withdrawable", refund.amount],
    ],
    refund.at,
  );

const CUSTOMER_NEWS: Partial<Record<PodOrderStatus, [string, string]>> = {
  accepted: ["Order accepted", "The shop has your order and will start soon."],
  printing: ["Being printed", "The shop is printing your order."],
  ready: ["Order ready", "Your order is ready and will be on its way soon."],
  out_for_delivery: ["On the way", "The shop is delivering your order."],
  delivered: ["Delivered", "Your order was delivered. Rate the shop, or report a problem within 48 hours if something's wrong."],
};

const PICKUP_NEWS: typeof CUSTOMER_NEWS = {
  ...CUSTOMER_NEWS,
  delivered: ["Collected", "You collected your order. Rate the shop, or report a problem within 48 hours if something's wrong."],
};
const newsFor = (order: PodOrderDoc) =>
  order.status === "accepted" && order.designCheck?.state === "wanted"
    ? (["Order accepted", "The shop will send you a picture of the design to approve before printing."] as [string, string])
    : order.method !== "pickup"
    ? CUSTOMER_NEWS[order.status]
    : order.status === "ready"
      ? (["Ready to collect", `Collect it from ${order.shopName}, ${order.address.line}, ${order.address.city}. Show order number #${order.orderNo}.`] as [string, string])
      : PICKUP_NEWS[order.status];

/**
 * Moves an order on, once: the move only happens from the step it was read at. Money moves in the same
 * transaction; the shop's share is released 48 hours after delivery, by `releaseShare`. Refunds are asked
 * for afterwards, and files start their 30-day countdown when an order ends.
 */
export async function moveOrder(
  app: FastifyInstance,
  db: Database,
  order: PodOrderDoc,
  to: PodOrderStatus,
  by: { kind: "customer" | "vendor" | "system" | "rider"; actor: AuditLogDoc["actor"]; ip?: string | null },
  extra: {
    reason?: string | null;
    paymentId?: string | null;
    /** More fields to set with the move. */
    set?: Record<string, unknown>;
    /** Runs in the move's transaction; throwing undoes the move. */
    inside?: (session: ClientSession, after: PodOrderDoc) => Promise<void>;
    /** What the customer is told instead of the usual line; null tells them nothing. */
    news?: [string, string] | null;
  } = {},
): Promise<PodOrderDoc> {
  const now = new Date();
  const refunding = order.status === "placed" && (to === "rejected" || to === "cancelled");
  const set: Record<string, unknown> = { ...extra.set, status: to, updatedAt: now };
  if (to === "placed") {
    set.payment = { ...order.payment, paymentId: extra.paymentId ?? order.payment.paymentId, paidAt: now };
    set.acceptBy = new Date(now.getTime() + ACCEPT_WINDOW_MS);
  }
  if (to === "accepted") {
    set.acceptedAt = now;
    set.readyBy = new Date(now.getTime() + (order.turnaroundDays ?? FALLBACK_TURNAROUND_DAYS) * DAY_MS);
  }
  if (to === "delivered") {
    set.deliveredAt = now;
    set.releaseAt = new Date(now.getTime() + HOLD_MS);
  }
  if (to === "rejected" || to === "cancelled") set.reason = extra.reason ?? null;
  const byKind = by.kind === "rider" ? "system" : by.kind;
  const push: Record<string, unknown> = { timeline: { status: to, at: now, by: byKind } };
  const refund: PodRefundDoc | null = refunding
    ? { refundId: `rf_${order._id.toHexString()}`, amount: order.price.total, kind: "full", reason: extra.reason ?? null, by: byKind, status: "pending", at: now }
    : null;
  if (refund) push.refunds = refund;

  const moved = await db.transaction(async (session: ClientSession) => {
    const after = await db.podOrders.findOneAndUpdate(
      { _id: order._id, status: order.status },
      { $set: set, $push: push },
      { session, returnDocument: "after" },
    );
    if (!after) return null;
    const kind = to === "placed" ? "payment" : refunding ? "refund" : null;
    // One at a time: the driver refuses insertMany inside a transaction with a timeout.
    if (kind) for (const entry of ledgerFor(kind, after, now)) await db.ledgerEntries.insertOne(entry, { session });
    if (to === "placed") await redeem(db, after, session);
    if (refunding) await giveBack(db, after, session);
    const issued =
      to === "placed"
        ? await invoicePodOrder(db, after, session)
        : refund
          ? await creditOrder(db, "pod_order", after._id, { id: refund.refundId, reason: refund.reason, amount: null }, session)
          : [];
    if (issued.length) after.invoices = [...(after.invoices ?? []), ...issued];
    if (extra.inside) await extra.inside(session, after);
    if (by.kind !== "system") {
      await writeAudit(
        db,
        {
          actor: by.actor,
          scope: { module: "pod", businessId: order.shopId },
          action: "pod_order.status",
          target: { type: "pod_order", id: order._id },
          diff: { status: { from: order.status, to } },
          ip: by.ip ?? null,
        },
        session,
      );
    }
    return after;
  });
  if (!moved) {
    const current = await db.podOrders.findOne({ _id: order._id });
    // A webhook and the customer's own check can confirm the same payment at once; both see it placed.
    if (current?.status === to) return current;
    throw new AppError("ORDER_STATE");
  }

  const result = refunding ? await askForRefund(app, db, moved) : moved;
  if (to === "delivered" || to === "rejected" || to === "cancelled") {
    await Promise.all([...moved.files, ...(moved.designCheck?.pictures ?? [])].map((f) => app.printFiles.expire(f.key)));
  }

  const actor = by.actor.id ?? moved.customerId;
  const no = `#${moved.orderNo}`;
  const goesTo = moved.method === "pickup" ? "to be collected" : `for ${moved.address.city}`;
  if (to === "placed") {
    await notifyOrder(db, app.log, {
      to: moved.vendorId,
      actor,
      orderId: moved._id,
      type: "order.placed",
      forShop: true,
      title: `New order ${no}`,
      body: `${moved.productLabel} × ${moved.quantity} ${goesTo}. ${rupees(shopShare(moved))} to you.`,
    });
    await notifyOrder(db, app.log, {
      to: moved.customerId,
      actor,
      orderId: moved._id,
      type: "order.updated",
      forShop: false,
      title: `Order placed: ${no}`,
      body: `Waiting for ${moved.shopName} to accept it. If they don't within ${ACCEPT_WINDOW_MS / HOUR_MS} hours, you're refunded.`,
    });
    for (const place of await teamToTell(db, moved.shopId)) {
      await notifyOrder(db, app.log, {
        to: place.userId,
        actor,
        orderId: moved._id,
        type: "order.placed",
        forShop: "team",
        title: `New order ${no} at ${moved.shopName}`,
        body: `${moved.productLabel} × ${moved.quantity} ${goesTo}.${place.permissions.includes("earnings.view") ? ` ${rupees(shopShare(moved))} to the shop.` : ""}`,
      });
    }
  } else if (to === "cancelled" && order.status === "awaiting_payment" && by.kind === "system") {
    await notifyOrder(db, app.log, {
      to: moved.customerId,
      actor,
      orderId: moved._id,
      type: "order.updated",
      forShop: false,
      title: `Payment not completed: ${no}`,
      body: `The payment didn't go through, so order ${no} was cancelled. Place it again whenever you like.`,
    });
  } else if (to === "cancelled" && refunding) {
    const late = by.kind === "system";
    await notifyOrder(db, app.log, {
      to: moved.vendorId,
      actor,
      orderId: moved._id,
      type: "order.updated",
      forShop: true,
      title: `Order ${no} cancelled`,
      body: late ? "It wasn't accepted within 6 hours, so the customer was refunded." : "The customer cancelled before you accepted it.",
    });
    if (late) {
      await notifyOrder(db, app.log, {
        to: moved.customerId,
        actor,
        orderId: moved._id,
        type: "order.updated",
        forShop: false,
        title: `Order ${no} cancelled`,
        body: `${moved.shopName} didn't accept it in time. Your ${rupees(moved.price.total)} is being refunded.`,
      });
    }
  } else if (to === "delivered" && by.kind === "system") {
    await notifyOrder(db, app.log, {
      to: moved.customerId,
      actor,
      orderId: moved._id,
      type: "order.updated",
      forShop: false,
      title: `Marked delivered: ${no}`,
      body: moved.method === "pickup" ? "It's a week past its ready date. If you couldn't collect it, report a problem within 48 hours; if you did, rate the shop." : "It's a week past its ready date. If it didn't arrive, report a problem within 48 hours; if it did, rate the shop.",
    });
    await notifyOrder(db, app.log, {
      to: moved.vendorId,
      actor,
      orderId: moved._id,
      type: "order.updated",
      forShop: true,
      title: `Order ${no} marked delivered`,
      body: "It's a week past its ready date. Your share is available in 48 hours unless the customer reports a problem.",
    });
  } else if (to === "rejected") {
    await notifyOrder(db, app.log, {
      to: moved.customerId,
      actor,
      orderId: moved._id,
      type: "order.updated",
      forShop: false,
      title: `${moved.shopName} couldn't take order ${no}`,
      body: `${extra.reason ?? "The shop turned it down."} Your ${rupees(moved.price.total)} is being refunded.`,
    });
  } else if (extra.news !== undefined) {
    if (extra.news) {
      const [title, body] = extra.news;
      await notifyOrder(db, app.log, { to: moved.customerId, actor, orderId: moved._id, type: "order.updated", forShop: false, title: `${title}: ${no}`, body });
    }
  } else if (newsFor(moved)) {
    const [title, body] = newsFor(moved)!;
    await notifyOrder(db, app.log, { to: moved.customerId, actor, orderId: moved._id, type: "order.updated", forShop: false, title: `${title}: ${no}`, body });
  }
  return result;
}

/** People working at the shop who can see orders and are verified, so the order works for them. */
async function teamToTell(db: Database, shopId: ObjectId) {
  const places = await db.employments
    .find({ businessId: shopId, status: "active", current: true, permissions: "orders.view" }, { projection: { userId: 1, permissions: 1 } })
    .toArray();
  if (!places.length) return [];
  const verified = await db.users
    .find({ _id: { $in: places.map((p) => p.userId) }, status: "active", "kyc.base": "approved" }, { projection: { _id: 1 } })
    .toArray();
  return places.filter((p) => verified.some((u) => u._id.equals(p.userId)));
}

export const hasPendingRefund = (order: PodOrderDoc) => refundsOf(order).some((r) => r.status === "pending");

/** Asks Cashfree for each refund still on its way, or how it's going. Safe to repeat. */
export const askForRefund = (app: FastifyInstance, db: Database, order: PodOrderDoc): Promise<PodOrderDoc> =>
  askRefunds(app, db.podOrders, order, `Ruxstar order #${order.orderNo}`);

/** Paid after it was cancelled: refunded in full, once. */
const latePrint = (app: FastifyInstance, db: Database, order: PodOrderDoc) =>
  catchLatePayment(app, db, db.podOrders, order, {
    confirm: async (answer) => {
      const back = await revive(db, db.podOrders, order, answer, async (session) => {
        // Its files are deleted a while after it closes.
        if (order.filesPurgedAt || Date.now() - order.updatedAt.getTime() > DAY_MS || !(await isModuleLive(db, "pod"))) return false;
        return !!(await db.businesses.findOne({ ...visibleShops, _id: order.shopId }, { session, projection: { _id: 1 } }));
      });
      return back && moveOrder(app, db, back, "placed", { kind: "system", actor: { id: null, kind: "system" } }, { paymentId: answer.paymentId });
    },
    field: "refunds",
    refund: (at): PodRefundDoc => ({ refundId: `rf_${order._id.toHexString()}`, amount: order.price.total, kind: "full", reason: LATE_REASON, by: "system", status: "pending", at }),
    ledger: (done, at) => [...ledgerFor("payment", done, at), ...ledgerFor("refund", done, at)],
    tell: (done) =>
      notifyOrder(db, app.log, { to: done.customerId, actor: done.customerId, orderId: done._id, type: "order.updated", forShop: false, title: `Payment refunded: #${done.orderNo}`, body: LATE_REASON }),
  });

/** While an order waits for payment, asks the gateway whether it was paid, and places or cancels it. */
export async function syncPayment(app: FastifyInstance, db: Database, order: PodOrderDoc): Promise<PodOrderDoc> {
  if (order.status !== "awaiting_payment") {
    const now = await latePrint(app, db, order);
    return hasPendingRefund(now) ? askForRefund(app, db, now) : now;
  }
  let answer: GatewayPayment;
  try {
    ({ answer, doc: order } = await askPayment(app, db.podOrders, order, order.payment));
  } catch {
    return order;
  }
  const system = { kind: "system" as const, actor: { id: null, kind: "system" as const } };
  if (answer.status === "paid") return moveOrder(app, db, order, "placed", system, { paymentId: answer.paymentId });
  if (answer.status === "expired" || answer.status === "terminated") return moveOrder(app, db, order, "cancelled", system);
  return order;
}

// The checkout link.

const CHECKOUT_TTL_SECONDS = 60 * 60;
const FALLBACK_KEY = randomBytes(32);
/** Signs checkout and file links. Without a JWT secret nobody can sign in anyway, so links only need to work until a restart. */
export const signingKey = (app: FastifyInstance): Uint8Array => app.config.jwtSecret ?? FALLBACK_KEY;

/** The app's own link schemes: Expo Go's, and the installed app's (`scheme` in the app's app.json). */
const APP_SCHEMES = ["exp:", "exps:", "ruxstar:", "ruxstarapplicationservices:"];

/** Where the checkout page may send a customer back to: Ruxstar's sites and the app's own links. */
export function safeReturn(app: FastifyInstance, returnTo: string): string {
  let url: URL;
  try {
    url = new URL(returnTo);
  } catch {
    throw new AppError("VALIDATION_FAILED", "returnTo must be a full link.", [{ path: "body/returnTo", message: "Not a link" }]);
  }
  const origins = new Set([app.config.siteUrl, ...app.config.corsOrigins]);
  const appLink = APP_SCHEMES.includes(url.protocol);
  if (!appLink && !origins.has(url.origin)) {
    throw new AppError("VALIDATION_FAILED", "returnTo must be on Ruxstar.", [{ path: "body/returnTo", message: "Not allowed" }]);
  }
  return url.toString();
}

export function checkoutToken(key: Uint8Array, orderId: string, back: string, exp: number): string {
  return createHmac("sha256", key).update(`${orderId}.${exp}.${back}`).digest("base64url");
}

export function checkoutTokenValid(key: Uint8Array, orderId: string, back: string, exp: number, token: string): boolean {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(checkoutToken(key, orderId, back, exp));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** This API's own origin: the configured one, or the one the caller reached it on. */
export const apiOrigin = (app: FastifyInstance, request: { protocol: string; host: string }) =>
  app.config.apiUrl ?? `${request.protocol}://${request.host}`;

export function checkoutUrl(app: FastifyInstance, key: Uint8Array, request: { protocol: string; host: string }, orderId: string, back: string): string {
  const exp = Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS;
  const query = new URLSearchParams({ exp: String(exp), back, t: checkoutToken(key, orderId, back, exp) });
  return `${apiOrigin(app, request)}/pay/${orderId}?${query.toString()}`;
}

// File links: short-lived and signed, so a browser can open a file without the API's headers.

const FILE_LINK_SECONDS = 10 * 60;
const fileSignature = (key: Uint8Array, orderId: string, fileId: string, exp: number) =>
  createHmac("sha256", key).update(`file.${orderId}.${fileId}.${exp}`).digest("base64url");

export function fileLink(app: FastifyInstance, key: Uint8Array, request: { protocol: string; host: string }, orderId: string, fileId: string) {
  const exp = Math.floor(Date.now() / 1000) + FILE_LINK_SECONDS;
  const query = new URLSearchParams({ exp: String(exp), t: fileSignature(key, orderId, fileId, exp) });
  return { url: `${apiOrigin(app, request)}/print-files/${orderId}/${fileId}?${query.toString()}`, expiresAt: new Date(exp * 1000).toISOString() };
}

const previewSignature = (key: Uint8Array, fileId: string, pages: string, exp: number) =>
  createHmac("sha256", key).update(`preview.${fileId}.${pages}.${exp}`).digest("base64url");

/** Opens a file that isn't ordered yet, cut to the chosen pages, for the customer who uploaded it. */
export function previewLink(app: FastifyInstance, key: Uint8Array, request: { protocol: string; host: string }, fileId: string, pages: string) {
  const exp = Math.floor(Date.now() / 1000) + FILE_LINK_SECONDS;
  const query = new URLSearchParams({ exp: String(exp), pages, t: previewSignature(key, fileId, pages, exp) });
  return { url: `${apiOrigin(app, request)}/print-previews/${fileId}?${query.toString()}`, expiresAt: new Date(exp * 1000).toISOString() };
}

const DESIGN_SECONDS = 3 * 60 * 60;
const designSignature = (key: Uint8Array, fileId: string, exp: number) => createHmac("sha256", key).update(`design.${fileId}.${exp}`).digest("base64url");

/** Lets the design page work on one unordered file without signing in, so the app can open it in a browser. */
export function designToken(key: Uint8Array, fileId: string) {
  const exp = Math.floor(Date.now() / 1000) + DESIGN_SECONDS;
  return { exp, t: designSignature(key, fileId, exp) };
}

export function designTokenValid(key: Uint8Array, fileId: string, exp: number, token: string): boolean {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(designSignature(key, fileId, exp));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function previewLinkValid(key: Uint8Array, fileId: string, pages: string, exp: number, token: string): boolean {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(previewSignature(key, fileId, pages, exp));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function fileLinkValid(key: Uint8Array, orderId: string, fileId: string, exp: number, token: string): boolean {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(fileSignature(key, orderId, fileId, exp));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const photoSignature = (key: Uint8Array, orderId: string, photoId: string, exp: number) =>
  createHmac("sha256", key).update(`problem.${orderId}.${photoId}.${exp}`).digest("base64url");

export function photoLinkValid(key: Uint8Array, orderId: string, photoId: string, exp: number, token: string): boolean {
  if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(photoSignature(key, orderId, photoId, exp));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Signs links to problem photos for one response. Only views for people allowed to see the order get one. */
export function photoLinks(app: FastifyInstance, request: { protocol: string; host: string }): PhotoLinks {
  const key = signingKey(app);
  const origin = apiOrigin(app, request);
  const exp = Math.floor(Date.now() / 1000) + FILE_LINK_SECONDS;
  return (orderId, photoId) =>
    `${origin}/problem-photos/${orderId}/${photoId}?${new URLSearchParams({ exp: String(exp), t: photoSignature(key, orderId, photoId, exp) }).toString()}`;
}
export type PhotoLinks = (orderId: string, photoId: string) => string;

export const problemPhotoKey = (orderId: ObjectId, photoId: ObjectId) => `problems/${orderId.toHexString()}/${photoId.toHexString()}.jpg`;

export const withOrder = (back: string, orderId: string) => {
  const url = new URL(back);
  url.searchParams.set("order", orderId);
  return url.toString();
};

// Views.

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;

function problemView(doc: PodOrderDoc, links: PhotoLinks) {
  const problem = doc.problem;
  if (!problem) return null;
  const id = doc._id.toHexString();
  return {
    kind: problem.kind,
    note: problem.note,
    photos: problem.photos.map((p) => ({ id: p.id.toHexString(), url: links(id, p.id.toHexString()) })),
    status: problem.status,
    reportedAt: problem.reportedAt.toISOString(),
    resolution: problem.resolution
      ? { outcome: problem.resolution.outcome, amount: problem.resolution.amount, note: problem.resolution.note, at: problem.resolution.at.toISOString() }
      : null,
  };
}

/** Shiprocket's status for a delivery attempt that failed. */
export const UNDELIVERED = 21;

/** The courier company's details for the order's own views; left out while there is none. */
export function courierView(o: { courier?: OrderCourier | null; shipment?: PodOrderDoc["shipment"]; status: string }) {
  if (!o.courier) return {};
  const s = o.shipment?.awb === o.courier.reference && o.status !== "delivered" ? o.shipment : null;
  const today = new Date(Date.now() + 5.5 * 60 * 60_000).toISOString().slice(0, 10);
  return {
    courier: {
      name: o.courier.name,
      reference: o.courier.reference,
      trackingUrl: o.courier.url,
      at: o.courier.at.toISOString(),
      // A day that has passed is no estimate any more.
      due: s?.due && s.due >= today && s.state === "booked" ? s.due : null,
      failed: s?.status === UNDELIVERED && s.failed ? { attempt: s.failed.attempt, reason: s.failed.reason } : null,
    },
  };
}

export const DESIGN_REMINDERS = 3;

/** The design to approve, with its latest picture while pictures of the order are kept. */
export function designView(doc: Pick<PodOrderDoc, "_id" | "designCheck" | "updatedAt" | "deliveredAt" | "status">, links: PhotoLinks) {
  const check = doc.designCheck;
  if (!check) return null;
  const last = check.pictures.at(-1);
  const ended = ["delivered", "cancelled", "rejected", "refunded"].includes(doc.status) ? (doc.deliveredAt ?? doc.updatedAt) : null;
  const kept = !ended || Date.now() < ended.getTime() + PICTURES_KEPT_MS;
  const id = last?.id.toHexString();
  return {
    state: check.state,
    picture: id && kept ? { id, url: links(doc._id.toHexString(), id) } : null,
    round: check.pictures.length,
    changes: check.changes,
    sentAt: iso(check.sentAt),
    answerBy: check.state === "sent" && check.nextAt ? new Date(check.nextAt.getTime() + (DESIGN_REMINDERS - check.reminded) * DAY_MS).toISOString() : null,
  };
}

const core = (doc: PodOrderDoc, links: PhotoLinks) => ({
  id: doc._id.toHexString(),
  orderNo: doc.orderNo,
  shop: { id: doc.shopId.toHexString(), name: doc.shopName },
  product: doc.product,
  productLabel: doc.productLabel,
  pricing: doc.pricing,
  options: doc.options,
  colour: doc.colour,
  quantity: doc.quantity,
  files: doc.files.map((f) => ({ id: f.id.toHexString(), name: f.name, contentType: f.contentType, bytes: f.bytes, pages: f.pages, ...(f.pageRange && { pageRange: f.pageRange }), ...(f.colourPages !== undefined && { colourPages: f.colourPages }), ...(f.cover && { cover: f.cover }) })),
  method: doc.method ?? ("delivery" as const),
  address: { ...doc.address, point: doc.address.point ?? null },
  note: doc.note,
  status: doc.status,
  timeline: doc.timeline.map((t) => ({ status: t.status, at: t.at.toISOString() })),
  paidAt: iso(doc.payment.paidAt),
  paymentId: doc.payment.paymentId ?? null,
  refunds: refundsOf(doc).map((r) => ({ amount: r.amount, kind: r.kind, reason: r.reason, status: r.status, at: r.at.toISOString() })),
  refunded: sum(refundsOf(doc)),
  reason: doc.reason,
  paymentPending: doc.status === "awaiting_payment" && paymentPending(doc.payment),
  acceptBy: doc.status === "placed" ? iso(doc.acceptBy) : null,
  readyBy: iso(readyDate(doc)),
  readyMoved: doc.readyMoved && doc.readyBy ? { from: doc.readyBy.toISOString(), reason: doc.readyMoved.reason, at: doc.readyMoved.at.toISOString() } : null,
  deliveredAt: iso(doc.deliveredAt),
  ...(doc.pickedCourier && { pickedCourier: { name: doc.pickedCourier.name, charge: doc.pickedCourier.charge, due: doc.pickedCourier.due } }),
  ...courierView(doc),
  canReport: canReport(doc),
  reportUntil: doc.status === "delivered" && doc.deliveredAt && !doc.problem ? new Date(doc.deliveredAt.getTime() + HOLD_MS).toISOString() : null,
  reviewUntil: iso(reviewUntil(doc)),
  problem: problemView(doc, links),
  ...(doc.designCheck && { designCheck: designView(doc, links)! }),
  invoices: invoiceRefs(doc.invoices),
  createdAt: doc.createdAt.toISOString(),
  updatedAt: doc.updatedAt.toISOString(),
});

const customerPrice = ({ units, unitPrice, extrasPerUnit, extras, parts, items, discount, coupon, platformFee, delivery, deliveryKm, total }: PodOrderDoc["price"]) => ({
  units,
  unitPrice,
  extrasPerUnit,
  ...(extras && { extras }),
  ...(parts && { parts }),
  items,
  discount: discount ?? 0,
  coupon: appliedView(coupon),
  platformFee,
  delivery: delivery ?? 0,
  deliveryKm: deliveryKm ?? null,
  total,
});

const deliveryCore = (d: OrderDelivery) => ({
  carrier: d.carrier,
  status: d.status,
  rider: d.rider ? { name: d.rider.name, avatarUrl: d.rider.avatar, phone: d.rider.phone, vehicle: d.rider.vehicle } : null,
});
const tripOpen = (d: OrderDelivery) => d.status !== "delivered" && d.status !== "cancelled";

export const orderView = (doc: PodOrderDoc, links: PhotoLinks): Order => ({
  ...core(doc, links),
  price: customerPrice(doc.price),
  delivery: doc.delivery ? { ...deliveryCore(doc.delivery), dropCode: tripOpen(doc.delivery) ? doc.delivery.dropCode : null } : null,
  ...deliveryRatingView(doc),
});

export const shopDeliveryView = (d: OrderDelivery | null | undefined) =>
  d ? { ...deliveryCore(d), jobId: d.jobId.toHexString(), pay: d.pay, offerUntil: d.status === "offered" ? iso(d.offerUntil) : null } : null;

/** How automatic delivery is getting on, for the shop and the Ruxstar team; nothing once it is over or someone took over. */
export function sendingView(o: Pick<PodOrderDoc, "auto" | "shipment" | "parcel"> & { status: string }) {
  const s = o.shipment;
  const booked = s && ["booking", "booked", "returning"].includes(s.state) ? s : null;
  const waiting = o.status === "ready" || o.status === "packed";
  const state = booked ? (booked.state === "returning" ? ("returning" as const) : booked.state === "booking" ? ("finding" as const) : ("courier" as const)) : waiting && o.auto?.state === "running" ? ("finding" as const) : (waiting || o.status === "out_for_delivery") && o.auto?.state === "stuck" ? ("stuck" as const) : null;
  if (!state) return {};
  const option = booked && booked.state !== "booking" ? booked.options[booked.at]! : null;
  return {
    sending: {
      state,
      turn: o.auto?.tried?.at(-1) ?? null,
      why: o.auto?.why ?? null,
      hasParcel: !!o.parcel,
      courier: option ? { name: option.name, charge: option.charge, status: booked!.statusLabel, labelUrl: booked!.labelUrl, canCancel: waiting && booked!.state === "booked" } : null,
    },
  };
}

export const shopOrderView = (doc: PodOrderDoc, links: PhotoLinks): ShopOrder => {
  const open = doc.payment.paidAt !== null && unreleased(doc);
  return {
    ...core(doc, links),
    price: {
      ...customerPrice(doc.price),
      commissionBps: doc.price.commissionBps,
      commission: doc.price.commission,
      payout: shopShare(doc),
      payoutLeft: ["rejected", "cancelled", "refunded"].includes(doc.status) ? 0 : shopShareLeft(doc),
    },
    releaseAt: iso(doc.releaseAt),
    // Orders delivered before the 48-hour hold were paid out on delivery.
    releasedAt: iso(doc.releasedAt ?? (doc.status === "delivered" && !doc.releaseAt ? doc.updatedAt : null)),
    refundable: open ? shopRefundable(doc) : 0,
    delivery: shopDeliveryView(doc.delivery),
    ...sendingView(doc),
  };
};
