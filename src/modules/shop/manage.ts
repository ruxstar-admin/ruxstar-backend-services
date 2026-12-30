import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessDoc, BusinessPhoto, Database, ShopModule, ShopProductDoc, ShopSetup } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { findPage } from "../../platform/pagination.js";
import { deliveryRules } from "../delivery/rates.js";
import { rupees } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { Done } from "../social/contracts.js";
import { toPostPhoto } from "../social/photos.js";
import { ownedBy, photoKeys, requireVendor } from "../vendor/businesses.js";
import { IdParams, MAX_PHOTOS, PhotoParams, ProductBody, ShopSetupBody, ShopSetupOne, UpdateProductBody, VendorProductList, VendorProductOne, VendorProductsQuery, type VendorProduct } from "./contracts.js";
import { createProduct, editProduct } from "./products.js";
import { emptyShop, lowStockOf, ofModule, say, shopSettings } from "./rules.js";
import { photosOf, vendorProduct } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const invalid = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);

type Who = { actor: ReturnType<typeof actorOf>; ip: string };

/** What a module's own setup and product routes use. */
export interface ManageTools {
  db: () => Database;
  who: (request: FastifyRequest) => Who;
  /** The caller's business of this module. */
  business: (request: FastifyRequest, id: string | ObjectId) => Promise<WithId<BusinessDoc>>;
  /** The caller's product of this module, with its business; refused when it can't be changed. */
  owned: (request: FastifyRequest, id: string, options?: { editing?: boolean }) => Promise<{ p: WithId<ShopProductDoc>; shop: WithId<BusinessDoc> }>;
  view: (p: ShopProductDoc, shop: BusinessDoc) => Promise<VendorProduct>;
}

/** Checks the delivery fee asked for against the most Ruxstar allows. */
export async function checkFee(db: Database, fee: ShopSetup["deliveryFee"]) {
  const max = (await deliveryRules(db)).shopFeeMax;
  for (const part of ["base", "perKm"] as const) {
    if (fee[part] > max[part]) throw invalid(`body/deliveryFee/${part}`, `Ruxstar allows up to ${rupees(max[part])}${part === "perKm" ? " a km" : ""}.`);
  }
}

/** The setup a body asks for, over what the store has. */
export function nextSetup(before: ShopSetup, body: Partial<Omit<ShopSetup, "deliveryFee">> & { deliveryFee?: ShopSetup["deliveryFee"] | undefined }): ShopSetup {
  const own = body.ownDelivery ?? before.ownDelivery;
  const low = body.lowStockAt ?? before.lowStockAt;
  const next: ShopSetup = {
    delivery: body.delivery ?? before.delivery,
    pickup: body.pickup ?? before.pickup,
    ...(own === undefined ? {} : { ownDelivery: own }),
    radiusKm: body.radiusKm !== undefined ? body.radiusKm : before.radiusKm,
    deliveryFee: body.deliveryFee ? { ...body.deliveryFee } : before.deliveryFee,
    minOrder: body.minOrder ?? before.minOrder,
    returns: body.returns ?? before.returns,
    notes: body.notes !== undefined ? body.notes?.trim() || null : before.notes,
    ...(low === undefined ? {} : { lowStockAt: low }),
  };
  if (!next.delivery && !next.pickup) throw invalid("body", "Offer delivery, pickup or both.");
  return next;
}

/**
 * A store's delivery, pickup and returns, and its products. Only the owner sets the store up and adds photos; the desk can edit
 * products and stock. Grocery stores set up slots and add products with packs in `extend`; the rest is shared.
 */
export function shopManage(module: ShopModule, extend?: (app: Parameters<FastifyPluginAsyncTypebox>[0], tools: ManageTools) => Promise<void>): FastifyPluginAsyncTypebox {
  const t = (text: string) => say(module, text);
  return async (app) => {
    const db = () => requireDatabase(app.db);
    const who = (request: FastifyRequest) => ({ actor: actorOf(request), ip: request.ip });

    async function business(request: FastifyRequest, id: string | ObjectId): Promise<WithId<BusinessDoc>> {
      const doc = await db().businesses.findOne(ownedBy(new ObjectId(id), request.auth!.userId));
      if (!doc) throw new AppError("NOT_FOUND", "Business not found.");
      if (doc.module !== module) throw new AppError("CONFLICT", module === "grocery" ? "Grocery products are for grocery store businesses." : "Products are for local shop businesses.");
      return doc;
    }
    async function owned(request: FastifyRequest, id: string, { editing = true } = {}) {
      const p = await db().shopProducts.findOne({ _id: new ObjectId(id), vendorId: request.auth!.userId, ...ofModule(module) });
      if (!p) throw new AppError("NOT_FOUND", "Product not found.");
      const shop = (await db().businesses.findOne({ _id: p.businessId }))!;
      if (editing) {
        if (shop.suspension) throw new AppError("BUSINESS_SUSPENDED");
        if (p.status === "removed") throw new AppError("CONFLICT", "Ruxstar took this product down, so it can't be changed.");
      }
      return { p, shop };
    }
    const view = async (p: ShopProductDoc, shop: BusinessDoc) => vendorProduct(p, shop, await shopSettings(db(), module));
    if (extend) await extend(app, { db, who, business, owned, view });

    if (module === "shop") {
      const setupOf = async (doc: BusinessDoc) => ({ ...(doc.shop ?? emptyShop()), ownDelivery: doc.shop?.ownDelivery ?? true, lowStockAt: lowStockOf(doc), returnDays: (await shopSettings(db())).returnDays });

      app.get(
        "/businesses/:id/shop",
        {
          preHandler: requireVendor,
          schema: {
            tags: ["vendor"],
            summary: "A local shop's delivery, pickup, delivery fee, smallest order and return policy",
            params: IdParams,
            response: { 200: ShopSetupOne, ...Errors },
            security,
          },
        },
        async (request) => ok(request, await setupOf(await business(request, request.params.id))),
      );

      app.put(
        "/businesses/:id/shop",
        {
          preHandler: requireVendor,
          config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
          schema: {
            tags: ["vendor"],
            summary: "Set delivery or pickup, how far and for how much you deliver, the smallest order, and returns",
            description:
              "Changes what's sent. Delivery is in your city only, by your team, Ruxstar partners or yourself; `radiusKm` limits it by road km. " +
              "The delivery fee is up to Ruxstar's most (see GET /v1/vendor/catalog). Returns on means within Ruxstar's return days (`returnDays`), off is \"No returns\"; " +
              "orders keep the policy they were placed with.",
            params: IdParams,
            body: ShopSetupBody,
            response: { 200: ShopSetupOne, ...Errors },
            security,
          },
        },
        async (request) => {
          const doc = await business(request, request.params.id);
          if (doc.suspension) throw new AppError("BUSINESS_SUSPENDED");
          const before = doc.shop ?? emptyShop();
          const next = nextSetup(before, request.body);
          if (request.body.deliveryFee) await checkFee(db(), request.body.deliveryFee);
          const diff = diffOf(before, next);
          if (Object.keys(diff).length) {
            await db().businesses.updateOne({ _id: doc._id }, { $set: { shop: next, updatedAt: new Date() } });
            await writeAudit(db(), { actor: actorOf(request), scope: { module: "shop", businessId: doc._id }, action: "shop.setup", target: { type: "business", id: doc._id }, diff, ip: request.ip });
          }
          return ok(request, await setupOf({ ...doc, shop: next }));
        },
      );
    }

    app.get(
      "/businesses/:id/products",
      {
        preHandler: requireVendor,
        schema: {
          tags: ["vendor"],
          summary: t("A local shop's products, newest first, with every variant's price and stock"),
          params: IdParams,
          querystring: VendorProductsQuery,
          response: { 200: VendorProductList, ...Errors },
          security,
        },
      },
      async (request) => {
        const shop = await business(request, request.params.id);
        const q = request.query;
        const filter: Filter<ShopProductDoc> = { businessId: shop._id };
        if (q.status) filter.status = q.status;
        if (q.q?.trim()) filter.title = { $regex: escapeRegex(q.q.trim()), $options: "i" };
        if (q.lowStock !== undefined) filter["variants.stock"] = { $lte: q.lowStock };
        if (q.stock) filter.variants = { $elemMatch: { stock: q.stock === "out" ? { $lte: 0 } : { $gt: 0, $lte: lowStockOf(shop) } } };
        const { items, nextCursor } = await findPage(db().shopProducts, { filter, sortField: "createdAt", cursor: q.cursor, limit: q.limit });
        const settings = await shopSettings(db(), module);
        return page(
          request,
          items.map((p) => vendorProduct(p, shop, settings)),
          nextCursor,
        );
      },
    );

    if (module === "shop") {
      app.post(
        "/businesses/:id/products",
        {
          preHandler: [requireVendor, idempotent],
          config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
          schema: {
            tags: ["vendor"],
            summary: "Add a product with its variant table",
            description:
              "Up to the rules' `maxOptions` options (such as Size and Colour) and one variant row per combination you sell, each with its price, MRP, stock and SKU. " +
              "Without options, one row. Live as soon as it's saved unless `status` is hidden; add its photo next. " +
              "Words on Ruxstar's banned list are refused, saying which.",
            params: IdParams,
            body: ProductBody,
            response: { 201: VendorProductOne, ...Errors },
            security,
          },
        },
        async (request, reply) => {
          const shop = await business(request, request.params.id);
          if (shop.suspension) throw new AppError("BUSINESS_SUSPENDED");
          if (!(await isModuleLive(db(), "shop"))) throw new AppError("MODULE_OFF");
          const doc = await createProduct(db(), shop, request.body, who(request));
          return reply.status(201).send(ok(request, await view(doc, shop)));
        },
      );
    }

    app.get(
      "/products/:id",
      {
        preHandler: requireVendor,
        schema: { tags: ["vendor"], summary: "One of your products", params: IdParams, response: { 200: VendorProductOne, ...Errors }, security },
      },
      async (request) => {
        const { p, shop } = await owned(request, request.params.id, { editing: false });
        return ok(request, await view(p, shop));
      },
    );

    if (module === "shop") {
      app.patch(
        "/products/:id",
        {
          preHandler: requireVendor,
          config: { rateLimit: { max: 240, timeWindow: 60 * 60_000 } },
          schema: {
            tags: ["vendor"],
            summary: "Change a product: words, options and the variant table, tax, or take it off sale",
            description: "Sending `variants` replaces the table, stock included; if an order took stock since you loaded it, you're asked to refresh. Variants keep their ids by their values.",
            params: IdParams,
            body: UpdateProductBody,
            response: { 200: VendorProductOne, ...Errors },
            security,
          },
        },
        async (request) => {
          const { p, shop } = await owned(request, request.params.id);
          return ok(request, await view(await editProduct(db(), p, request.body, who(request)), shop));
        },
      );
    }

    app.delete(
      "/products/:id",
      {
        preHandler: requireVendor,
        schema: {
          tags: ["vendor"],
          summary: "Delete a product",
          description: "Orders keep what was bought. To stop selling it for a while, set `status` to hidden instead.",
          params: IdParams,
          response: { 200: Done, ...Errors },
          security,
        },
      },
      async (request) => {
        const { p } = await owned(request, request.params.id);
        await db().shopProducts.deleteOne({ _id: p._id });
        await Promise.all(photosOf(p).flatMap(photoKeys).map((key) => app.media.remove(key)));
        await writeAudit(db(), {
          actor: actorOf(request),
          scope: { module, businessId: p.businessId },
          action: "shop_product.delete",
          target: { type: "shop_product", id: p._id },
          diff: { title: { from: p.title, to: null } },
          ip: request.ip,
        });
        return ok(request, { done: true as const });
      },
    );

    /** Keeps an uploaded image and its smaller copies. */
    async function savePhoto(productId: ObjectId, body: unknown): Promise<BusinessPhoto> {
      if (!Buffer.isBuffer(body) || body.length === 0) throw new AppError("PHOTO_INVALID");
      const { full, smaller } = await toPostPhoto(body);
      const id = randomUUID();
      const base = `shop-media/${app.config.env}/${productId.toHexString()}/${id}`;
      const save = async (file: typeof full, suffix: string) => {
        const key = `${base}${suffix}.webp`;
        return { key, url: await app.media.save(key, file.data), width: file.width, height: file.height };
      };
      const [saved, ...copies] = await Promise.all([save(full, ""), ...smaller.map((file) => save(file, `-${file.width}w`))]);
      return { id, ...saved!, smaller: copies };
    }

    app.post(
      "/products/:id/photos",
      {
        preHandler: requireVendor,
        config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
        schema: {
          tags: ["vendor"],
          summary: "Add a photo of the product",
          description: `Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. Up to ${MAX_PHOTOS} photos; the first is the main one.`,
          consumes: ["image/jpeg", "image/png", "image/webp"],
          params: IdParams,
          response: { 200: VendorProductOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const { p, shop } = await owned(request, request.params.id);
        const full = () => new AppError("CONFLICT", `A product can have up to ${MAX_PHOTOS} photos. Remove one first.`);
        if (photosOf(p).length >= MAX_PHOTOS) throw full();
        const photo = await savePhoto(p._id, request.body);
        const now = new Date();
        const live = { _id: p._id, status: { $ne: "removed" as const } };
        const after =
          (await db().shopProducts.findOneAndUpdate({ ...live, photo: null }, { $set: { photo, updatedAt: now } }, { returnDocument: "after" })) ??
          (await db().shopProducts.findOneAndUpdate(
            { ...live, [`morePhotos.${MAX_PHOTOS - 2}`]: { $exists: false } },
            { $push: { morePhotos: photo }, $set: { updatedAt: now } },
            { returnDocument: "after" },
          ));
        if (!after) {
          await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
          throw full();
        }
        return ok(request, await view(after, shop));
      },
    );

    app.put(
      "/products/:id/photos/:photoId/main",
      {
        preHandler: requireVendor,
        schema: { tags: ["vendor"], summary: "Make a photo the product's main one", params: PhotoParams, response: { 200: VendorProductOne, ...Errors }, security },
      },
      async (request) => {
        const { p, shop } = await owned(request, request.params.id);
        const all = photosOf(p);
        const main = all.find((x) => x.id === request.params.photoId);
        if (!main) throw new AppError("NOT_FOUND", "This photo isn't on the product any more.");
        return ok(request, await view(await setPhotos(p, [main, ...all.filter((x) => x !== main)]), shop));
      },
    );

    app.delete(
      "/products/:id/photos/:photoId",
      {
        preHandler: requireVendor,
        schema: { tags: ["vendor"], summary: "Remove one of the product's photos", params: PhotoParams, response: { 200: VendorProductOne, ...Errors }, security },
      },
      async (request) => {
        const { p, shop } = await owned(request, request.params.id);
        const all = photosOf(p);
        const gone = all.find((x) => x.id === request.params.photoId);
        if (!gone) throw new AppError("NOT_FOUND", "This photo isn't on the product any more.");
        const after = await setPhotos(p, all.filter((x) => x !== gone));
        await Promise.all(photoKeys(gone).map((key) => app.media.remove(key)));
        return ok(request, await view(after, shop));
      },
    );

    /** Saves the photos in this order, unless they changed meanwhile. */
    async function setPhotos(p: WithId<ShopProductDoc>, photos: BusinessPhoto[]): Promise<WithId<ShopProductDoc>> {
      const after = await db().shopProducts.findOneAndUpdate(
        { _id: p._id, photo: p.photo, morePhotos: p.morePhotos ?? { $exists: false } },
        { $set: { photo: photos[0] ?? null, morePhotos: photos.slice(1), updatedAt: new Date() } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT", "The photos just changed. Refresh and try again.");
      return after;
    }

    app.put(
      "/products/:id/photo",
      {
        preHandler: requireVendor,
        config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
        schema: {
          tags: ["vendor"],
          summary: "Set the product's photo",
          description: "Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. One photo per product; a new one replaces it.",
          consumes: ["image/jpeg", "image/png", "image/webp"],
          params: IdParams,
          response: { 200: VendorProductOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const { p, shop } = await owned(request, request.params.id);
        const photo = await savePhoto(p._id, request.body);
        const after = await db().shopProducts.findOneAndUpdate({ _id: p._id, status: { $ne: "removed" } }, { $set: { photo, updatedAt: new Date() } }, { returnDocument: "after" });
        if (!after) {
          await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
          throw new AppError("CONFLICT", "Ruxstar took this product down, so it can't be changed.");
        }
        if (p.photo) await Promise.all(photoKeys(p.photo).map((key) => app.media.remove(key)));
        return ok(request, await view(after, shop));
      },
    );

    app.delete(
      "/products/:id/photo",
      {
        preHandler: requireVendor,
        schema: { tags: ["vendor"], summary: "Remove the product's photo", params: IdParams, response: { 200: VendorProductOne, ...Errors }, security },
      },
      async (request) => {
        const { p, shop } = await owned(request, request.params.id);
        if (!p.photo) throw new AppError("NOT_FOUND", "This product has no photo.");
        const after = await setPhotos(p, p.morePhotos ?? []);
        await Promise.all(photoKeys(p.photo).map((key) => app.media.remove(key)));
        return ok(request, await view(after, shop));
      },
    );
  };
}

export default shopManage("shop");
