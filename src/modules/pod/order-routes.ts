import { DeliveryRatingBody, rateDelivery } from "../delivery/feedback.js";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import type { CourierDesk } from "../../adapters/couriers.js";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type BusinessDoc, type Database, type PodOrderDoc, type PrintFileDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { assertNotPending } from "../payments/track.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { appliedView, checkCode, offersFor, withCoupon, type CouponContext } from "../coupons/coupons.js";
import { shopFeeOf, undeliverable } from "../delivery/rates.js";
import {
  CheckoutLink,
  CreateOrderBody,
  DesignAnswerBody,
  FileLink,
  OrderFileParams,
  OrderList,
  OrderOne,
  OrderParams,
  OrdersQuery,
  PayBody,
  PlacedOrder,
  PreviewParams,
  PreviewQuery,
  PRINT_FILE_MAX_BYTES,
  PrintFileHeaders,
  PrintFileOne,
  QuoteBody,
  QuoteOne,
} from "./contracts.js";
import {
  chargesOf,
  checkoutUrl,
  cleanName,
  collectAt,
  deliversTo,
  addressAsksLocation,
  dropPoint,
  fileKey,
  keptLandmark,
  requireDrop,
  fileLink,
  filesGone,
  filesFor,
  inspectFile,
  moveOrder,
  nextOrderNo,
  orderableShop,
  orderView,
  photoLinks,
  previewLink,
  priceOf,
  safeReturn,
  signingKey,
  sniff,
  syncPayment,
  withCourierFee,
  withRanges,
  checkCovers,
  countsOf,
  type PrintCounts,
} from "./orders.js";
import { agreedCourier, courierChoices, couriersFor } from "./courier-choice.js";
import { answerDesign, wantedDesign } from "./design-check.js";
import { applyDue, dueApplied } from "./order-rules.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const couponContext = (shop: BusinessDoc, customerId: ObjectId, items: number): CouponContext => ({
  module: "pod",
  shop: { id: shop._id, name: shop.name },
  customerId,
  items,
});
const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "application/octet-stream"];
const DAY_MS = 24 * 60 * 60_000;

/** A customer's print orders: upload files, see the price, pay, follow the order. */
/** Refuses an address nobody could deliver to, before anything is paid. */
async function reachable(db: Database, couriers: CourierDesk | null, shop: BusinessDoc, to: { city?: string | undefined; pincode?: string | undefined }) {
  const blocked = await undeliverable(db, { name: shop.name, ownDelivery: shop.pod?.ownDelivery ?? true, pickup: Boolean(shop.pod?.pickup), pincode: shop.location?.pincode }, "partners", to, couriers);
  if (blocked) throw new AppError("VALIDATION_FAILED", blocked, [{ path: "body/address", message: blocked }]);
}

const orders: FastifyPluginAsyncTypebox = async (app) => {
  app.addContentTypeParser(FILE_TYPES, { parseAs: "buffer", bodyLimit: PRINT_FILE_MAX_BYTES }, (_request, body, done) => done(null, body));
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  const mine = async (userId: ObjectId, id: string) => {
    const doc = await db().podOrders.findOne({ _id: new ObjectId(id), customerId: userId });
    if (!doc) throw new AppError("NOT_FOUND", "Order not found.");
    return doc;
  };

  app.post(
    "/files",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 40, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["pod"],
        summary: "Upload a file to print",
        description:
          "Send the file's bytes as the body with its Content-Type (PDF, JPEG or PNG, up to 25 MB) and its name in X-File-Name. " +
          "PDF pages are counted for pricing. Files only the shop you order from can open; ones not ordered within a day are deleted.",
        headers: PrintFileHeaders,
        response: { 201: PrintFileOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const data = request.body;
      if (!Buffer.isBuffer(data) || !data.length) throw new AppError("FILE_INVALID");
      const type = sniff(data);
      if (!type) throw new AppError("FILE_INVALID");
      const { pages, locked } = await inspectFile(data, type);
      const userId = request.auth!.userId;
      const id = new ObjectId();
      const doc: PrintFileDoc = {
        _id: id,
        userId,
        key: fileKey(userId, id, type),
        name: cleanName(request.headers["x-file-name"], type),
        contentType: type,
        bytes: data.length,
        pages,
        ...(locked && { locked }),
        orderId: null,
        createdAt: new Date(),
      };
      await app.printFiles.save(doc.key, data, type);
      await db().printFiles.insertOne(doc);

      const stale = await db()
        .printFiles.find({ userId, orderId: null, createdAt: { $lt: new Date(Date.now() - DAY_MS) } })
        .limit(50)
        .toArray();
      if (stale.length) {
        await Promise.all(stale.map((f) => app.printFiles.remove(f.key)));
        await db().printFiles.deleteMany({ _id: { $in: stale.map((f) => f._id) }, orderId: null });
      }

      reply.code(201);
      return ok(request, { id: id.toHexString(), name: doc.name, contentType: type, bytes: doc.bytes, pages, ...(locked && { locked }) });
    },
  );

  app.get(
    "/files/:fileId/preview",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["pod"],
        summary: "A link to a file you uploaded and haven't ordered yet",
        description: "Opens exactly what the shop would get: with `pages`, a PDF of only those pages.",
        params: PreviewParams,
        querystring: PreviewQuery,
        response: { 200: FileLink, ...Errors },
        security,
      },
    },
    async (request) => {
      const { fileId } = request.params;
      const files = await filesFor(db(), request.auth!.userId, [fileId]);
      const [file] = withRanges("documents", files, request.query.pages ? [{ fileId, pages: request.query.pages }] : []);
      return ok(request, previewLink(app, key, request, fileId, file!.pageRange ?? ""));
    },
  );

  app.post(
    "/quote",
    {
      // An app or page that sends a session still hears when it has ended, so it can renew it.
      preHandler: (request) => (request.headers.authorization ? requireAuth(request) : signedInIfPossible(request)),
      schema: {
        tags: ["pod"],
        summary: "What an order would cost, and the coupons that work on it",
        description:
          "The same checks and prices as placing it, so a quote that passes can be ordered. With `couponCode` the price has it taken off, " +
          "or `couponProblem` says why it can't be used. Without signing in it is an estimate: no files, coupons or address.",
        body: QuoteBody,
        response: { 200: QuoteOne, ...Errors },
        security: [{}, ...security],
      },
    },
    async (request) => {
      const userId = request.auth?.userId ?? null;
      const body = request.body;
      if (!userId && (body.fileIds.length || body.couponCode || body.address)) throw new AppError("UNAUTHENTICATED");
      const shop = await orderableShop(db(), body.shopId, userId);
      const files = withRanges(body.product, userId ? await filesFor(db(), userId, body.fileIds) : [], body.pageRanges);
      checkCovers(files, body.options);
      const counts: PrintCounts = files.length
        ? countsOf(files, body.colour)
        : {
            pages: body.pages ?? 0,
            colour: Math.min(body.pages ?? 0, body.colourCount ?? (body.colour === "color" ? (body.pages ?? 0) : 0)),
            covers: body.cover ? [body.cover] : [],
          };
      const pages = counts.pages;
      // Only a per-km fee needs the customer on the map before they order.
      if (body.method === "pickup") collectAt(shop);
      else if (body.address) await reachable(db(), app.couriers, shop, body.address);
      const byDistance = body.method !== "pickup" && shopFeeOf(shop).perKm > 0;
      const drop = byDistance ? await dropPoint(app, body.address) : null;
      const priced = priceOf(shop, body, counts, await chargesOf(db()), drop);
      const ranked =
        body.courier === undefined
          ? null
          : await couriersFor(db(), app.couriers, shop, { product: body.product, units: priced.price.units, pickup: body.method === "pickup" }, body.address);
      const couriers = ranked && courierChoices(ranked, priced.turnaroundDays);
      // A courier company finds the customer by address and pincode, so only our own trips need the map.
      if (!couriers && byDistance && addressAsksLocation(body.address)) requireDrop(drop);
      const chosen = couriers && (couriers.find((c) => c.id === body.courier) ?? couriers[0]!);
      const ctx = userId && couponContext(shop, userId, priced.price.items);
      const [check, offers] = ctx ? await Promise.all([body.couponCode ? checkCode(db(), body.couponCode, ctx) : null, offersFor(db(), ctx)]) : [null, []];
      const { units, unitPrice, extrasPerUnit, extras, parts, items, discount, coupon, platformFee, delivery, deliveryKm, total } = withCoupon(
        chosen ? withCourierFee(priced.price, chosen.charge) : priced.price,
        check?.coupon ?? null,
      );
      return ok(request, {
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
        pages,
        // An address that can't be found on the map is charged the starting fee, so that price is final too.
        deliveryKnown: chosen ? true : (!byDistance || !!body.address) && (body.courier === undefined || body.method === "pickup" || !!body.address?.pincode),
        minOrder: priced.minOrder,
        turnaroundDays: priced.turnaroundDays,
        couponProblem: check?.problem ?? null,
        offers,
        ...(couriers && { couriers, courier: chosen!.id }),
      });
    },
  );

  app.post(
    "/orders",
    {
      preHandler: [requireAuth, idempotent],
      config: { rateLimit: { max: 20, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["pod"],
        summary: "Place a print order",
        description:
          "Prices the order, sets it up with Cashfree and returns a checkout link. The shop sees it once it is paid. " +
          "An order not paid when Cashfree's checkout expires is cancelled.",
        body: CreateOrderBody,
        response: { 201: PlacedOrder, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const database = db();
      const userId = request.auth!.userId;
      const body = request.body;
      const back = safeReturn(app, body.returnTo);
      const shop = await orderableShop(database, body.shopId, userId);
      if (!shop.open) throw new AppError("SHOP_CLOSED");
      const pickup = body.method === "pickup";
      const missing = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);
      let address: PodOrderDoc["address"];
      if (pickup) {
        if (!body.contact) throw missing("body/contact", "Enter the name and phone of who will collect it.");
        address = { ...body.contact, name: body.contact.name.trim(), ...collectAt(shop) };
      } else {
        if (!body.address) throw missing("body/address", "Enter the delivery address.");
        if (!deliversTo(shop, body.address.city)) {
          throw new AppError("ORDER_INVALID", `${shop.name} doesn't deliver to ${body.address.city}.`, [
            { path: "body/address/city", message: "Not delivered here" },
          ]);
        }
        await reachable(database, app.couriers, shop, body.address);
        const { landmark: typed, ...rest } = body.address;
        const landmark = keptLandmark(typed);
        address = { ...rest, name: rest.name.trim(), line: rest.line.trim(), city: rest.city.trim(), ...(landmark ? { landmark } : {}) };
      }
      if (body.designCheck && body.product === "documents") throw missing("body/designCheck", "Documents are printed as they are. Use the page preview.");
      const files = withRanges(body.product, await filesFor(database, userId, body.fileIds), body.pageRanges);
      checkCovers(files, body.options);
      const found = pickup ? (address.point ?? null) : await dropPoint(app, body.address);
      const drop = pickup || body.courier ? found : requireDrop(found);
      const priced = priceOf(shop, body, countsOf(files, body.colour), await chargesOf(database), drop);
      const check = body.couponCode ? await checkCode(database, body.couponCode, couponContext(shop, userId, priced.price.items)) : null;
      if (check?.problem) throw new AppError("COUPON_INVALID", check.problem, [{ path: "body/couponCode", message: check.problem }]);
      const picked =
        body.courier &&
        agreedCourier(
          await couriersFor(database, app.couriers, shop, { product: body.product, units: priced.price.units, pickup }, body.address, { fresh: true }),
          body.courier,
          priced.turnaroundDays,
        );
      const price = withCoupon(picked ? withCourierFee(priced.price, picked.charge) : priced.price, check?.coupon ?? null);
      const user = await database.users.findOne({ _id: userId }, { projection: { phone: 1, name: 1 } });

      const id = new ObjectId();
      const gatewayOrderId = `rx_${id.toHexString()}`;
      const origin = app.config.apiUrl;
      const { sessionId } = await app.payments.createOrder({
        orderId: gatewayOrderId,
        amount: price.total,
        customer: { id: userId.toHexString(), phone: (user?.phone ?? `+91${address.phone}`).slice(-10), name: user?.name ?? address.name },
        note: `${priced.label} from ${shop.name}`,
        returnUrl: origin ? `${origin}/pay/${id.toHexString()}/done` : null,
        notifyUrl: origin ? `${origin}/webhooks/cashfree` : null,
      });

      const now = new Date();
      const doc = await database.transaction(async (session) => {
        const claimed = await database.printFiles.updateMany(
          { _id: { $in: files.map((f) => f._id) }, userId, orderId: null },
          { $set: { orderId: id } },
          { session },
        );
        if (claimed.modifiedCount !== files.length) throw new AppError("ORDER_INVALID", "One of these files is in another order. Upload it again.");
        const order: PodOrderDoc = {
          _id: id,
          orderNo: await nextOrderNo(database, session),
          customerId: userId,
          shopId: shop._id,
          vendorId: shop.ownerId,
          shopName: shop.name,
          product: body.product,
          productLabel: priced.label,
          pricing: priced.pricing,
          options: priced.options,
          colour: priced.colour,
          quantity: body.quantity,
          files: files.map((f) => ({ id: f._id, key: f.key, name: f.name, contentType: f.contentType, bytes: f.bytes, pages: f.pages, ...(f.pageRange && { pageRange: f.pageRange }), ...(f.colourPages !== undefined && { colourPages: f.colourPages }), ...(f.cover && { cover: f.cover }) })),
          price,
          ...(pickup && { method: "pickup" as const }),
          ...(picked && { pickedCourier: picked }),
          address: { ...address, point: drop },
          note: body.note?.trim() || null,
          ...(body.designCheck && { designCheck: wantedDesign() }),
          status: "awaiting_payment",
          timeline: [{ status: "awaiting_payment", at: now, by: "customer" }],
          payment: { gatewayOrderId, sessionId, paymentId: null, paidAt: null },
          refunds: [],
          reason: null,
          turnaroundDays: priced.turnaroundDays,
          ...stamp(now),
        };
        await database.podOrders.insertOne(order, { session });
        return order;
      });

      reply.code(201);
      return ok(request, { order: orderView(doc, photoLinks(app, request)), checkoutUrl: checkoutUrl(app, key, request, id.toHexString(), back) });
    },
  );

  app.post(
    "/orders/:id/pay",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["pod"],
        summary: "A fresh checkout link for an unpaid order",
        params: OrderParams,
        body: PayBody,
        response: { 200: CheckoutLink, ...Errors },
        security,
      },
    },
    async (request) => {
      const back = safeReturn(app, request.body.returnTo);
      const order = await syncPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      if (order.status !== "awaiting_payment") throw new AppError("ORDER_STATE");
      assertNotPending(order.payment);
      return ok(request, { checkoutUrl: checkoutUrl(app, key, request, order._id.toHexString(), back) });
    },
  );

  app.get(
    "/orders",
    {
      preHandler: requireAuth,
      schema: { tags: ["pod"], summary: "Your print orders, newest first", querystring: OrdersQuery, response: { 200: OrderList, ...Errors }, security },
    },
    async (request) => {
      const { items, nextCursor } = await findPage(db().podOrders, {
        filter: { customerId: request.auth!.userId },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      const links = photoLinks(app, request);
      return page(request, (await dueApplied(app, db(), items)).map((o) => orderView(o, links)), nextCursor);
    },
  );

  app.get(
    "/orders/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["pod"],
        summary: "One of your print orders",
        description: "While it waits for payment, Cashfree is asked whether it was paid.",
        params: OrderParams,
        response: { 200: OrderOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await syncPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      return ok(request, orderView(await applyDue(app, db(), order), photoLinks(app, request)));
    },
  );

  app.put(
    "/orders/:id/delivery-rating",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["pod"],
        summary: "Rate how an order was delivered, or change it",
        description: "Apart from the shop's review: for 30 days after delivery. Only you and the Ruxstar team see it.",
        params: OrderParams,
        body: DeliveryRatingBody,
        response: { 200: OrderOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const order = await applyDue(app, db(), await mine(me, request.params.id));
      return ok(request, orderView(await rateDelivery(db(), "print", order, me, request.body), photoLinks(app, request)));
    },
  );

  app.post(
    "/orders/:id/design",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["pod"],
        summary: "Approve the design the shop sent, or ask for changes",
        description: "Approving lets the shop print it. Asking for changes makes the shop send a new picture.",
        params: OrderParams,
        body: DesignAnswerBody,
        response: { 200: OrderOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await applyDue(app, db(), await mine(request.auth!.userId, request.params.id));
      const after = await answerDesign(app, db(), order, request.body, { actor: actorOf(request), ip: request.ip });
      return ok(request, orderView(after, photoLinks(app, request)));
    },
  );

  app.post(
    "/orders/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["pod"],
        summary: "Cancel an order the shop has not accepted yet",
        description: "A paid order is refunded in full.",
        params: OrderParams,
        response: { 200: OrderOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const database = db();
      const links = photoLinks(app, request);
      let order = await applyDue(app, database, await syncPayment(app, database, await mine(request.auth!.userId, request.params.id)));
      if (order.status === "awaiting_payment") {
        // Closed at Cashfree first, so a payment can't arrive after the cancel. If it already did, the order is placed and refunded below.
        const closed = await app.payments.terminate(order.payment.gatewayOrderId).then(
          () => true,
          () => false,
        );
        if (!closed) order = await syncPayment(app, database, order);
        if (!closed && order.status === "awaiting_payment") throw new AppError("PAYMENTS_UNAVAILABLE");
      }
      if (order.status === "cancelled") return ok(request, orderView(order, links));
      if (order.status !== "awaiting_payment" && order.status !== "placed") {
        throw new AppError("ORDER_STATE", "The shop has started on this order, so it can't be cancelled here. Contact the shop.");
      }
      const moved = await moveOrder(app, database, order, "cancelled", { kind: "customer", actor: actorOf(request), ip: request.ip });
      return ok(request, orderView(moved, links));
    },
  );

  app.get(
    "/orders/:id/files/:fileId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["pod"],
        summary: "A link to one of your order's files",
        params: OrderFileParams,
        response: { 200: FileLink, ...Errors },
        security,
      },
    },
    async (request) => {
      const order = await mine(request.auth!.userId, request.params.id);
      const gone = filesGone(order, "customer");
      if (gone) throw new AppError("NOT_FOUND", gone);
      if (!order.files.some((f) => f.id.toHexString() === request.params.fileId)) throw new AppError("NOT_FOUND", "File not found.");
      return ok(request, fileLink(app, key, request, request.params.id, request.params.fileId));
    },
  );
};

export default orders;
