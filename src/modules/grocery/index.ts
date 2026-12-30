import { Errors } from "../../contracts/common.js";
import { publicCache, signedInIfPossible } from "../../platform/auth.js";
import { ok, page } from "../../platform/envelope.js";
import { IdParams } from "../shop/contracts.js";
import { shopRoutes } from "../shop/index.js";
import { GROCERY_CATEGORIES, shopSettings } from "../shop/rules.js";
import { GroceryCategoryList, GroceryRulesOne, SlotsOne, StartersOne } from "./contracts.js";
import { groceryDesk } from "./manage.js";
import { asapProblem, slotOptions } from "./slots.js";
import { INGREDIENTS, STARTERS } from "./starters.js";

const signedInOrNot: Record<string, string[]>[] = [{}, { bearer: [] }, { cookie: [] }];
const tags = ["grocery"];

/**
 * Grocery stores for customers, on the shop engine: stores and products by city and category, packs, delivery slots and ASAP,
 * ordering and paying, their orders, returns of non-perishables and reviews. The store's own work is under /desk.
 */
export default shopRoutes("grocery", {
  desk: groceryDesk,
  extend: async (app, { db, store }) => {
    app.get(
      "/rules",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: "Ruxstar's rules for grocery stores: return days, packs per product, slot days, when stores are paid, checkout time and fees",
          description: "No sign-in needed.",
          response: { 200: GroceryRulesOne, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        publicCache(request, reply);
        const s = await shopSettings(db(), "grocery");
        return ok(request, {
          returnDays: s.returnDays,
          releaseHours: s.releaseHours,
          holdMinutes: s.holdMinutes,
          acceptHours: s.acceptHours,
          maxProducts: s.maxProducts,
          maxPacks: s.maxVariants,
          maxLines: s.maxLines,
          maxQuantity: s.maxQuantity,
          slotDays: s.slotDays,
          maxSlots: s.maxSlots,
          commissionBps: s.commissionBps,
          platformFee: s.platformFee,
        });
      },
    );

    app.get(
      "/categories",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: "The grocery categories, for browsing and for filing products",
          description: "No sign-in needed. Filter products with /products?category={key}.",
          response: { 200: GroceryCategoryList, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        publicCache(request, reply);
        return page(
          request,
          GROCERY_CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
          null,
        );
      },
    );

    app.get(
      "/starters",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: "Ready-made lists of sweets, bakery items and groceries, to fill in a new product",
          description: "No sign-in needed. Local shops use it too. The seller checks the details and adds the price and stock.",
          response: { 200: StartersOne, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request, reply) => {
        publicCache(request, reply);
        return ok(request, { groups: STARTERS, ingredients: INGREDIENTS });
      },
    );

    app.get(
      "/:id/slots",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: "A store's delivery slots for today and the next days, with the places left, and whether ASAP works now",
          description: "No sign-in needed. A slot closes the store's cutoff before it starts; full ones are listed with `left` 0.",
          params: IdParams,
          response: { 200: SlotsOne, ...Errors },
          security: signedInOrNot,
        },
      },
      async (request) => {
        const doc = await store(request.params.id);
        const now = new Date();
        const settings = await shopSettings(db(), "grocery");
        const options = doc.shop?.delivery ? await slotOptions(db(), doc, settings.slotDays, now) : [];
        const whyNot = doc.shop?.delivery ? asapProblem(doc, now) : `${doc.name} doesn't deliver.`;
        return ok(request, {
          asap: { offered: Boolean(doc.shop?.delivery && doc.grocery?.asap), now: whyNot === null, whyNot },
          slots: options.map((o) => ({
            slotId: o.slot.id,
            date: o.date,
            start: o.slot.start,
            end: o.slot.end,
            startAt: o.startAt.toISOString(),
            endAt: o.endAt.toISOString(),
            closesAt: o.closesAt.toISOString(),
            left: o.left,
          })),
        });
      },
    );
  },
});
