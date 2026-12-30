import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { publicCache, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { findPage } from "../../platform/pagination.js";
import { roadKm, undeliverable } from "../delivery/rates.js";
import { ratingOf } from "../reviews/reviews.js";
import { payoutRules } from "../vendor/payouts.js";
import { NearestOne, NearestQuery, ShopList, ShopOne, ShopParams, ShopsQuery, TermsOne } from "./contracts.js";
import { ACCEPT_WINDOW_MS, chargesOf, FILES_KEPT_MS, HOLD_MS, SHOP_FILES_MS } from "./orders.js";
import design from "./design-routes.js";
import orders from "./order-routes.js";
import problems from "./problem-routes.js";
import reviews from "./review-routes.js";
import { escapeRegex, nearFirst, shopCard, shopSearch, shopView, visibleShops } from "./shops.js";

const signedInOrNot: Record<string, string[]>[] = [{}, { bearer: [] }, { cookie: [] }];
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** What customers are told a bank can take to show a refund. */
const REFUND_DAYS = 7;
/** How far away a shop Ruxstar picks can be. */
const NEAREST_KM = 30;
/** A square a little wider than that, so only nearby shops are read. */
const NEAR_DEGREES = 0.3;

/** Print on demand for customers: shops to order from, and their own orders. Shops are businesses in the pod module. */
const pod: FastifyPluginAsyncTypebox = async (app) => {
  await app.register(orders);
  await app.register(design);
  await app.register(problems);
  await app.register(reviews);
  const db = () => requireDatabase(app.db);

  app.get(
    "/shops",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["pod"],
        summary: "Print shops customers can order from, newest first",
        description:
          "No sign-in needed. Live shops that are not on hold. In each page, shops in your city (from your profile, when signed in) come first, then open ones. Empty while Ruxstar has print on demand switched off.",
        querystring: ShopsQuery,
        response: { 200: ShopList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      if (!(await isModuleLive(db(), "pod"))) return page(request, [], null);
      const { city, product, q, cursor, limit } = request.query;
      const filters: Filter<BusinessDoc>[] = [visibleShops];
      if (city) {
        const name = city.trim();
        filters.push({
          $or: [
            { "pod.serveAll": true },
            { "pod.cities": name.toLowerCase() },
            { "location.city": { $regex: `^${escapeRegex(name)}$`, $options: "i" } },
          ],
        });
      }
      if (product) {
        filters.push({
          "pod.products": product,
          "pod.prices": { $elemMatch: { product, $or: [{ basePrice: { $gt: 0 } }, { bw: { $gt: 0 } }, { color: { $gt: 0 } }] } },
        });
      }
      if (q?.trim()) filters.push(shopSearch(q));
      const [{ items, nextCursor }, me] = await Promise.all([
        findPage(db().businesses, {
          filter: filters.length === 1 ? visibleShops : { $and: filters },
          sortField: "publishedAt",
          cursor,
          limit,
        }),
        request.auth ? db().users.findOne({ _id: request.auth.userId }, { projection: { home: 1 } }) : null,
      ]);
      return page(request, items.map(shopCard).sort(nearFirst(me?.home?.city)), nextCursor);
    },
  );

  app.get(
    "/shops/nearest",
    {
      preHandler: signedInIfPossible,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        tags: ["pod"],
        summary: "The nearest open print shop that makes a product",
        description:
          "For a customer who lets Ruxstar pick. No sign-in needed. Open shops within 30 km that can deliver now or offer pickup; at the same " +
          "distance the better rated one. Never your own shop. Whether it reaches an address is still checked when ordering.",
        querystring: NearestQuery,
        response: { 200: NearestOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      if (!(await isModuleLive(db(), "pod"))) return ok(request, null);
      const { product, lat, lng } = request.query;
      const wide = NEAR_DEGREES / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
      const found = await db()
        .businesses.find({
          ...visibleShops,
          open: true,
          "pod.products": product,
          "location.point.lat": { $gte: lat - NEAR_DEGREES, $lte: lat + NEAR_DEGREES },
          "location.point.lng": { $gte: lng - wide, $lte: lng + wide },
          ...(request.auth ? { ownerId: { $ne: request.auth.userId } } : {}),
        })
        .toArray();
      const near = found
        .map((doc) => ({ doc, shop: shopCard(doc), km: roadKm(doc.location?.point, { lat, lng }) ?? Infinity }))
        .filter((s) => s.km <= NEAREST_KM && s.shop.products.includes(product))
        .sort((a, b) => a.km - b.km || (ratingOf(b.doc).average ?? 0) - (ratingOf(a.doc).average ?? 0) || a.shop.id.localeCompare(b.shop.id));
      for (const { doc, shop, km } of near) {
        const pickup = Boolean(doc.pod?.pickup);
        const blocked = await undeliverable(db(), { name: doc.name, ownDelivery: doc.pod?.ownDelivery ?? true, pickup, pincode: doc.location?.pincode }, "partners", undefined, app.couriers);
        if (pickup || !blocked) return ok(request, { shop, km });
      }
      return ok(request, null);
    },
  );

  app.get(
    "/shops/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["pod"],
        summary: "One print shop: photos, products and prices",
        description: "No sign-in needed.",
        params: ShopParams,
        response: { 200: ShopOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      const doc = await db().businesses.findOne({ ...visibleShops, _id: new ObjectId(request.params.id) });
      if (!doc || !(await isModuleLive(db(), "pod"))) throw new AppError("NOT_FOUND", "This shop is not on Ruxstar right now.");
      return ok(request, { ...shopView(doc), yours: !!request.auth && doc.ownerId.equals(request.auth.userId) });
    },
  );

  app.get(
    "/terms",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["pod"],
        summary: "Payment conditions for print orders and print shops",
        description:
          "No sign-in needed. What customers see before paying and vendors before opening a shop. The commission and fees are Ruxstar's current settings.",
        response: { 200: TermsOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      const [charges, payouts] = await Promise.all([chargesOf(db()), payoutRules(db())]);
      return ok(request, {
        commissionBps: charges.commissionBps,
        platformFee: charges.platformFee,
        acceptHours: ACCEPT_WINDOW_MS / HOUR_MS,
        reportHours: HOLD_MS / HOUR_MS,
        filesDays: FILES_KEPT_MS / DAY_MS,
        shopFilesHours: SHOP_FILES_MS / HOUR_MS,
        refundDays: REFUND_DAYS,
        payoutFee: payouts.fee,
        minPayout: payouts.minimum,
      });
    },
  );
};

export default pod;
