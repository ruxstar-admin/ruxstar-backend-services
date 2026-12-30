import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import type { BusinessDoc, GrocerySetup, GrocerySlot, ShopProductDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { requireVendor } from "../vendor/businesses.js";
import { IdParams, VendorProductOne } from "../shop/contracts.js";
import type { DeskTools } from "../shop/desk.js";
import { checkFee, nextSetup, shopManage } from "../shop/manage.js";
import { createProduct, editProduct, type ProductInput } from "../shop/products.js";
import { emptyGrocery, emptyShop, lowStockOf, GROCERY_CATEGORIES, packLabel, shopSettings } from "../shop/rules.js";
import { vendorProduct } from "../shop/views.js";
import { minutesOf } from "../turf/slots.js";
import { GroceryProductBody, GrocerySetupBody, GrocerySetupOne, GroceryUpdateProductBody } from "./contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const invalid = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Every grocery product's one option: the pack sizes. */
export const PACK = "Pack";

type GroceryBody = Static<typeof GroceryProductBody>;

function checkCategory(category: string) {
  if (!GROCERY_CATEGORIES.some((c) => c.key === category)) throw invalid("body/category", "Pick one of the grocery categories.");
}

/** A grocery product as the shop engine keeps it: one option, Pack, with a variant for each pack size. */
export function groceryInput(body: GroceryBody): ProductInput {
  checkCategory(body.category);
  return {
    title: body.title,
    description: body.description,
    ...packsOf(body.packs),
    hsn: body.hsn,
    gstRateBps: body.gstRateBps,
    status: body.status,
    grocery: { category: body.category, perishable: body.perishable },
    diet: body.diet,
    ingredients: body.ingredients,
    specs: body.specs,
    disclaimer: body.disclaimer,
    unit: body.unit,
    noReturns: body.noReturns,
  };
}

function packsOf(packs: GroceryBody["packs"]): Pick<ProductInput, "options" | "variants"> {
  const labels = packs.map((p) => packLabel(p));
  return {
    options: [{ name: PACK, values: labels }],
    variants: packs.map((p, i) => ({ values: [labels[i]!], price: p.price, mrp: p.mrp, stock: p.stock, sku: p.sku, pack: { quantity: p.quantity, unit: p.unit } })),
  };
}

/** What an edit changes, as the shop engine takes it. */
export function groceryEdit(before: ShopProductDoc, body: Partial<GroceryBody>): Partial<ProductInput> {
  if (body.category !== undefined) checkCategory(body.category);
  const was = before.grocery ?? { category: "other", perishable: false };
  const { packs, category, perishable, ...rest } = body;
  return {
    ...rest,
    ...(packs ? packsOf(packs) : {}),
    ...(category !== undefined || perishable !== undefined ? { grocery: { category: category ?? was.category, perishable: perishable ?? was.perishable } } : {}),
  };
}

type SlotInput = NonNullable<Static<typeof GrocerySetupBody>["slots"]>[number];

/** A store's week of slots: each with an id (kept when sent), a length, and none overlapping on its day. */
export function shapeSlots(input: SlotInput[], before: GrocerySlot[], maxSlots: number): GrocerySlot[] {
  if (input.length > maxSlots) throw invalid("body/slots", `A store can have up to ${maxSlots} delivery slots in its week.`);
  const ids = new Set<string>();
  const slots = input.map((s, i): GrocerySlot => {
    if (s.start === s.end) throw invalid(`body/slots/${i}/end`, "A slot ends after it starts.");
    if (s.id !== undefined && !before.some((b) => b.id === s.id)) throw invalid(`body/slots/${i}/id`, "This slot isn't on the store. Leave the id out for a new one.");
    const id = s.id ?? `s${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    if (ids.has(id)) throw invalid(`body/slots/${i}/id`, "This slot is in the list twice.");
    ids.add(id);
    return { id, day: s.day, start: s.start, end: s.end, capacity: s.capacity };
  });
  const span = (s: GrocerySlot): [number, number] => {
    const from = minutesOf(s.start);
    const to = minutesOf(s.end);
    return [from, to > from ? to : to + 24 * 60];
  };
  slots.forEach((s, i) => {
    const [a0, a1] = span(s);
    const clash = slots.findIndex((o, k) => k !== i && o.day === s.day && span(o)[0] < a1 && a0 < span(o)[1]);
    if (clash !== -1) throw invalid(`body/slots/${i}`, `Two ${DAYS[s.day]} slots overlap: ${s.start}–${s.end} and ${slots[clash]!.start}–${slots[clash]!.end}.`);
  });
  return slots.sort((a, b) => a.day - b.day || a.start.localeCompare(b.start));
}

/** A grocery store's delivery, pickup, slots and returns, and its products with their packs. The rest is the shop engine's. */
export default shopManage("grocery", async (app, { db, business, owned, view, who }) => {
  const setupOf = async (doc: BusinessDoc) => ({
    ...(doc.shop ?? emptyShop()),
    ownDelivery: doc.shop?.ownDelivery ?? true,
    lowStockAt: lowStockOf(doc),
    returnDays: (await shopSettings(db(), "grocery")).returnDays,
    ...(doc.grocery ?? emptyGrocery()),
  });

  app.get(
    "/businesses/:id/grocery",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "A grocery store's delivery, pickup, delivery slots, ASAP, smallest order and return policy",
        params: IdParams,
        response: { 200: GrocerySetupOne, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await setupOf(await business(request, request.params.id))),
  );

  app.put(
    "/businesses/:id/grocery",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["vendor"],
        summary: "Set delivery and its slots, ASAP, pickup, the delivery fee, the smallest order, and returns",
        description:
          "Changes what's sent. `slots` is the whole week: each a window on one day with how many orders it takes; customers pick one for today and the next days " +
          "(the rules' `slotDays`) until `cutoffMinutes` before it starts. Keep a slot's id to keep its orders' places; removing a slot doesn't cancel orders in it. " +
          "ASAP orders come in while the store is open and within `hours`. `minOrder` is the smallest order's items. Returns on means non-perishables within " +
          "Ruxstar's return days; perishables are never returnable.",
        params: IdParams,
        body: GrocerySetupBody,
        response: { 200: GrocerySetupOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const doc = await business(request, request.params.id);
      if (doc.suspension) throw new AppError("BUSINESS_SUSPENDED");
      const { slots, cutoffMinutes, asap, hours, ...shopBody } = request.body;
      const before = doc.shop ?? emptyShop();
      const next = Object.keys(shopBody).length ? nextSetup(before, shopBody) : before;
      if (shopBody.deliveryFee) await checkFee(db(), shopBody.deliveryFee);
      const was = doc.grocery ?? emptyGrocery();
      const settings = await shopSettings(db(), "grocery");
      const grocery: GrocerySetup = {
        slots: slots ? shapeSlots(slots, was.slots, settings.maxSlots) : was.slots,
        cutoffMinutes: cutoffMinutes ?? was.cutoffMinutes,
        asap: asap ?? was.asap,
        hours: hours ? { from: hours.from, to: hours.to } : was.hours,
      };
      if (grocery.hours.from === grocery.hours.to) throw invalid("body/hours", "ASAP hours end after they start.");
      const diff = { ...diffOf(before, next), ...diffOf(was, grocery) };
      if (Object.keys(diff).length) {
        await db().businesses.updateOne({ _id: doc._id }, { $set: { shop: next, grocery, updatedAt: new Date() } });
        await writeAudit(db(), { actor: actorOf(request), scope: { module: "grocery", businessId: doc._id }, action: "grocery.setup", target: { type: "business", id: doc._id }, diff, ip: request.ip });
      }
      return ok(request, await setupOf({ ...doc, shop: next, grocery }));
    },
  );

  app.post(
    "/businesses/:id/products",
    {
      preHandler: [requireVendor, idempotent],
      config: { rateLimit: { max: 240, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["vendor"],
        summary: "Add a grocery product with its packs",
        description:
          "Each pack is a fixed size (500 g, 1 kg, 1 L, a pack of 6) with its own price, MRP, stock and SKU; up to the rules' `maxPacks`. " +
          "The category sets its HSN and GST rate on invoices unless `hsn` or `gstRateBps` say otherwise. Perishable products can't be returned. " +
          "Live as soon as it's saved unless `status` is hidden; add its photo next. Words on Ruxstar's banned list are refused, saying which.",
        params: IdParams,
        body: GroceryProductBody,
        response: { 201: VendorProductOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const shop = await business(request, request.params.id);
      if (shop.suspension) throw new AppError("BUSINESS_SUSPENDED");
      if (!(await isModuleLive(db(), "grocery"))) throw new AppError("MODULE_OFF");
      const doc = await createProduct(db(), shop, groceryInput(request.body), who(request));
      return reply.status(201).send(ok(request, await view(doc, shop)));
    },
  );

  app.patch(
    "/products/:id",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 240, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["vendor"],
        summary: "Change a grocery product: words, category, perishable, packs, tax, or take it off sale",
        description: "Sending `packs` replaces them, stock included; if an order took stock since you loaded it, you're asked to refresh. Packs keep their ids by their size.",
        params: IdParams,
        body: GroceryUpdateProductBody,
        response: { 200: VendorProductOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { p, shop } = await owned(request, request.params.id);
      return ok(request, await view(await editProduct(db(), p, groceryEdit(p, request.body), who(request)), shop));
    },
  );
});

/** The desk's own product edit: team members with grocery.products change products with their packs. */
export async function groceryDesk(app: Parameters<FastifyPluginAsyncTypebox>[0], { db, who, productAccess }: DeskTools) {
  app.patch(
    "/products/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["grocery"],
        summary: "Change a product: its words, category, perishable, packs, tax, or take it off sale",
        description: "Sending `packs` replaces them, stock included. The photo is the owner's, from /v1/vendor/grocery. Team members need grocery.products.",
        params: IdParams,
        body: GroceryUpdateProductBody,
        response: { 200: VendorProductOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { p, shop } = await productAccess(request, request.params.id, "grocery.products");
      const after = await editProduct(db(), p, groceryEdit(p, request.body), who(request));
      return ok(request, vendorProduct(after, shop, await shopSettings(db(), "grocery")));
    },
  );
}
