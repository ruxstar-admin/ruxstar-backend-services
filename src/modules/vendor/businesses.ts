import type { FastifyRequest } from "fastify";
import type { ObjectId } from "mongodb";
import type { Static } from "typebox";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessDoc, BusinessLocation, BusinessPhoto, Database, PayoutMethodDoc, PodPrice, PodSetup } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { FREE_DELIVERY } from "../delivery/rates.js";
import { ratingOf } from "../reviews/reviews.js";
import { productOf, type PodProduct } from "./catalog.js";
import type { Business, Location, PayoutMethod, PodPriceBody, PodSetupBody } from "./contracts.js";
import { INDIAN_STATES } from "./india.js";

/** Verified people are vendors. Everything under /v1/vendor needs it. */
export async function requireVendor(request: FastifyRequest): Promise<void> {
  await requireAuth(request);
  if (!request.auth!.roles.vendor) throw new AppError("KYC_REQUIRED", "Get verified to open the vendor portal.");
}

/**
 * Earnings, withdrawals, GST documents and coupons: vendors, and freelancers, who only do base verification and so aren't
 * vendors. Everyone sees only their own; nothing else under /v1/vendor opens to freelancers.
 */
export async function requireEarner(request: FastifyRequest): Promise<void> {
  await requireAuth(request);
  if (request.auth!.roles.vendor) return;
  const freelancer = await requireDatabase(request.server.db).businesses.findOne({ ownerId: request.auth!.userId, module: "gigs" }, { projection: { _id: 1 } });
  if (!freelancer) throw new AppError("KYC_REQUIRED", "Get verified to open the vendor portal.");
}

const invalid = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);

/** A product has a price once it can be charged: a base price, or a page rate for documents. */
const priced = (p: PodPrice | undefined) => !!p && (p.model === "per_page" ? (p.bw ?? 0) > 0 || (p.color ?? 0) > 0 : (p.basePrice ?? 0) > 0);

export const unpricedOf = (pod: PodSetup) => pod.products.filter((product) => !priced(pod.prices.find((p) => p.product === product)));

/** What still stops a business going live, all at once, as v1 did. A GSTIN only when Ruxstar asks for one in its category. */
export function missingOf(doc: BusinessDoc, gstinRequired = false): Business["missing"] {
  const missing: Business["missing"] = [];
  if (gstinRequired && !doc.gstin) missing.push("gstin");
  if (!doc.photos.length) missing.push("photo");
  if (!doc.phone) missing.push("phone");
  if (!doc.location) missing.push("location");
  if (doc.module === "pod") {
    const pod = doc.pod ?? emptyPod();
    if (!pod.products.length) missing.push("products");
    if (!pod.serveAll && !pod.cities.length) missing.push("area");
    if (pod.products.length && unpricedOf(pod).length) missing.push("pricing");
  }
  return missing;
}

/** Everything a business needs before it can be published, in the order it is set up, and which of it is there. */
export function setupOf(doc: BusinessDoc, gstinRequired = false): Business["setup"] {
  const missing = missingOf(doc, gstinRequired);
  const needs: Business["missing"] = ["phone", "location", ...(gstinRequired ? (["gstin"] as const) : []), "photo", ...(doc.module === "pod" ? (["products", "area", "pricing"] as const) : [])];
  // Prices can't be done before there is a product to price.
  return needs.map((item) => ({ item, done: !missing.includes(item) && !(item === "pricing" && missing.includes("products")) }));
}

export const emptyPod = (): PodSetup => ({ products: [], serveAll: false, cities: [], turnaroundDays: 3, minOrder: 0, notes: null, prices: [] });

export function businessView(doc: BusinessDoc, moduleLive: boolean, gstinRequired = false): Business {
  const pod = doc.module === "pod" ? (doc.pod ?? emptyPod()) : null;
  return {
    id: doc._id.toHexString(),
    module: doc.module,
    type: doc.type,
    name: doc.name,
    description: doc.description,
    phone: doc.phone,
    location: doc.location,
    gstin: doc.gstin,
    photos: doc.photos.map(({ id, url, width, height }) => ({ id, url, width, height })),
    pod: pod ? { ...pod, deliveryFee: pod.deliveryFee ?? FREE_DELIVERY, pickup: pod.pickup ?? false, ownDelivery: pod.ownDelivery ?? true, unpriced: unpricedOf(pod) } : null,
    status: doc.status,
    open: doc.open,
    moduleLive,
    missing: doc.status === "draft" ? missingOf(doc, gstinRequired) : missingOf(doc),
    setup: setupOf(doc, doc.status === "draft" && gstinRequired),
    suspension: doc.suspension ? { reason: doc.suspension.reason, at: doc.suspension.at.toISOString() } : null,
    rating: ratingOf(doc),
    publishedAt: doc.publishedAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/** Where customers collect from: the street address and pincode, or null until the shop has both. */
export function pickupPlace(doc: Pick<BusinessDoc, "location">) {
  const at = doc.location;
  const line = [at?.doorNo, at?.building, at?.street, at?.area].filter(Boolean).join(", ");
  return at?.pincode && line.length >= 5 ? { line, city: at.city, pincode: at.pincode, point: at.point ?? null } : null;
}

const clean = (value: string | null | undefined) => value?.trim().replace(/\s+/g, " ") || null;

/** Trims every part and matches the state to the catalog's spelling. */
export function toLocation(body: Static<typeof Location>): BusinessLocation {
  const state = INDIAN_STATES.find((s) => s.toLowerCase() === body.state.trim().toLowerCase());
  if (!state) throw invalid("body/location/state", "Pick a state from the list.");
  const city = clean(body.city);
  if (!city || city.length < 2) throw invalid("body/location/city", "Pick or type a city.");
  return {
    state,
    city,
    doorNo: clean(body.doorNo),
    building: clean(body.building),
    street: clean(body.street),
    area: clean(body.area),
    pincode: body.pincode ?? null,
    point: body.point ?? null,
  };
}

function toPrice(body: Static<typeof PodPriceBody>, index: number, before: PodPrice | undefined): PodPrice {
  const info = productOf(body.product);
  const at = `body/prices/${index}`;
  const extras = new Map<string, PodPrice["extras"][number]>();
  for (const [i, extra] of (body.extras ?? []).entries()) {
    const values = info.options[extra.option as keyof typeof info.options];
    if (!values) throw invalid(`${at}/extras/${i}/option`, `${info.label} has no ${extra.option} option.`);
    if (!values.includes(extra.value)) throw invalid(`${at}/extras/${i}/value`, `${extra.value} is not a ${extra.option} for ${info.label}.`);
    extras.set(`${extra.option}\u0000${extra.value}`, extra);
  }
  // Apps from before this don't send it, so what the shop chose stays.
  const offered = body.offered ?? before?.offered;
  const unitGrams = body.unitGrams === undefined ? before?.unitGrams : body.unitGrams;
  for (const [i, { option, values }] of (body.offered ?? []).entries()) {
    const all = info.options[option as keyof typeof info.options];
    if (!all) throw invalid(`${at}/offered/${i}/option`, `${info.label} has no ${option} option.`);
    const wrong = values.find((v) => !all.includes(v));
    if (wrong) throw invalid(`${at}/offered/${i}/values`, `${wrong} is not a ${option} for ${info.label}.`);
    if (!values.length && (option === "size" || option === "paperSize")) throw invalid(`${at}/offered/${i}/values`, "Offer at least one size.");
  }
  const tiers = new Map<number, PodPrice["tiers"][number]>();
  for (const tier of body.tiers ?? []) tiers.set(tier.from, tier);
  const perPage = info.pricing === "per_page";
  return {
    product: body.product,
    model: info.pricing,
    minQuantity: Math.max(body.minQuantity ?? info.minQuantity, 1),
    turnaroundDays: body.turnaroundDays ?? null,
    basePrice: perPage ? null : (body.basePrice ?? null),
    bw: perPage ? (body.bw ?? null) : null,
    color: perPage ? (body.color ?? null) : null,
    extras: [...extras.values()],
    ...(offered && { offered }),
    ...(unitGrams && { unitGrams }),
    tiers: [...tiers.values()].sort((a, b) => a.from - b.from),
  };
}

/** Applies a partial setup. Prices are kept only for products still offered. */
export function nextPod(current: PodSetup | null, body: Static<typeof PodSetupBody>): PodSetup {
  const pod = { ...(current ?? emptyPod()) };
  if (body.products !== undefined) pod.products = [...new Set(body.products)];
  if (body.serveAll !== undefined) pod.serveAll = body.serveAll;
  if (body.pickup !== undefined) pod.pickup = body.pickup;
  if (body.ownDelivery !== undefined) pod.ownDelivery = body.ownDelivery;
  if (body.cities !== undefined) pod.cities = [...new Set(body.cities.map((c) => c.trim().toLowerCase()).filter(Boolean))];
  if (body.turnaroundDays !== undefined) pod.turnaroundDays = body.turnaroundDays;
  if (body.minOrder !== undefined) pod.minOrder = body.minOrder;
  if (body.notes !== undefined) pod.notes = clean(body.notes);
  if (body.deliveryFee !== undefined) pod.deliveryFee = { ...body.deliveryFee };
  if (body.prices !== undefined) {
    const sent = body.prices.map((price, i) => {
      if (!pod.products.includes(price.product)) throw invalid(`body/prices/${i}/product`, `Add ${productOf(price.product).label} to your products first.`);
      return toPrice(price, i, pod.prices.find((p) => p.product === price.product));
    });
    const replaced = new Set<PodProduct>(sent.map((p) => p.product));
    pod.prices = [...pod.prices.filter((p) => !replaced.has(p.product)), ...sent];
  }
  pod.prices = pod.prices.filter((p) => pod.products.includes(p.product));
  return pod;
}

/** Which modules are live, read once for a list of businesses. */
export async function liveModules(db: Database): Promise<Set<string>> {
  const docs = await db.moduleSettings.find({ live: true }, { projection: { module: 1 } }).toArray();
  return new Set(docs.map((d) => d.module));
}

/** Which modules need a GSTIN to publish. */
export async function gstinModules(db: Database): Promise<Set<string>> {
  const docs = await db.moduleSettings.find({ gstinRequired: true }, { projection: { module: 1 } }).toArray();
  return new Set(docs.map((d) => d.module));
}

export const photoKeys = (photo: BusinessPhoto) => [photo.key, ...(photo.smaller ?? []).map((s) => s.key)];

export function payoutMethodView(doc: PayoutMethodDoc): PayoutMethod {
  const label =
    doc.kind === "bank" ? `${doc.bank?.bankName ?? "Bank"} ••${doc.bank?.last4 ?? ""}` : (doc.upi?.vpa ?? "UPI");
  return {
    kind: doc.kind,
    label,
    holderName: doc.holderName,
    ifsc: doc.bank?.ifsc ?? null,
    verifiedAt: doc.verifiedAt.toISOString(),
  };
}

export const ownedBy = (id: ObjectId, ownerId: ObjectId) => ({ _id: id, ownerId });
