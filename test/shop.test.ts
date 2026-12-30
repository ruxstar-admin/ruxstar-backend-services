import { randomUUID } from "node:crypto";
import type { FakeGateway } from "../src/adapters/payments.js";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_RIDER_RATE, rateFor, roadKm } from "../src/modules/delivery/rates.js";
import { DEFAULT_SHOP_RULES, releaseAtOf, returnSplit } from "../src/modules/shop/rules.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack, paysLate } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>> & { username: string };
const BACK = "https://ruxstar.com/shop";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const SHOP_POINT = { lat: 17.4486, lng: 78.3908 };
const DROP_POINT = { lat: 17.48, lng: 78.42 };
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Kondapur", city: "Hyderabad", pincode: "500084", point: DROP_POINT };
const DROP = { line: ADDRESS.line, city: ADDRESS.city, pincode: ADDRESS.pincode, point: DROP_POINT };
const FEE = { base: 2000, includedKm: 2, perKm: 1000 };
const DELIVERY = rateFor(FEE, roadKm(SHOP_POINT, DROP_POINT));

describe("shop money and timing", () => {
  it("releases the shop's money at the later of the return window's end and 48 hours after delivery", () => {
    const at = new Date("2026-12-01T10:00:00Z");
    expect(releaseAtOf({ returnRule: { days: 2 } }, at, DEFAULT_SHOP_RULES).getTime() - at.getTime()).toBe(48 * HOUR);
    expect(releaseAtOf({ returnRule: { days: 3 } }, at, DEFAULT_SHOP_RULES).getTime() - at.getTime()).toBe(3 * DAY);
    expect(releaseAtOf({ returnRule: null }, at, DEFAULT_SHOP_RULES).getTime() - at.getTime()).toBe(48 * HOUR);
    expect(releaseAtOf({ returnRule: { days: 1 } }, at, { releaseHours: 72 }).getTime() - at.getTime()).toBe(72 * HOUR);
  });

  it("takes one delivery fee off a return the customer pays the trip for, and none when the shop sent the wrong item", () => {
    const line = { id: new ObjectId(), unitPrice: 50_000, quantity: 2 };
    const o = {
      method: "delivery" as const,
      lines: [line] as never,
      price: { items: 100_000, delivery: 4000, deliveryKm: 4, platformFee: 500, discount: 0, coupon: null, total: 104_500, commissionBps: 1000, commission: 10_000 },
    };
    expect(returnSplit(o, [{ lineId: line.id, quantity: 1 }], "customer")).toEqual({ value: 50_000, tripFee: 4000, amount: 46_000, vendor: 41_000, ruxstar: 5000 });
    expect(returnSplit(o, [{ lineId: line.id, quantity: 2 }], "shop")).toEqual({ value: 100_000, tripFee: 0, amount: 100_000, vendor: 90_000, ruxstar: 10_000 });
    expect(returnSplit({ ...o, method: "pickup" }, [{ lineId: line.id, quantity: 1 }], "customer").tripFee).toBe(0);
  });
});

describe("shop", () => {
  let stack: Stack;
  let admin: User;
  let photo: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    admin = { ...(await signIn(stack, { admin: true })), username: "admin" };
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#5d8aa8" } }).jpeg().toBuffer();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.shopProducts.deleteMany({}),
      stack.db.shopOrders.deleteMany({}),
      stack.db.shopBanned.deleteMany({}),
      stack.db.coupons.deleteMany({}),
      stack.db.couponRedemptions.deleteMany({}),
      stack.db.employments.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.invoices.deleteMany({}),
      stack.db.reviews.deleteMany({}),
      stack.db.notifications.deleteMany({}),
      stack.db.auditLogs.deleteMany({}),
      stack.db.deliveryJobs.deleteMany({}),
      stack.db.riderStates.deleteMany({}),
      stack.db.kycCases.deleteMany({}),
    ]);
    await stack.db.moduleSettings.updateOne(
      { module: "shop" },
      { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500, deliveryEnabled: true }, $unset: { shopRules: "", gstinRequired: "" } },
      { upsert: true },
    );
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { live: true }, $unset: { riderRate: "", shopFeeMax: "", offerMinutes: "" } }, { upsert: true });
    forgetModuleState();
  });

  const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" || method === "DELETE" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });
  const anon = (url: string) => stack.app.inject({ method: "GET", url: `/v1${url}`, headers: web() });
  const sweep = () => stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: `Bearer ${JOB_TOKEN}` } });
  const putPhoto = (url: string, token: string) => stack.app.inject({ method: "PUT", url: `/v1${url}`, headers: web(token, { "content-type": "image/jpeg" }), payload: photo });

  let n = 0;
  async function person(opts: { vendor?: boolean; name?: string } = {}): Promise<User> {
    const user = await signIn(stack, opts.vendor ? { vendor: true } : {});
    const username = `buyer${Date.now() % 1e6}${n++}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: opts.name ?? "Kiran Das", username, "kyc.base": "approved" } });
    return { ...user, username };
  }
  const vendor = () => person({ vendor: true, name: "Asha Rao" });

  /** A live clothing shop in Hyderabad, pinned on the map, delivering for FEE and taking returns unless told otherwise. */
  async function store(owner: User, setup: object = {}, name = "Asha Fashions") {
    const created = await call("POST", "/vendor/businesses", owner.token, {
      module: "shop",
      type: "clothing",
      name,
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    await stack.db.businesses.updateOne({ _id: new ObjectId(id) }, { $set: { "location.point": SHOP_POINT } });
    const set = await call("PUT", `/vendor/businesses/${id}/shop`, owner.token, { delivery: true, pickup: true, deliveryFee: FEE, returns: true, ...setup });
    expect(set.statusCode).toBe(200);
    return id;
  }

  const teeBody = (extra: object = {}) => ({
    title: "Cotton T-shirt",
    description: "Soft combed cotton, regular fit.",
    options: [
      { name: "Size", values: ["S", "M"] },
      { name: "Colour", values: ["Red", "Blue"] },
    ],
    variants: [
      { values: ["S", "Red"], price: 49_900, mrp: 79_900, stock: 5, sku: "TEE-S-RED" },
      { values: ["S", "Blue"], price: 49_900, mrp: 79_900, stock: 5, sku: "TEE-S-BLU" },
      { values: ["M", "Red"], price: 54_900, mrp: 79_900, stock: 1, sku: "TEE-M-RED" },
    ],
    ...extra,
  });
  interface Product {
    id: string;
    variants: { id: string; values: string[]; price: number; stock: number }[];
  }
  async function tee(owner: User, bizId: string, extra: object = {}): Promise<Product> {
    const res = await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, teeBody(extra));
    expect(res.statusCode).toBe(201);
    return res.json().data;
  }
  const variant = (p: Product, ...values: string[]) => p.variants.find((v) => v.values.join("/") === values.join("/"))!;
  const stockOf = async (p: Product, ...values: string[]) => {
    const doc = await stack.db.shopProducts.findOne({ _id: new ObjectId(p.id) });
    return doc!.variants.find((v) => v.id.toHexString() === variant(p, ...values).id)!.stock;
  };

  const place = (customer: User, bizId: string, body: object) => call("POST", `/shop/${bizId}/orders`, customer.token, { returnTo: BACK, method: "delivery", address: ADDRESS, ...body });
  /** Presses the checkout page's test button, as a browser would. */
  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    return (await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` })).json() as { status: string };
  }
  async function paid(customer: User, bizId: string, body: object) {
    const res = await place(customer, bizId, body);
    expect(res.statusCode).toBe(201);
    expect(await pay(res.json().data.checkoutUrl)).toEqual({ status: "paid" });
    return res.json().data.order as { id: string; orderNo: number; price: { items: number; delivery: number; total: number }; lines: { id: string }[] };
  }
  const move = (u: User, orderId: string, status: string) => call("POST", `/shop/desk/orders/${orderId}/move`, u.token, { status });
  async function moveAll(u: User, orderId: string, steps: string[]) {
    for (const s of steps) {
      const res = await move(u, orderId, s);
      expect(res.statusCode, `${s}: ${res.body}`).toBe(200);
    }
  }
  const orderDoc = async (id: string) => (await stack.db.shopOrders.findOne({ _id: new ObjectId(id) }))!;
  const invoicesOf = (id: string) => stack.db.invoices.find({ "source.id": new ObjectId(id) }).sort({ issuedAt: 1, _id: 1 }).toArray();
  const balanceOf = async (owner: User) =>
    (await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray()).reduce(
      (sum, e) => ({ ...sum, [e.bucket]: (sum[e.bucket] ?? 0) + e.signedPaise }),
      {} as Record<string, number>,
    );

  it("keeps a price, MRP, stock and SKU per combination, with stable variant ids across edits", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    expect(p).toMatchObject({ title: "Cotton T-shirt", priceFrom: 49_900, mrpFrom: 79_900, inStock: true, status: "live", photo: null });
    expect(p.variants.map((v) => [v.values.join("/"), v.price, v.stock])).toEqual([
      ["S/Red", 49_900, 5],
      ["S/Blue", 49_900, 5],
      ["M/Red", 54_900, 1],
    ]);

    const bad = async (body: object) => (await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, teeBody(body))).json().error;
    expect((await bad({ variants: [{ values: ["L", "Red"], price: 49_900, stock: 1 }] })).message).toBe("L isn't one of the Size values.");
    expect((await bad({ variants: [{ values: ["S", "Red"], price: 49_900, stock: 1 }, { values: ["s", "red"], price: 1000, stock: 1 }] })).message).toBe("S, Red is in the table twice.");
    expect((await bad({ variants: [{ values: ["S", "Red"], price: 49_900, mrp: 40_000, stock: 1 }] })).message).toBe("The MRP can't be less than the price.");
    expect((await bad({ variants: [{ values: ["S"], price: 49_900, stock: 1 }] })).message).toBe("Give a Size and Colour for each variant.");
    expect((await bad({ options: [], variants: [{ price: 1000, stock: 1 }, { price: 2000, stock: 1 }] })).message).toBe("A product without options has one variant: its price and stock.");

    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { shopRules: { ...DEFAULT_SHOP_RULES, maxOptions: 1 } } });
    expect((await bad({})).message).toBe("A product can have one option, such as size.");
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $unset: { shopRules: "" } });

    const edited = await call("PATCH", `/vendor/products/${p.id}`, owner.token, {
      variants: [
        { values: ["S", "Red"], price: 44_900, mrp: 79_900, stock: 7, sku: "TEE-S-RED" },
        { values: ["M", "Blue"], price: 54_900, stock: 2 },
      ],
      options: [
        { name: "Size", values: ["S", "M"] },
        { name: "Colour", values: ["Red", "Blue"] },
      ],
    });
    expect(edited.statusCode).toBe(200);
    const after = edited.json().data as Product;
    expect(variant(after, "S", "Red").id).toBe(variant(p, "S", "Red").id);
    expect(variant(after, "M", "Blue").id).not.toBe(variant(p, "M", "Red").id);
    expect(after).toMatchObject({ priceFrom: 44_900 });

    const stock = await call("PUT", `/shop/desk/products/${p.id}/stock`, owner.token, { variants: [{ variantId: variant(after, "S", "Red").id, stock: 0 }, { variantId: variant(after, "M", "Blue").id, stock: 0 }] });
    expect(stock.json().data).toMatchObject({ inStock: false });
    expect((await anon(`/shop/products/${p.id}`)).json().data).toMatchObject({ inStock: false, canOrder: false, whyNot: "Sold out." });
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["shop_product.create", "shop_product.update", "shop_product.stock"] } })).toBe(3);

    const pic = await putPhoto(`/vendor/products/${p.id}/photo`, owner.token);
    expect(pic.statusCode).toBe(200);
    expect(pic.json().data.photo.url).toContain("shop-media/");
  }, 60_000);

  it("tags a post with one product the shop sells, at today's price, and counts what the post led to", async () => {
    const owner = await vendor();
    const first = await store(owner);
    const second = await store(owner, {}, "Asha Sarees");
    const p = await tee(owner, first);
    const other = await tee(owner, second);
    const post = (u: User, body: object) => call("POST", "/social/posts", u.token, { text: "New tees", kind: "business", businessId: first, ...body });
    const seen = (token: string | undefined, device: string, what: string, ...posts: string[]) =>
      stack.app.inject({ method: "POST", url: "/v1/social/posts/seen", headers: web(token), payload: { device: device.repeat(32), what, posts } });
    const stats = async (u: User, id: string) => (await call("GET", `/social/posts/${id}/stats`, u.token)).json().data;
    const shown = async (id: string) => (await anon(`/social/posts/${id}`)).json().data;

    // Each business lists only its own, and the owner's profile lists both businesses.
    const offers = (await anon(`/social/businesses/${first}/offers`)).json().data.items;
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ id: p.id, title: "Cotton T-shirt", price: 49_900, mrp: 79_900, available: true, actions: ["buy", "cart"], product: { id: p.id } });
    expect((await anon(`/social/businesses/${first}/offers?q=saree`)).json().data.items).toEqual([]);
    expect((await anon(`/social/users/${owner.username}/businesses`)).json().data.items.map((b: { id: string }) => b.id)).toEqual([first, second]);

    // Only this shop's own item, only a button that works for it, only on a business post.
    expect((await post(owner, { tag: { id: other.id, action: "buy" } })).statusCode).toBe(400);
    expect((await post(owner, { tag: { id: p.id, action: "slot" } })).statusCode).toBe(400);
    expect((await call("POST", "/social/posts", owner.token, { text: "Hi", tag: { id: p.id, action: "buy" } })).statusCode).toBe(400);
    const plain = (await post(owner, {})).json().data;
    expect(plain.offer).toBeNull();
    const made = await post(owner, { tag: { id: p.id, action: "buy" } });
    expect(made.statusCode).toBe(201);
    const a = made.json().data.id as string;
    const b = (await post(owner, { tag: { id: p.id, action: "cart" } })).json().data.id as string;
    expect(await shown(a)).toMatchObject({ business: { id: first, listing: first }, offer: { id: p.id, price: 49_900, action: "buy" } });

    // Two buyers open it; Ravi opens post A, then post B, and buys: the order is B's alone.
    const ravi = await person();
    const guest = "a";
    expect((await seen(undefined, guest, "view", a, b)).statusCode).toBe(200);
    await seen(undefined, guest, "view", a);
    await seen(owner.token, "b", "view", a);
    await seen(ravi.token, "c", "view", a, b);
    await seen(ravi.token, "c", "product", a);
    await seen(ravi.token, "c", "shop", b);
    const order = await paid(ravi, first, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }] });
    expect(await stats(owner, a)).toMatchObject({ views: 2, productClicks: 1, shopVisits: 0, orders: 0, earned: 0, conversion: 0 });
    const won = await stats(owner, b);
    expect(won).toMatchObject({ views: 2, productClicks: 0, shopVisits: 1, orders: 1, conversion: 100 });
    const share = (await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}`, "source.id": new ObjectId(order.id) }).toArray()).reduce((n, e) => n + e.signedPaise, 0);
    expect(won.earned).toBe(share);
    expect((await call("GET", `/social/posts/${b}/stats`, ravi.token)).statusCode).not.toBe(200);

    // Refunded in full: not an order any more.
    expect((await call("POST", `/shop/orders/${order.id}/cancel`, ravi.token, {})).statusCode).toBe(200);
    expect(await stats(owner, b)).toMatchObject({ orders: 0, earned: 0, conversion: 0 });

    // Sold out and closed show why; a hidden product leaves the post with its shop only.
    const id = new ObjectId(p.id);
    await stack.db.shopProducts.updateOne({ _id: id }, { $set: { priceFrom: 45_000, inStock: false } });
    expect((await shown(a)).offer).toMatchObject({ price: 45_000, available: false, whyNot: "Sold out" });
    await stack.db.shopProducts.updateOne({ _id: id }, { $set: { status: "hidden" } });
    expect(await shown(a)).toMatchObject({ business: { listing: first }, offer: null });
  }, 60_000);

  it("keeps up to 4 photos of a product, any of them the main one", async () => {
    const owner = await vendor();
    const biz = await store(owner);
    const p = await tee(owner, biz);
    const add = () => stack.app.inject({ method: "POST", url: `/v1/vendor/products/${p.id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    const shown = async () => (await anon(`/shop/products/${p.id}`)).json().data as { photo: { url: string } | null; photos: { id: string; url: string }[] };
    expect((await shown()).photos).toEqual([]);
    for (let i = 0; i < 3; i++) expect((await add()).statusCode).toBe(200);
    expect((await Promise.all([add(), add()])).map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const four = (await shown()).photos;
    expect(four).toHaveLength(4);
    expect((await shown()).photo!.url).toBe(four[0]!.url);

    const stranger = await vendor();
    expect((await call("PUT", `/vendor/products/${p.id}/photos/${four[2]!.id}/main`, stranger.token)).statusCode).toBe(404);
    expect((await call("PUT", `/vendor/products/${p.id}/photos/${four[2]!.id}/main`, owner.token)).statusCode).toBe(200);
    expect((await shown()).photos.map((x) => x.id)).toEqual([four[2]!.id, four[0]!.id, four[1]!.id, four[3]!.id]);
    expect((await call("DELETE", `/vendor/products/${p.id}/photos/${four[2]!.id}`, owner.token)).statusCode).toBe(200);
    expect((await shown()).photo!.url).toBe(four[0]!.url);
    // Older apps change just the main photo, and keep the others.
    expect((await putPhoto(`/vendor/products/${p.id}/photo`, owner.token)).statusCode).toBe(200);
    expect((await shown()).photos.slice(1).map((x) => x.id)).toEqual([four[1]!.id, four[3]!.id]);
    expect((await call("DELETE", `/vendor/products/${p.id}/photo`, owner.token)).statusCode).toBe(200);
    expect((await shown()).photos.map((x) => x.id)).toEqual([four[1]!.id, four[3]!.id]);
  });

  it("shows what a product is made of and how it's sold, filters by diet, and keeps it when an older app edits", async () => {
    const owner = await vendor();
    const biz = await store(owner);
    const p = await tee(owner, biz, {
      title: "Kaju katli",
      diet: "veg",
      ingredients: ["Cashew", " sugar ", "Sugar"],
      specs: [{ name: "Shelf life", value: "15 days" }],
      disclaimer: "Contains nuts.",
      unit: "kg",
    });
    await tee(owner, biz, { title: "Chicken pickle", diet: "non_veg" });
    await tee(owner, biz, { title: "Plain box" });
    expect((await anon(`/shop/products/${p.id}`)).json().data).toMatchObject({
      diet: "veg",
      unit: "kg",
      ingredients: ["Cashew", "sugar"],
      specs: [{ name: "Shelf life", value: "15 days" }],
      disclaimer: "Contains nuts.",
      noReturns: false,
    });
    const veg = (await anon("/shop/products?city=Hyderabad&diet=veg")).json().data as { id: string; choices: { variantId: string; price: number; stock: number }[] }[];
    expect(veg.map((x) => x.id)).toEqual([p.id]);
    expect(veg[0]!.choices).toHaveLength(3);
    expect(veg[0]!.choices[0]).toMatchObject({ variantId: variant(p, "S", "Red").id, price: 49_900, stock: 5 });

    expect((await call("PATCH", `/vendor/products/${p.id}`, owner.token, { title: "Kaju katli box" })).statusCode).toBe(200);
    expect((await anon(`/shop/products/${p.id}`)).json().data).toMatchObject({ title: "Kaju katli box", diet: "veg", disclaimer: "Contains nuts." });
    const twice = await call("PATCH", `/vendor/products/${p.id}`, owner.token, { specs: [{ name: "Length", value: "40 cm" }, { name: "length", value: "50 cm" }] });
    expect(twice.statusCode).toBe(400);
  });

  it("doesn't take back a product the shop marked, as it was when ordered, while the rest of the order can go back", async () => {
    const owner = await vendor();
    const biz = await store(owner);
    const kept = await tee(owner, biz, { title: "Earrings", noReturns: true });
    const fine = await tee(owner, biz);
    const customer = await person();
    const both = await paid(customer, biz, { method: "pickup", address: undefined, lines: [kept, fine].map((p) => ({ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 })) });
    const only = await paid(customer, biz, { method: "pickup", address: undefined, lines: [{ productId: kept.id, variantId: variant(kept, "S", "Red").id, quantity: 1 }] });
    // Changing the product later doesn't change orders already placed.
    expect((await call("PATCH", `/vendor/products/${kept.id}`, owner.token, { noReturns: false })).statusCode).toBe(200);
    for (const o of [both, only]) await moveAll(owner, o.id, ["accepted", "packed", "ready_for_pickup", "delivered"]);

    const seen = async (id: string) => (await call("GET", `/shop/orders/${id}`, customer.token)).json().data as { lines: { id: string; noReturn?: boolean }[]; whyNoReturn: string | null };
    expect((await seen(both.id)).lines.map((l) => l.noReturn ?? false)).toEqual([true, false]);
    expect((await seen(only.id)).whyNoReturn).toBe("The shop doesn't take these items back.");
    const ask = (o: { id: string; lines: { id: string }[] }, i: number) =>
      call("POST", `/shop/orders/${o.id}/return`, customer.token, { lines: [{ lineId: o.lines[i]!.id, quantity: 1 }], reason: "changed_mind" });
    const before = await stack.db.ledgerEntries.countDocuments({});
    expect((await ask(both, 0)).statusCode).toBe(409);
    expect((await ask(only, 0)).statusCode).toBe(409);
    expect(await stack.db.ledgerEntries.countDocuments({})).toBe(before);
    expect((await orderDoc(only.id)).return).toBeFalsy();
    // Sending back "everything" leaves out what the shop doesn't take back.
    const rest = await call("POST", `/shop/orders/${both.id}/return`, customer.token, { reason: "changed_mind" });
    expect(rest.statusCode, rest.body).toBe(200);
    expect(rest.json().data.return).toMatchObject({ status: "requested", amount: 49_900 });
  });

  it("refuses banned words in a product with a clear message, from a list Ruxstar keeps and audits", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const refused = await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, teeBody({ title: "Cigarette case, leather" }));
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatchObject({
      code: "VALIDATION_FAILED",
      message: 'Tobacco and vapes can\'t be sold on Ruxstar ("cigarette"). Remove it, or contact support if this is a mistake.',
      details: [{ path: "body/title" }],
    });
    expect((await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, teeBody({ title: "Cigarettes-free kurta" }))).statusCode).toBe(400);
    expect((await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, teeBody({ title: "Beerus cosplay hoodie" }))).statusCode).toBe(201);

    const list = (await call("GET", "/ruxstar/shop/banned", admin.token)).json().data;
    expect(list.map((b: { key: string }) => b.key)).toContain("tobacco");
    const made = await call("POST", "/ruxstar/shop/banned", admin.token, { key: "fireworks", name: "Fireworks", words: ["Firecracker", "firecrackers"] });
    expect(made.statusCode).toBe(201);
    expect(made.json().data.words).toEqual(["firecracker", "firecrackers"]);
    const diwali = teeBody({ title: "Diwali gift box", description: "Sweets and a FIRECRACKER pack." });
    const no = await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, diwali);
    expect(no.json().error).toMatchObject({ message: expect.stringContaining("Fireworks can't be sold on Ruxstar"), details: [{ path: "body/description" }] });
    expect((await call("PATCH", "/ruxstar/shop/banned/fireworks", admin.token, { active: false })).json().data.active).toBe(false);
    expect((await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, diwali)).statusCode).toBe(201);
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["shop_banned.create", "shop_banned.update"] } })).toBe(2);
    const user = await person();
    expect((await call("POST", "/ruxstar/shop/banned", user.token, { key: "x_y", name: "Nope", words: ["nope"] })).statusCode).toBe(403);
  }, 60_000);

  it("prices a cart without holding stock, keeps an order to one shop, and holds stock from checkout", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const other = await vendor();
    const otherId = await store(other, {}, "Bala Gifts");
    const mug = await tee(other, otherId, { title: "Photo mug", options: [], variants: [{ price: 29_900, stock: 10 }] });
    const customer = await person();
    const line = (v: { id: string }, product = p, quantity = 2) => ({ productId: product.id, variantId: v.id, quantity });

    const mixed = await call("POST", `/shop/${bizId}/quote`, customer.token, { method: "delivery", address: DROP, lines: [line(variant(p, "S", "Red")), line(mug.variants[0]!, mug, 1)] });
    expect(mixed.statusCode).toBe(422);
    expect(mixed.json().error.message).toBe("An order is from one shop. Photo mug is from Bala Gifts, so order it separately.");

    const quote = (await call("POST", `/shop/${bizId}/quote`, customer.token, { method: "delivery", address: DROP, lines: [line(variant(p, "S", "Red"))] })).json().data;
    expect(quote).toMatchObject({ items: 99_800, delivery: DELIVERY, platformFee: 500, discount: 0, total: 99_800 + DELIVERY + 500, lines: [{ title: "Cotton T-shirt", options: [{ name: "Size", value: "S" }, { name: "Colour", value: "Red" }], stock: 5 }] });
    expect(quote.returnRule).toContain("Return within 2 days of delivery");
    const pickup = (await call("POST", `/shop/${bizId}/quote`, customer.token, { method: "pickup", lines: [line(variant(p, "S", "Red"))] })).json().data;
    expect(pickup).toMatchObject({ delivery: 0, total: 99_800 + 500 });

    const tooMany = await place(customer, bizId, { lines: [line(variant(p, "M", "Red"))] });
    expect(tooMany.statusCode).toBe(409);
    expect(tooMany.json().error.message).toBe("Only 1 of Cotton T-shirt (M, Red) left.");
    expect((await place(customer, bizId, { lines: [line(variant(p, "S", "Red"))], address: { ...ADDRESS, city: "Pune" } })).json().error.message).toBe("Asha Fashions delivers in Hyderabad only.");

    const placed = await place(customer, bizId, { lines: [line(variant(p, "S", "Red"))], note: "Gift wrap please" });
    expect(placed.statusCode).toBe(201);
    const order = placed.json().data.order;
    expect(order).toMatchObject({ status: "awaiting_payment", method: "delivery", price: { items: 99_800, delivery: DELIVERY, total: 99_800 + DELIVERY + 500 }, canCancel: true });
    expect(await stockOf(p, "S", "Red")).toBe(3);

    expect(await pay(placed.json().data.checkoutUrl)).toEqual({ status: "paid" });
    expect(await stockOf(p, "S", "Red")).toBe(3);
    const view = (await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data;
    expect(view).toMatchObject({ status: "paid", canCancel: true, canReturn: false, canReview: false, lines: [{ sku: "TEE-S-RED", quantity: 2, total: 99_800 }] });
    expect(view.acceptBy).not.toBeNull();
    const [sale, fee] = await invoicesOf(order.id);
    expect(sale).toMatchObject({ module: "ecommerce", source: { type: "shop_order" }, totals: { total: 99_800 + DELIVERY } });
    expect(fee).toMatchObject({ role: "fee", totals: { total: 500 } });
    expect(await balanceOf(owner)).toEqual({ pending: 99_800 + DELIVERY - 9_980 });

    const queue = (await call("GET", `/shop/desk/stores/${bizId}/orders`, owner.token)).json().data;
    expect(queue).toMatchObject([{ id: order.id, status: "paid", next: ["accepted"], customer: { name: "Kiran Das", phone: ADDRESS.phone }, note: "Gift wrap please", vendorShare: 99_800 + DELIVERY - 9_980, payout: "waiting" }]);
    expect((await call("GET", "/shop/desk/stores", owner.token)).json().data).toMatchObject([{ id: bizId, owner: true, open: 1, returns: 0 }]);
    expect(await stack.db.notifications.countDocuments({ userId: owner.userId, type: "shop.ordered" })).toBe(1);
  }, 60_000);

  it("holds the last piece for one customer: the other can't get to payment, and it comes back exactly once", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const [a, b] = [await person({ name: "Ravi" }), await person({ name: "Meena" })];
    const lines = [{ productId: p.id, variantId: variant(p, "M", "Red").id, quantity: 1 }];
    const tries = await Promise.all([place(a, bizId, { lines }), place(b, bizId, { lines })]);
    expect(tries.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await stockOf(p, "M", "Red")).toBe(0);
    expect(await stack.db.shopOrders.countDocuments({ businessId: new ObjectId(bizId) })).toBe(1);
    const won = tries.find((r) => r.statusCode === 201)!.json().data;
    const [winner, loser] = tries[0]!.statusCode === 201 ? [a, b] : [b, a];
    expect((await place(loser, bizId, { lines })).json().error.message).toBe("Cotton T-shirt (M, Red) is sold out.");
    expect((await place(winner, bizId, { lines })).json().error.message).toBe(`Your unpaid order #${won.order.orderNo} is holding this. Pay for it or cancel it first.`);

    // Cancelled many times at once, by the customer and the timer: back once.
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(won.order.id) }, { $set: { holdUntil: new Date(Date.now() - 1000) } });
    await Promise.all([1, 2, 3].map(() => call("POST", `/shop/orders/${won.order.id}/cancel`, winner.token, {})).concat([sweep() as never, sweep() as never]));
    await call("POST", `/shop/orders/${won.order.id}/cancel`, winner.token, {});
    expect(await stockOf(p, "M", "Red")).toBe(1);
    expect((await stack.db.shopOrders.findOne({ _id: new ObjectId(won.order.id) }))!).toMatchObject({ status: "cancelled", stockTaken: false, refunds: [] });

    // An order left at the checkout past its time gives it to the next customer without waiting for the timer.
    const left = (await place(winner, bizId, { lines })).json().data.order;
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(left.id) }, { $set: { holdUntil: new Date(Date.now() - 1000) } });
    const next = (await place(loser, bizId, { lines })).json().data;
    expect(await stockOf(p, "M", "Red")).toBe(0);

    // Its payment confirmed by several calls at once takes nothing more, and the first customer's late payment is refunded.
    const confirmed = await Promise.all([pay(next.checkoutUrl), pay(next.checkoutUrl), pay(next.checkoutUrl)]);
    expect(confirmed.map((r) => r.status)).toEqual(["paid", "paid", "paid"]);
    expect(await stockOf(p, "M", "Red")).toBe(0);
    const gateway = stack.app.payments as FakeGateway;
    gateway.markPaid(`rxt_${left.id}`);
    const late = (await call("GET", `/shop/orders/${left.id}`, winner.token)).json().data;
    expect(late).toMatchObject({ status: "cancelled", refunded: left.price.total });
    expect(await stockOf(p, "M", "Red")).toBe(0);
    expect(await balanceOf(owner)).toEqual({ pending: 54_900 + DELIVERY - 5_490 });

    // Cancelling the paid one puts it back once too.
    await Promise.all([1, 2, 3].map(() => call("POST", `/shop/orders/${next.order.id}/cancel`, loser.token, {})));
    expect(await stockOf(p, "M", "Red")).toBe(1);
  }, 60_000);

  it("hides Pay while the bank decides, in every app version, and lets the customer try again if it fails", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const { order, checkoutUrl } = (await place(customer, bizId, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }] })).json().data;
    expect(order).toMatchObject({ paymentPending: false });
    const gateway = stack.app.payments as FakeGateway;
    expect((await stack.app.inject({ method: "POST", url: `/pay-test/rxt_${order.id}/pending` })).statusCode).toBe(200);
    expect((await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data).toMatchObject({ status: "awaiting_payment", paymentPending: true });
    const again = await call("POST", `/shop/orders/${order.id}/pay`, customer.token, { returnTo: BACK });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({ code: "PAYMENT_PENDING", message: expect.stringContaining("don't pay again") });
    const url = new URL(checkoutUrl);
    const page = await stack.app.inject({ method: "GET", url: url.pathname + url.search });
    expect(page.body).toContain("Waiting for your bank");
    expect(page.body).not.toContain('id="pay"');

    gateway.pending.clear();
    expect((await call("POST", `/shop/orders/${order.id}/pay`, customer.token, { returnTo: BACK })).statusCode).toBe(200);
    expect(await pay(checkoutUrl)).toEqual({ status: "paid" });
    expect((await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data).toMatchObject({ status: "paid", paymentPending: false });
  }, 60_000);

  it("settles orders placed before stock was held at checkout: the first paid takes it, the later one is refunded at once", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const [a, b] = [await person({ name: "Ravi" }), await person({ name: "Meena" })];
    const lines = [{ productId: p.id, variantId: variant(p, "M", "Red").id, quantity: 1 }];
    const old = async (who: User) => {
      const res = (await place(who, bizId, { lines })).json().data;
      await stack.db.shopOrders.updateOne({ _id: new ObjectId(res.order.id) }, { $set: { stockTaken: false } });
      await stack.db.shopProducts.updateOne({ _id: new ObjectId(p.id), "variants.id": new ObjectId(lines[0]!.variantId) }, { $set: { "variants.$.stock": 1 } });
      return res;
    };
    const first = await old(a);
    const second = await old(b);
    // One dropped unpaid never took any, so it puts none back.
    const third = await old(await person());
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(third.order.id) }, { $set: { holdUntil: new Date(Date.now() - 1000) } });
    await sweep();
    expect(await stockOf(p, "M", "Red")).toBe(1);

    const results = await Promise.all([pay(first.checkoutUrl), pay(second.checkoutUrl)]);
    expect(results.map((r) => r.status).sort()).toEqual(["cancelled", "paid"]);
    expect(await stockOf(p, "M", "Red")).toBe(0);
    const lost = (await stack.db.shopOrders.find({ status: "cancelled", "payment.paidAt": { $ne: null } }).toArray())[0]!;
    expect(lost.payment.paidAt).not.toBeNull();
    expect(lost.cancellation!.reason).toMatch(/^Cotton T-shirt \(M, Red\) sold out while you were paying, so the order was cancelled\. /);
    expect(lost.refunds).toMatchObject([{ kind: "full", amount: lost.price.total, status: "done", by: "system" }]);
    expect((await stack.db.ledgerEntries.find({ "source.id": lost._id }).toArray()).reduce((s, e) => s + e.signedPaise, 0)).toBe(0);
    expect(await balanceOf(owner)).toEqual({ pending: 54_900 + DELIVERY - 5_490 });
    const loser = lost.customerId.equals(a.userId) ? a : b;
    expect((await call("GET", `/shop/orders/${lost._id.toHexString()}`, loser.token)).json().data).toMatchObject({ status: "cancelled", refunded: lost.price.total });
  }, 60_000);

  it("cancels before packing with a full refund, stock back and a credit note; not once packed", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const made = await call("POST", "/vendor/coupons", owner.token, { code: "TEE100", kind: "flat", value: 10_000, businessIds: [bizId] });
    expect(made.statusCode).toBe(201);
    expect((await stack.db.coupons.findOne({ code: "TEE100" }))!.modules).toEqual(["shop"]);
    const lines = [{ productId: p.id, variantId: variant(p, "S", "Blue").id, quantity: 2 }];
    const quoted = await call("POST", `/shop/${bizId}/quote`, customer.token, { method: "delivery", address: DROP, lines, code: "tee100" });
    expect(quoted.statusCode, quoted.body).toBe(200);
    const quote = quoted.json().data;
    expect(quote).toMatchObject({ discount: 10_000, checked: { code: "TEE100", discount: 10_000, problem: null } });
    expect(quote.offers.map((o: { code: string }) => o.code)).toContain("TEE100");

    const order = await paid(customer, bizId, { lines, coupon: "TEE100" });
    expect(order.price.total).toBe(99_800 - 10_000 + DELIVERY + 500);
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(1);
    expect(await stockOf(p, "S", "Blue")).toBe(3);
    const cancelled = (await call("POST", `/shop/orders/${order.id}/cancel`, customer.token, {})).json().data;
    expect(cancelled).toMatchObject({ status: "cancelled", refunded: order.price.total, refunds: [{ kind: "full", status: "done" }], cancellation: { by: "customer", reason: "You cancelled it." } });
    expect(await stockOf(p, "S", "Blue")).toBe(5);
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(0);
    expect((await invoicesOf(order.id)).filter((d) => d.kind === "credit_note").map((d) => d.totals.total)).toEqual([99_800 - 10_000 + DELIVERY, 500]);
    expect(await balanceOf(owner)).toEqual({ pending: 0 });

    const next = await paid(customer, bizId, { lines });
    await moveAll(owner, next.id, ["accepted", "packed"]);
    const late = await call("POST", `/shop/orders/${next.id}/cancel`, customer.token, {});
    expect(late.statusCode).toBe(409);
    expect(late.json().error.message).toContain("The shop has packed it");
    expect((await call("POST", `/shop/desk/orders/${next.id}/cancel`, owner.token, { reason: "The blue dye ran in the wash test." })).json().data).toMatchObject({ status: "cancelled", payout: "none" });
    expect(await stockOf(p, "S", "Blue")).toBe(5);
  }, 60_000);

  it("refunds a paid order the shop doesn't accept in time", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const order = await paid(customer, bizId, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }] });
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { acceptBy: new Date(Date.now() - 1000) } });
    expect((await sweep()).json()).toMatchObject({ shopUnaccepted: 1 });
    expect(await orderDoc(order.id)).toMatchObject({ status: "cancelled", cancellation: { by: "system", reason: "Asha Fashions didn't accept it in time." } });
    expect(await stockOf(p, "S", "Red")).toBe(5);
  }, 60_000);

  it("does pickup with no returns: ready for pickup, then picked up; returns refused; paid out 48 hours later", async () => {
    const owner = await vendor();
    const bizId = await store(owner, { delivery: false, returns: false });
    const p = await tee(owner, bizId);
    const customer = await person();
    const lines = [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }];
    expect((await place(customer, bizId, { lines })).json().error.message).toBe("Asha Fashions doesn't deliver. Pick it up from the shop instead.");
    const order = await paid(customer, bizId, { lines, method: "pickup", address: undefined });
    expect((await move(owner, order.id, "out_for_delivery")).json().error.message).toContain("Orders go accepted, packed");
    await moveAll(owner, order.id, ["accepted", "packed"]);
    expect((await move(owner, order.id, "out_for_delivery")).json().error.message).toBe("This order is for pickup. Mark it ready for pickup.");
    await moveAll(owner, order.id, ["ready_for_pickup", "delivered"]);
    const view = (await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data;
    expect(view).toMatchObject({ status: "delivered", returnRule: "No returns.", returnUntil: null, canReturn: false, canReview: true, pickupAt: { phone: "9876543210" } });
    const no = await call("POST", `/shop/orders/${order.id}/return`, customer.token, { reason: "changed_mind" });
    expect(no.statusCode).toBe(409);
    expect(no.json().error.message).toBe("This shop doesn't take returns.");

    const doc = await orderDoc(order.id);
    expect(doc.releaseAt!.getTime() - doc.deliveredAt!.getTime()).toBe(48 * HOUR);
    await sweep();
    expect((await orderDoc(order.id)).releasedAt).toBeNull();
    await stack.db.shopOrders.updateOne({ _id: doc._id }, { $set: { releaseAt: new Date(Date.now() - 1000) } });
    expect((await sweep()).json()).toMatchObject({ shopReleases: 1 });
    expect(await balanceOf(owner)).toEqual({ pending: 0, withdrawable: 49_900 - 4_990 });
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement.map((l: { kind: string; module: string }) => [l.kind, l.module])).toEqual([
      ["available", "shop"],
      ["paid", "shop"],
    ]);
  }, 60_000);

  it("takes returns within 2 days: the customer pays the trip back unless the shop sent the wrong item, and the money waits for it", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const lines = [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 2 }];

    const order = await paid(customer, bizId, { lines });
    await moveAll(owner, order.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    const delivered = (await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data;
    expect(delivered).toMatchObject({ status: "delivered", canReturn: true, canCancel: false });
    expect(new Date(delivered.returnUntil).getTime() - new Date(delivered.deliveredAt).getTime()).toBe(2 * DAY);

    const asked = await call("POST", `/shop/orders/${order.id}/return`, customer.token, { reason: "changed_mind", note: "Too tight", lines: [{ lineId: order.lines[0]!.id, quantity: 1 }] });
    expect(asked.statusCode).toBe(200);
    expect(asked.json().data.return).toMatchObject({ status: "requested", tripPaidBy: "customer", tripFee: DELIVERY, amount: 49_900 - DELIVERY });
    expect((await call("POST", `/shop/orders/${order.id}/return`, customer.token, { reason: "other" })).json().error.message).toBe("You've asked for a return already.");
    // Up to three photos of what arrived, for the customer, the shop and Ruxstar only.
    const photosAt = `/shop/orders/${order.id}/return/photos`;
    const send = (token: string, payload: Buffer = photo) => stack.app.inject({ method: "POST", url: `/v1${photosAt}`, headers: web(token, { "content-type": "image/jpeg", "idempotency-key": randomUUID() }), payload });
    expect((await send(owner.token)).statusCode).toBe(404);
    expect((await send(customer.token, Buffer.from("not a photo"))).statusCode).toBe(422);
    const shots = await Promise.all([1, 2, 3, 4].map(() => send(customer.token)));
    expect(shots.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 409]);
    const seen = (await call("GET", photosAt, customer.token)).json().data;
    expect(seen).toMatchObject({ canAdd: false });
    expect(seen.photos).toHaveLength(3);
    expect((await call("GET", `/shop/desk/orders/${order.id}/return/photos`, owner.token)).json().data.photos).toHaveLength(3);
    expect((await call("GET", `/ruxstar/shop/orders/${order.id}/return/photos`, admin.token)).json().data.photos).toHaveLength(3);
    const nosy = await person();
    expect((await call("GET", photosAt, nosy.token)).statusCode).toBe(404);
    expect((await call("GET", `/shop/desk/orders/${order.id}/return/photos`, nosy.token)).statusCode).toBeGreaterThanOrEqual(403);
    const link = new URL(seen.photos[0].url);
    expect((await stack.app.inject({ url: link.pathname + link.search })).headers["content-type"]).toBe("image/jpeg");
    expect((await stack.app.inject({ url: link.pathname + link.search.replace(/t=[^&]+/, "t=wrong") })).statusCode).toBe(401);
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { releaseAt: new Date(Date.now() - 1000) } });
    expect((await sweep()).json()).toMatchObject({ shopReleases: 0 });
    expect((await call("GET", `/shop/desk/orders/${order.id}`, owner.token)).json().data).toMatchObject({ payout: "return" });

    expect((await call("POST", `/shop/desk/orders/${order.id}/return/decide`, owner.token, { decision: "reject" })).statusCode).toBe(400);
    expect((await call("POST", `/shop/desk/orders/${order.id}/return/decide`, owner.token, { decision: "approve" })).json().data.return.status).toBe("approved");
    const refunded = (await call("POST", `/shop/desk/orders/${order.id}/return/received`, owner.token, {})).json().data;
    expect(refunded).toMatchObject({ return: { status: "refunded" }, refunds: [{ kind: "return", amount: 49_900 - DELIVERY, status: "done" }], payout: "released" });
    expect((await invoicesOf(order.id)).filter((d) => d.kind === "credit_note").map((d) => d.totals.total)).toEqual([49_900 - DELIVERY]);
    const share = 99_800 + DELIVERY - 9_980 - (49_900 - 4_990 - DELIVERY);
    expect(await balanceOf(owner)).toEqual({ pending: 0, withdrawable: share });

    const wrong = await paid(customer, bizId, { lines });
    await moveAll(owner, wrong.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    const shopPays = (await call("POST", `/shop/orders/${wrong.id}/return`, customer.token, { reason: "wrong_item" })).json().data.return;
    expect(shopPays).toMatchObject({ tripPaidBy: "shop", tripFee: 0, amount: 99_800 });
    const ruled = await call("POST", `/ruxstar/shop/orders/${wrong.id}/return`, admin.token, { decision: "refund", note: "The shop sent a different print." });
    expect(ruled.json().data).toMatchObject({ return: { status: "refunded", decision: { by: "staff" } }, refunded: 99_800 });

    const late = await paid(customer, bizId, { lines: [{ ...lines[0]!, quantity: 1 }] });
    await moveAll(owner, late.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(late.id) }, { $set: { returnUntil: new Date(Date.now() - 1000) } });
    expect((await call("POST", `/shop/orders/${late.id}/return`, customer.token, { reason: "damaged" })).json().error.message).toBe("Returns close 2 days after delivery.");
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["shop_order.return_request", "shop_order.return_decide", "shop_order.return_refund"] } })).toBe(5);
  }, 90_000);

  /** Delivery verified and online in Hyderabad. */
  async function partner(name: string) {
    const user = await person({ name });
    await stack.db.kycCases.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      track: "delivery",
      status: "approved",
      rejections: 0,
      steps: { licence: { number: `TS09${String(n++).padStart(11, "0")}`, photo: null, at: new Date() }, vehicle: { type: "bike", number: "TS09AB1234", photo: null, at: new Date() } },
      submittedAt: new Date(),
      review: null,
      ...stamp(),
    } as never);
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { "roles.delivery": true, "kyc.delivery": "approved" } });
    expect((await call("POST", "/delivery/online", user.token, { online: true, city: "Hyderabad" })).json().data.online).toBe(true);
    return user;
  }

  it("hands a packed order to Ruxstar riders like print: offered in the city, picked up, delivered with the customer's code", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const rider = await partner("Suresh");
    const pay = rateFor(DEFAULT_RIDER_RATE, roadKm(SHOP_POINT, DROP_POINT));
    const order = await paid(customer, bizId, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 2 }] });

    expect((await call("GET", `/shop/desk/orders/${order.id}/delivery`, owner.token)).json().data).toMatchObject({ canAssign: false, reason: "Pack the order first." });
    await moveAll(owner, order.id, ["accepted", "packed"]);
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { deliveryEnabled: false } });
    expect((await call("GET", `/shop/desk/orders/${order.id}/delivery`, owner.token)).json().data.partner).toMatchObject({ available: false, reason: "Ruxstar delivery partners aren't available for local shops yet." });
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { deliveryEnabled: true } });
    expect((await call("GET", `/shop/desk/orders/${order.id}/delivery`, owner.token)).json().data).toMatchObject({ canAssign: true, partner: { available: true, pay, online: 1 } });

    const offered = await call("POST", `/shop/desk/orders/${order.id}/delivery`, owner.token, { carrier: "partner" });
    expect(offered.statusCode).toBe(200);
    expect(offered.json().data.delivery).toMatchObject({ carrier: "partner", status: "offered", pay });
    const offers = (await call("GET", "/delivery/offers", rider.token)).json().data;
    expect(offers).toMatchObject([{ orderNo: order.orderNo, kind: "shop", item: "Cotton T-shirt (S, Red) × 2", itemCount: 2, pay, shop: { name: "Asha Fashions" } }]);
    const jobId = offers[0].id as string;
    const step = (path: string, body?: object) => call("POST", `/delivery/jobs/${jobId}/${path}`, rider.token, body);
    expect((await move(owner, order.id, "out_for_delivery")).json().error.message).toBe("A rider has this delivery. Cancel it first to deliver the order yourself.");

    expect((await step("accept")).json().data.status).toBe("accepted");
    expect((await call("GET", `/delivery/jobs/${jobId}`, rider.token)).json().data).toMatchObject({ kind: "shop", itemCount: 2 });
    expect((await call("GET", "/delivery/jobs", rider.token)).json().data).toMatchObject([{ id: jobId, kind: "shop", itemCount: 2 }]);
    expect((await step("pickup")).json().data.status).toBe("picked_up");
    const tracking = (await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data;
    expect(tracking).toMatchObject({ status: "out_for_delivery", delivery: { carrier: "partner", status: "picked_up", rider: { name: "Suresh" } } });
    const code = tracking.delivery.dropCode as string;
    expect(code).toMatch(/^\d{4}$/);
    expect((await call("POST", `/shop/desk/orders/${order.id}/cancel`, owner.token, { reason: "Changed our mind about it." })).json().error.message).toBe(
      "The rider has it already. Call them if it must come back.",
    );

    await putPhoto(`/delivery/jobs/${jobId}/photo`, rider.token);
    expect((await step("deliver", { code })).json().data.status).toBe("delivered");
    const done = await orderDoc(order.id);
    expect(done).toMatchObject({ status: "delivered", delivery: { status: "delivered" } });
    expect((await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data).toMatchObject({ deliveryRating: null, rateDeliveryUntil: expect.any(String) });
    const rate = (token: string, stars: number) => call("PUT", `/shop/orders/${order.id}/delivery-rating`, token, { stars });
    expect((await rate(owner.token, 5)).json().error.code).toBe("NOT_FOUND");
    for (const stars of [5, 3]) expect((await rate(customer.token, stars)).json().data.deliveryRating).toEqual({ stars, text: null });
    expect(done.releaseAt).not.toBeNull();
    const riderLedger = await stack.db.ledgerEntries.find({ txnId: `rider_pay:${order.id}` }).toArray();
    expect(riderLedger.map((e) => [e.accountId, e.signedPaise]).sort()).toEqual([[`rider:${rider.userId.toHexString()}`, pay], [`vendor:${owner.userId.toHexString()}`, -pay]].sort());
    expect((await call("GET", `/shop/desk/orders/${order.id}`, owner.token)).json().data).toMatchObject({ vendorShare: 99_800 + DELIVERY - 9_980 - pay, delivery: { status: "delivered", pay } });
    const earnings = (await call("GET", "/delivery/earnings", rider.token)).json().data;
    expect(earnings).toMatchObject({
      balance: { pending: pay },
      recent: [{ jobId, kind: "shop", itemCount: 2 }],
      upcoming: [{ orderId: order.id, kind: "shop", itemCount: 2, amount: pay }],
    });
    const lines = (await call("GET", "/delivery/earnings/statement", rider.token)).json().data;
    expect(lines).toMatchObject([{ kind: "earned", amount: pay, order: { id: order.id, kind: "shop", itemCount: 2 } }]);
    expect((await call("GET", "/vendor/payments/statement", owner.token)).json().data[0]).toMatchObject({ kind: "delivery", module: "shop", amount: -pay });
  }, 90_000);

  it("lets Ruxstar staff send a packed shop order again after its rider gave up, and leaves pickup orders out", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const rider = await partner("Suresh");
    const lines = [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }];
    const order = await paid(customer, bizId, { lines });
    await moveAll(owner, order.id, ["accepted", "packed"]);
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { deliveryEnabled: true } });
    const path = `/ruxstar/deliveries/shop/${order.id}`;
    const list = async (status: string) =>
      (await call("GET", `/ruxstar/deliveries?status=${status}`, admin.token)).json().data.filter((d: { id: string }) => d.id === order.id);

    expect(await list("waiting")).toHaveLength(1);
    expect((await call("GET", `/ruxstar/deliveries/grocery/${order.id}`, admin.token)).statusCode).toBe(404);
    expect((await call("POST", `${path}/assign`, admin.token, { carrier: "partner" })).json().data.trip).toMatchObject({ status: "offered", carrier: "partner" });
    const jobId = (await stack.db.shopOrders.findOne({ _id: new ObjectId(order.id) }))!.delivery!.jobId.toHexString();
    await call("POST", `/delivery/jobs/${jobId}/accept`, rider.token);
    expect((await call("POST", `/delivery/jobs/${jobId}/cancel`, rider.token, { reason: "Tyre puncture" })).statusCode).toBe(200);
    expect(await list("stopped")).toMatchObject([{ kind: "shop", orderStatus: "packed", trip: { status: "cancelled", cancel: { by: "rider", reason: "Tyre puncture" } } }]);
    expect((await call("POST", `${path}/assign`, admin.token, { carrier: "partner" })).statusCode).toBe(200);
    expect(await stack.db.deliveryJobs.countDocuments({ orderId: new ObjectId(order.id), status: { $in: ["offered", "accepted", "picked_up"] } })).toBe(1);
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { method: "pickup" } });
    expect(await list("moving")).toEqual([]);
  }, 90_000);

  it("sends a packed shop order by courier, and starts the return time when the team marks it delivered", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const order = await paid(customer, bizId, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }] });
    const path = `/ruxstar/deliveries/shop/${order.id}`;
    const ids = async (query: string) => (await call("GET", `/ruxstar/deliveries?${query}`, admin.token)).json().data.map((d: { id: string }) => d.id);
    const slip = { name: "Delhivery", reference: "DL-556677" };
    expect(await ids("status=new&kind=shop")).toContain(order.id);
    expect(await ids("status=new&kind=grocery")).not.toContain(order.id);
    expect((await call("POST", `${path}/courier`, admin.token, slip)).statusCode).toBe(409);
    await moveAll(owner, order.id, ["accepted", "packed"]);
    expect((await call("POST", `${path}/courier`, admin.token, slip)).json().data).toMatchObject({ orderStatus: "out_for_delivery", courier: { ...slip, trackingUrl: null } });
    expect(await ids("status=moving&kind=shop")).toContain(order.id);
    expect((await call("GET", `/shop/desk/orders/${order.id}`, owner.token)).json().data.courier).toMatchObject(slip);
    expect((await call("POST", `${path}/courier-delivered`, admin.token)).json().data.orderStatus).toBe("delivered");
    const seen = (await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data;
    expect(seen).toMatchObject({ status: "delivered", canReturn: true, courier: slip, price: { total: order.price.total } });
    expect(seen.timeline.filter((t: { status: string }) => t.status === "delivered")).toHaveLength(1);
  }, 90_000);

  it("lets each product be reviewed after delivery, not before, and rates the product", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const mug = await tee(owner, bizId, { title: "Photo mug", options: [], variants: [{ price: 29_900, stock: 10 }] });
    const customer = await person();
    const order = await paid(customer, bizId, {
      lines: [
        { productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 },
        { productId: p.id, variantId: variant(p, "S", "Blue").id, quantity: 1 },
        { productId: mug.id, variantId: mug.variants[0]!.id, quantity: 1 },
      ],
    });
    const review = (productId: string, body: object) => call("PUT", `/shop/orders/${order.id}/products/${productId}/review`, customer.token, body);
    const early = await review(p.id, { rating: 5 });
    expect(early.statusCode).toBe(409);
    expect(early.json().error.message).toBe("You can review what you bought once it's delivered.");

    await moveAll(owner, order.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    const view = (await call("GET", `/shop/orders/${order.id}`, customer.token)).json().data;
    expect(view.reviewable).toMatchObject([
      { productId: p.id, title: "Cotton T-shirt", canReview: true },
      { productId: mug.id, title: "Photo mug", canReview: true },
    ]);
    const written = await review(p.id, { rating: 4, text: "Good fit" });
    expect(written.json().data).toMatchObject({ rating: 4, orderId: order.id, module: "shop", listing: { type: "product", id: p.id } });
    expect((await review(mug.id, { rating: 2 })).statusCode).toBe(200);
    expect((await call("PUT", `/shop/orders/${order.id}/products/${new ObjectId().toHexString()}/review`, customer.token, { rating: 3 })).statusCode).toBe(404);

    expect((await anon(`/shop/products/${p.id}`)).json().data.rating).toEqual({ average: null, count: 1 });
    expect((await anon(`/shop/products/${p.id}/reviews`)).json().data).toMatchObject([{ rating: 4, text: "Good fit", product: "Cotton T-shirt" }]);
    expect((await anon(`/shop/${bizId}/reviews`)).json().data).toHaveLength(2);
    expect((await anon(`/shop/${bizId}`)).json().data.rating).toEqual({ average: null, count: 2 });
    expect((await call("DELETE", `/shop/orders/${order.id}/products/${mug.id}/review`, customer.token)).statusCode).toBe(200);
    expect((await anon(`/shop/${bizId}`)).json().data.rating.count).toBe(1);
  }, 60_000);

  it("shows shops and products signed out, by city, and hides them while the module is off", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    expect((await anon("/shop/rules")).json().data).toMatchObject({ returnDays: 2, maxOptions: 2, releaseHours: 48, holdMinutes: 15, commissionBps: 1000, platformFee: 500 });
    expect((await anon("/shop?city=hyderabad")).json().data).toMatchObject([{ id: bizId, name: "Asha Fashions", type: "clothing", delivery: true, pickup: true }]);
    expect((await anon("/shop?city=Pune")).json().data).toEqual([]);
    expect((await anon(`/shop/${bizId}`)).json().data).toMatchObject({ canOrder: true, returnDays: 2, setup: { deliveryFee: FEE, returns: true }, products: 1 });
    expect((await anon("/shop/products?city=Hyderabad")).json().data).toMatchObject([{ id: p.id, priceFrom: 49_900, business: { id: bizId } }]);
    expect((await anon(`/shop/products?shop=${bizId}&q=cotton`)).json().data).toHaveLength(1);
    // The Shopping page: by kind of shop, price, and the shop's name.
    const found = async (query: string) => ((await anon(`/shop/products?${query}`)).json().data as { id: string }[]).map((x) => x.id);
    expect(await found("type=clothing&priceMin=40000&priceMax=50000&inStock=true")).toEqual([p.id]);
    expect(await found("type=electronics")).toEqual([]);
    expect(await found("priceMax=40000")).toEqual([]);
    expect(await found("priceMin=50000")).toEqual([]);
    expect(await found("q=asha")).toEqual([p.id]);
    expect(await found(`shop=${bizId}&q=asha`)).toEqual([]);
    const detail = (await anon(`/shop/products/${p.id}`)).json().data;
    expect(detail).toMatchObject({ canOrder: true, options: [{ name: "Size" }, { name: "Colour" }], delivery: true });
    expect(detail.variants).toHaveLength(3);

    await call("PATCH", `/vendor/products/${p.id}`, owner.token, { status: "hidden" });
    expect((await anon(`/shop/products/${p.id}`)).statusCode).toBe(404);
    await call("PATCH", `/vendor/products/${p.id}`, owner.token, { status: "live" });

    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { live: false } });
    forgetModuleState();
    expect((await anon("/shop")).json().data).toEqual([]);
    expect((await anon("/shop/products")).json().data).toEqual([]);
  }, 60_000);

  it("lets the console list shops and products, take a product down, set the rules and decide returns, all audited", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    expect((await call("GET", "/ruxstar/shop/stores", admin.token)).json().data).toMatchObject([{ id: bizId, products: 1, orders: 0, suspended: false }]);
    expect((await call("GET", `/ruxstar/shop/stores/${bizId}`, admin.token)).json().data).toMatchObject({ setup: { delivery: true }, openOrders: 0 });
    expect((await call("GET", `/ruxstar/shop/products?shop=${bizId}`, admin.token)).json().data).toHaveLength(1);

    const down = await call("POST", `/ruxstar/shop/products/${p.id}/take-down`, admin.token, { reason: "Counterfeit brand logo." });
    expect(down.json().data).toMatchObject({ status: "removed", removal: { reason: "Counterfeit brand logo." } });
    expect((await anon(`/shop/products/${p.id}`)).statusCode).toBe(404);
    expect((await call("PATCH", `/vendor/products/${p.id}`, owner.token, { title: "Cotton tee" })).json().error.message).toBe("Ruxstar took this product down, so it can't be changed.");
    expect((await call("POST", `/ruxstar/shop/products/${p.id}/take-down`, admin.token, { reason: "Counterfeit brand logo." })).statusCode).toBe(409);
    expect(await stack.db.notifications.countDocuments({ userId: owner.userId, title: "Ruxstar took down Cotton T-shirt" })).toBe(1);
    expect(await stack.db.auditLogs.countDocuments({ action: "shop_product.take_down" })).toBe(1);

    const rules = await stack.app.inject({ method: "PATCH", url: "/v1/ruxstar/modules/shop", headers: web(admin.token, { "idempotency-key": randomUUID() }), payload: { shopRules: { returnDays: 3, holdMinutes: 10 } } });
    expect(rules.statusCode).toBe(200);
    expect(rules.json().data.shopRules).toMatchObject({ returnDays: 3, holdMinutes: 10, maxOptions: 2, releaseHours: 48 });
    expect((await anon("/shop/rules")).json().data).toMatchObject({ returnDays: 3 });
    const wrong = await stack.app.inject({ method: "PATCH", url: "/v1/ruxstar/modules/events", headers: web(admin.token, { "idempotency-key": randomUUID() }), payload: { shopRules: { returnDays: 3 } } });
    expect(wrong.json().error.message).toBe("Shop rules are set on the shop module.");

    const fresh = await tee(owner, bizId, { title: "Linen shirt" });
    const customer = await person();
    const order = await paid(customer, bizId, { lines: [{ productId: fresh.id, variantId: variant(fresh, "S", "Red").id, quantity: 1 }] });
    await moveAll(owner, order.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    const doc = await orderDoc(order.id);
    expect(doc.returnUntil!.getTime() - doc.deliveredAt!.getTime()).toBe(3 * DAY);
    expect(doc.releaseAt!.getTime() - doc.deliveredAt!.getTime()).toBe(3 * DAY);
    await call("POST", `/shop/orders/${order.id}/return`, customer.token, { reason: "damaged" });
    await call("POST", `/shop/desk/orders/${order.id}/return/decide`, owner.token, { decision: "reject", note: "It left the shop in perfect shape." });
    expect((await call("GET", "/ruxstar/shop/orders?returns=rejected", admin.token)).json().data).toMatchObject([{ id: order.id, return: { status: "rejected" } }]);
    const approved = await call("POST", `/ruxstar/shop/orders/${order.id}/return`, admin.token, { decision: "approve", note: "The photos show a torn seam." });
    expect(approved.json().data.return).toMatchObject({ status: "approved", decision: { by: "staff" } });
    expect(await stack.db.auditLogs.countDocuments({ action: "shop_order.return_decide" })).toBe(2);
  }, 90_000);

  it("audits Ruxstar cancelling an order that isn't paid yet, once", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const customer = await person();
    const order = (await place(customer, bizId, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }] })).json().data.order;
    expect(order.status).toBe("awaiting_payment");

    const key = randomUUID();
    const cancel = () =>
      stack.app.inject({ method: "POST", url: `/v1/ruxstar/shop/orders/${order.id}/cancel`, headers: web(admin.token, { "idempotency-key": key }), payload: { reason: "Suspected card fraud." } });
    const done = await cancel();
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().data).toMatchObject({ status: "cancelled", cancellation: { by: "staff", reason: "Suspected card fraud." } });
    expect((await cancel()).headers["idempotent-replayed"]).toBe("true");

    const entries = await stack.db.auditLogs.find({ action: "shop_order.cancel", "target.id": new ObjectId(order.id) }).toArray();
    expect(entries).toMatchObject([
      { actor: { id: admin.userId, kind: "admin" }, scope: { module: "shop" }, diff: { status: { from: "awaiting_payment", to: "cancelled" }, reason: { to: "Suspected card fraud." } } },
    ]);
  }, 60_000);

  it("gives the team store permissions one by one", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const staff = await person({ name: "Meena" });
    await stack.db.employments.insertOne({
      _id: new ObjectId(),
      businessId: new ObjectId(bizId),
      module: "shop",
      ownerId: owner.userId,
      userId: staff.userId,
      status: "active",
      current: true,
      permissions: ["store.orders", "store.stock"],
      invitedBy: owner.userId,
      invitedAt: new Date(),
      expiresAt: new Date(Date.now() + DAY),
      joinedAt: new Date(),
      endedAt: null,
      endedBy: null,
      ...stamp(),
    });
    const customer = await person();
    const order = await paid(customer, bizId, { lines: [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }] });
    expect((await call("GET", "/shop/desk/stores", staff.token)).json().data).toMatchObject([{ id: bizId, owner: false, permissions: ["store.orders", "store.stock"], open: 1 }]);
    expect((await call("GET", `/shop/desk/orders/${order.id}`, staff.token)).json().data.status).toBe("paid");
    expect((await move(staff, order.id, "accepted")).statusCode).toBe(403);
    expect((await call("PUT", `/shop/desk/products/${p.id}/stock`, staff.token, { variants: [{ variantId: variant(p, "S", "Blue").id, stock: 9 }] })).statusCode).toBe(200);
    expect((await call("PATCH", `/shop/desk/products/${p.id}`, staff.token, { title: "Tee" })).statusCode).toBe(403);
    expect(await stack.db.notifications.countDocuments({ userId: staff.userId, type: "shop.ordered" })).toBe(1);
  }, 60_000);

  it("keeps an order paid for after its hold ran out, when what it held is still free", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const p = await tee(owner, bizId);
    const v = variant(p, "M", "Red");
    const before = await stockOf(p, "M", "Red");
    const { order } = (await place(await person(), bizId, { lines: [{ productId: p.id, variantId: v.id, quantity: 1 }] })).json().data;
    expect(await paysLate(stack, "shop", order.id)).toEqual({ expired: "cancelled", status: "paid", refunds: 0, txns: 1 });
    expect(await stockOf(p, "M", "Red")).toBe(before! - 1);
  });

  it("refuses delivery outside Ruxstar's areas before payment when the shop has no delivery of its own, and still takes pickup", async () => {
    const owner = await vendor();
    const bizId = await store(owner, { ownDelivery: false });
    const customer = await person();
    const p = await tee(owner, bizId);
    const lines = [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }];
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { live: true, areas: ["vijayawada"] } });
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { deliveryEnabled: true } });
    const before = await stockOf(p, "S", "Red");
    const refused = await place(customer, bizId, { lines });
    expect(refused.json().error.message).toBe("Asha Fashions can't deliver to this address. Choose pickup instead.");
    expect(await stockOf(p, "S", "Red")).toBe(before);
    expect((await place(customer, bizId, { lines, method: "pickup", address: undefined })).statusCode).toBe(201);
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { areas: ["500084"] } });
    expect((await place(customer, bizId, { lines })).statusCode).toBe(201);
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $unset: { areas: "" } });
    expect((await call("GET", `/vendor/businesses/${bizId}/shop`, owner.token)).json().data.ownDelivery).toBe(false);
  }, 60_000);

  it("requires a delivery location, refreshes the quote for a gate, and still takes an older app's address when it geocodes", async () => {
    const owner = await vendor();
    const bizId = await store(owner, { radiusKm: 1 });
    const customer = await person();
    const p = await tee(owner, bizId);
    const lines = [{ productId: p.id, variantId: variant(p, "S", "Red").id, quantity: 1 }];
    const typed = { name: ADDRESS.name, phone: ADDRESS.phone, line: "Hostel block C", city: "Hyderabad", pincode: "500084" };
    const { name: _name, phone: _phone, ...where } = typed;
    const missing = await place(customer, bizId, { lines, address: typed });
    expect(missing.json().error.message).toBe("We couldn't find this address on the map. Add a pin so a rider can reach you.");

    stack.places.set("Hostel block C, Hyderabad, 500084", { lat: 17.9, lng: 78.9 });
    const far = await call("POST", `/shop/${bizId}/quote`, customer.token, { method: "delivery", lines, address: where });
    expect(far.json().error.message).toContain("delivers up to 1 km");

    stack.places.set("Hostel block C, North gate, Hyderabad, 500084", SHOP_POINT);
    const near = await call("POST", `/shop/${bizId}/quote`, customer.token, { method: "delivery", lines, address: { ...where, landmark: "North gate" } });
    expect(near.json().data.deliveryKm).toBe(1);

    const placed = await place(customer, bizId, { lines, address: { ...typed, landmark: "North gate" } });
    expect(placed.statusCode).toBe(201);
    const id = placed.json().data.order.id as string;
    expect((await call("GET", `/shop/orders/${id}`, customer.token)).json().data.address.landmark).toBe("North gate");

    const { point: _point, ...legacy } = ADDRESS;
    stack.places.set(`${legacy.line}, ${legacy.city}, ${legacy.pincode}`, SHOP_POINT);
    expect((await place(customer, bizId, { lines, address: legacy })).statusCode).toBe(201);
  }, 60_000);
});
