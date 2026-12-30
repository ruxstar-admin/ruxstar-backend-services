import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const BACK = "https://ruxstar.com/orders";
const LOCATION = { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" };
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Madhapur", city: "Hyderabad", pincode: "500081" };
const PAID = { print: "placed", shop: "paid" } as const;

describe("vendor dashboard", () => {
  let stack: Stack;
  let photo: Buffer;
  let pdf: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#8a6a40" } }).jpeg().toBuffer();
    const doc = await PDFDocument.create();
    doc.addPage();
    pdf = Buffer.from(await doc.save());
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.podOrders.deleteMany({}),
      stack.db.shopOrders.deleteMany({}),
      stack.db.shopProducts.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.notifications.deleteMany({}),
    ]);
    for (const module of ["pod", "shop"] as const) {
      await stack.db.moduleSettings.updateOne({ module }, { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 }, $unset: { gstinRequired: "" } }, { upsert: true });
    }
    forgetModuleState();
  });

  const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });
  const get = async (url: string, token: string) => {
    const res = await call("GET", url, token);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  async function person(vendor = false): Promise<User> {
    const user = await signIn(stack, vendor ? { vendor: true } : {});
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: vendor ? "Asha Rao" : "Kiran Das", "kyc.base": "approved" } });
    return user;
  }

  async function business(owner: User, module: "pod" | "shop", name: string) {
    const created = await call("POST", "/vendor/businesses", owner.token, { module, type: module === "pod" ? "print_shop" : "clothing", name, phone: "9876543210", location: LOCATION });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    if (module === "pod") {
      const set = await call("PATCH", `/vendor/businesses/${id}/pod`, owner.token, { products: ["tshirts"], cities: ["Hyderabad"], prices: [{ product: "tshirts", basePrice: 30_000 }] });
      expect(set.statusCode, set.body).toBe(200);
    }
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    if (module === "shop") expect((await call("PUT", `/vendor/businesses/${id}/shop`, owner.token, { delivery: false, pickup: true })).statusCode).toBe(200);
    return id;
  }

  async function pay(checkoutUrl: string, status: string) {
    const url = new URL(checkoutUrl);
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status });
  }

  async function printOrder(customer: User, shopId: string) {
    const file = await stack.app.inject({ method: "POST", url: "/v1/pod/files", headers: web(customer.token, { "content-type": "application/pdf", "x-file-name": "design.pdf" }), payload: pdf });
    const res = await call("POST", "/pod/orders", customer.token, { shopId, product: "tshirts", options: { size: "M" }, quantity: 2, fileIds: [file.json().data.id], address: ADDRESS, returnTo: BACK });
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl, PAID.print);
    return res.json().data.order as { id: string; orderNo: number };
  }

  async function product(owner: User, bizId: string) {
    const res = await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, {
      title: "Cotton T-shirt",
      description: "Soft combed cotton.",
      options: [{ name: "Size", values: ["S", "M"] }],
      variants: [{ values: ["S"], price: 49_900, stock: 9 }, { values: ["M"], price: 49_900, stock: 9 }],
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as { id: string; variants: { id: string }[] };
  }

  async function shopOrder(customer: User, businessId: string, p: { id: string; variants: { id: string }[] }) {
    const res = await call("POST", `/shop/${businessId}/orders`, customer.token, { lines: [{ productId: p.id, variantId: p.variants[0]!.id, quantity: 1 }], method: "pickup", returnTo: BACK });
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl, PAID.shop);
    return res.json().data.order as { id: string; orderNo: number };
  }

  type Sale = { kind: string; print: { id: string } | null; store: { id: string } | null };
  const idsOf = (body: { data: Sale[] }) => body.data.map((s) => (s.print ?? s.store)!.id);

  it("lists print and local shop orders together, by status, business and day", async () => {
    const owner = await person(true);
    const customer = await person();
    const prints = await business(owner, "pod", "Print Hub");
    const shop = await business(owner, "shop", "Coal And Crave");
    const p = await product(owner, shop);
    const first = await printOrder(customer, prints);
    const second = await shopOrder(customer, shop, p);
    const third = await printOrder(customer, prints);
    const on = (id: string, at: string) => {
      const set = { $set: { createdAt: new Date(at) } };
      return Promise.all([stack.db.podOrders.updateOne({ _id: new ObjectId(id) }, set), stack.db.shopOrders.updateOne({ _id: new ObjectId(id) }, set)]);
    };
    // 11:30 pm and half past midnight in India, either side of the 11th.
    await on(first.id, "2026-12-10T18:00:00Z");
    await on(second.id, "2026-12-10T19:00:00Z");
    await on(third.id, "2026-12-12T06:00:00Z");
    const all = (query = "") => get(`/vendor/orders/all${query}`, owner.token);

    const everything = await all();
    expect(idsOf(everything)).toEqual([third.id, second.id, first.id]);
    expect(everything.data.map((s: Sale) => s.kind)).toEqual(["print", "shop", "print"]);
    expect(everything.meta.nextCursor).toBeNull();

    const pageOne = await all("?limit=2");
    expect(idsOf(pageOne)).toEqual([third.id, second.id]);
    const pageTwo = await all(`?limit=2&cursor=${pageOne.meta.nextCursor}`);
    expect(idsOf(pageTwo)).toEqual([first.id]);
    expect(pageTwo.meta.nextCursor).toBeNull();

    expect(idsOf(await all(`?business=${shop}`))).toEqual([second.id]);
    expect(idsOf(await all(`?business=${prints}&view=new`))).toEqual([third.id, first.id]);
    expect(idsOf(await all("?from=2026-12-11&to=2026-12-11"))).toEqual([second.id]);
    expect(idsOf(await all("?to=2026-12-10"))).toEqual([first.id]);
    expect(idsOf(await all("?from=2026-12-11&to=2026-12-12"))).toEqual([third.id, second.id]);
    const reversed = await call("GET", "/vendor/orders/all?from=2026-12-12&to=2026-12-10", owner.token);
    expect(reversed.statusCode).toBe(400);
    expect(reversed.json().error.message).toBe("The end date is before the start date.");

    await stack.db.shopOrders.updateOne({ _id: new ObjectId(second.id) }, { $set: { status: "delivered" } });
    expect(idsOf(await all("?view=past"))).toEqual([second.id]);
    expect(idsOf(await all("?view=new"))).toEqual([third.id, first.id]);

    const other = await person(true);
    expect((await get("/vendor/orders/all", other.token)).data).toEqual([]);
    expect((await get(`/vendor/orders/all?business=${shop}`, other.token)).data).toEqual([]);
    expect((await call("GET", "/vendor/orders/all", customer.token)).statusCode).toBe(403);

    // The dashboard's counts are the same lists.
    const counts = async (query = "") => (await get(`/vendor/orders/counts${query}`, owner.token)).data;
    expect(await counts()).toEqual({ new: 2, active: 0 });
    expect((await call("POST", `/vendor/orders/${third.id}/status`, owner.token, { status: "accepted" })).statusCode).toBe(200);
    expect(await counts()).toEqual({ new: 1, active: 1 });
    expect(await counts(`?business=${shop}`)).toEqual({ new: 0, active: 0 });
    expect((await get("/vendor/orders/counts", other.token)).data).toEqual({ new: 0, active: 0 });
  }, 90_000);

  it("queues what needs doing, overdue first, and drops it once done", async () => {
    const owner = await person(true);
    const customer = await person();
    const prints = await business(owner, "pod", "Print Hub");
    const shop = await business(owner, "shop", "Coal And Crave");
    const order = await printOrder(customer, prints);
    const sale = await shopOrder(customer, shop, await product(owner, shop));
    const at = (hours: number) => new Date(Date.now() + hours * 3_600_000);
    const gigShop = new ObjectId();
    const gig = { vendorId: owner.userId, businessId: gigShop, businessName: "Asha Designs", createdAt: new Date() };
    await stack.db.gigOrders.insertMany([
      { ...gig, _id: new ObjectId(), orderNo: 71, status: "in_progress", dueAt: at(-2), payment: { gatewayOrderId: "g71" } },
      { ...gig, _id: new ObjectId(), orderNo: 72, status: "in_progress", dueAt: at(72), payment: { gatewayOrderId: "g72" } },
    ] as never);
    await stack.db.payouts.insertOne({ _id: new ObjectId(), vendorId: owner.userId, amount: 100, status: "failed", transferId: "t-failed", createdAt: new Date() } as never);

    const queue = async (query = "") => (await get(`/vendor/todo${query}`, owner.token)).data as { total: number; items: { id: string; kind: string; title: string; business: string | null; overdue: boolean }[] };
    const all = await queue();
    expect(all.total).toBe(4);
    expect(all.items[0]).toMatchObject({ kind: "deliver", title: "Order #71", business: "Asha Designs", overdue: true });
    expect(all.items.slice(1, 3).map((i) => i.kind)).toEqual(["accept", "accept"]);
    expect(all.items[3]).toMatchObject({ kind: "payout", overdue: false });
    expect((await queue(`?business=${shop}`)).items.map((i) => i.id)).toEqual([sale.id]);

    await call("POST", `/vendor/orders/${order.id}/status`, owner.token, { status: "accepted" });
    expect((await queue()).items.map((i) => i.id)).not.toContain(order.id);
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(sale.id) }, { $set: { status: "packed", auto: { state: "stuck", tried: [], why: null, at: new Date() } } });
    expect((await queue(`?business=${shop}`)).items).toMatchObject([{ id: sale.id, kind: "sending" }]);
    await stack.db.payouts.insertOne({ _id: new ObjectId(), vendorId: owner.userId, amount: 100, status: "paid", transferId: "t-paid", createdAt: at(1) } as never);
    expect((await queue()).items.map((i) => i.kind)).not.toContain("payout");
    expect((await get("/vendor/todo", (await person(true)).token)).data).toEqual({ total: 0, items: [] });
    await Promise.all([stack.db.gigOrders.deleteMany({}), stack.db.payouts.deleteMany({})]);
  }, 90_000);

  it("warns at each shop's own low-stock number and clears after a restock", async () => {
    const owner = await person(true);
    const shop = await business(owner, "shop", "Coal And Crave");
    const p = await product(owner, shop);
    const alerts = async () => (await get("/vendor/stock-alerts", owner.token)).data;
    const setStock = (i: number, left: number) => stack.db.shopProducts.updateOne({ _id: new ObjectId(p.id) }, { $set: { [`variants.${i}.stock`]: left } });
    expect(await alerts()).toEqual([]);

    await setStock(0, 5);
    await setStock(1, 0);
    expect(await alerts()).toEqual([
      {
        business: { id: shop, name: "Coal And Crave" },
        module: "shop",
        lowStockAt: 5,
        out: { count: 1, items: [{ product: "Cotton T-shirt", variant: "M", left: 0 }] },
        low: { count: 1, items: [{ product: "Cotton T-shirt", variant: "S", left: 5 }] },
      },
    ]);
    const listed = async (stock: string) => (await get(`/shop/desk/stores/${shop}/products?stock=${stock}`, owner.token)).data.length;
    expect([await listed("low"), await listed("out")]).toEqual([1, 1]);
    const saved = await call("PUT", `/vendor/businesses/${shop}/shop`, owner.token, { lowStockAt: 4 });
    expect(saved.json().data.lowStockAt).toBe(4);
    expect((await alerts())[0].low.count).toBe(0);
    expect(await listed("low")).toBe(0);
    // Saving anything else keeps the number.
    expect((await call("PUT", `/vendor/businesses/${shop}/shop`, owner.token, { minOrder: 10_000 })).json().data.lowStockAt).toBe(4);
    await setStock(1, 9);
    expect(await alerts()).toEqual([]);
    expect((await get(`/shop/${shop}`, owner.token)).data.setup).not.toHaveProperty("lowStockAt");
  }, 90_000);

  it("shows each kind of business its own numbers and what is coming up", async () => {
    const owner = await person(true);
    const at = (hours: number) => new Date(Date.now() + hours * 3_600_000);
    const shops = { events: new ObjectId(), stays: new ObjectId(), turf: new ObjectId() };
    await stack.db.businesses.insertMany(
      Object.entries(shops).map(([module, _id], i) => ({ _id, ownerId: owner.userId, module, name: `My ${module}`, status: "live", open: true, photos: [], createdAt: new Date(2026, 0, i + 1) })) as never,
    );
    const event = new ObjectId();
    await stack.db.events.insertMany([
      { _id: event, businessId: shops.events, vendorId: owner.userId, title: "Launch night", status: "live", startsAt: at(30), endsAt: at(33), tiers: [{ id: "a", name: "Entry", price: 0, capacity: 40, left: 28 }] },
      { _id: new ObjectId(), businessId: shops.events, vendorId: owner.userId, title: "Called off", status: "cancelled", startsAt: at(31), endsAt: at(33), tiers: [] },
    ] as never);
    const room = new ObjectId();
    const beds = [new ObjectId(), new ObjectId(), new ObjectId()];
    await stack.db.staysRooms.insertOne({ _id: room, businessId: shops.stays, status: "live", name: "Room 1" } as never);
    await stack.db.staysBeds.insertMany(beds.map((_id, i) => ({ _id, roomId: room, businessId: shops.stays, label: `B${i + 1}`, status: "open", seq: i + 1, order: i })) as never);
    const stay = { vendorId: owner.userId, businessId: shops.stays, propertyName: "Sunrise PG", roomName: "Room 1", customerName: "Kiran Das", until: null };
    const checkIn = new ObjectId();
    await stack.db.staysReservations.insertMany([
      { ...stay, _id: new ObjectId(), orderNo: 1, bedIds: [beds[0]], bedLabels: ["B1"], status: "moved_in", from: at(-240), payment: { gatewayOrderId: "s1" } },
      { ...stay, _id: checkIn, orderNo: 2, bedIds: [beds[1]], bedLabels: ["B2"], status: "confirmed", from: at(72), payment: { gatewayOrderId: "s2" } },
    ] as never);
    const booking = new ObjectId();
    const week = (n: number, hours: number, status: string) => ({ n, startAt: at(hours), endAt: at(hours + 1), status });
    await stack.db.turfBookings.insertOne({
      _id: booking, orderNo: 3, vendorId: owner.userId, businessId: shops.turf, courtName: "Court A", customerName: "Ravi", status: "confirmed",
      firstAt: at(-160), lastEndsAt: at(177), occurrences: [week(1, -160, "booked"), week(2, 8, "cancelled"), week(3, 176, "booked")], payment: { gatewayOrderId: "t3" },
    } as never);

    expect((await get("/vendor/highlights", owner.token)).data).toEqual([
      { module: "events", lines: [{ label: "Upcoming events", value: 1, of: null }, { label: "Tickets sold", value: 12, of: 40 }] },
      { module: "stays", lines: [{ label: "Beds occupied", value: 1, of: 3 }, { label: "Beds available", value: 2, of: null }] },
      { module: "turf", lines: [{ label: "Slots booked today", value: 0, of: null }, { label: "Slots booked in 7 days", value: 0, of: null }] },
    ]);
    const next = (await get("/vendor/upcoming", owner.token)).data as { module: string; id: string; title: string; detail: string; startsAt: string | null }[];
    expect(next.map((i) => [i.module, i.id, i.title])).toEqual([
      ["events", event.toHexString(), "Launch night"],
      ["stays", checkIn.toHexString(), "Kiran Das checks in"],
      ["turf", booking.toHexString(), "Court A"],
    ]);
    expect(next[0]!.detail).toBe("12 tickets sold");
    expect(next[1]!.startsAt).toBeNull();
    expect((await get(`/vendor/upcoming?business=${shops.turf.toHexString()}`, owner.token)).data).toHaveLength(1);
    const other = await person(true);
    expect((await get(`/vendor/upcoming?business=${shops.turf.toHexString()}`, other.token)).data).toEqual([]);
    expect((await get("/vendor/highlights", other.token)).data).toEqual([]);
    await Promise.all([stack.db.events.deleteMany({}), stack.db.staysRooms.deleteMany({}), stack.db.staysBeds.deleteMany({}), stack.db.staysReservations.deleteMany({}), stack.db.turfBookings.deleteMany({})]);
  }, 90_000);

  it("adds up sales and earnings by day and shop, exactly as the statement does", async () => {
    const owner = await person(true);
    const customer = await person();
    const prints = await business(owner, "pod", "Print Hub");
    const shop = await business(owner, "shop", "Coal And Crave");
    const empty = (await get("/vendor/earnings", owner.token)).data;
    expect(empty).toMatchObject({ sales: 0, earnings: 0, orders: 0, businesses: [], today: { sales: 0, orders: 0 } });
    expect(empty.days).toHaveLength(30);

    const print = await printOrder(customer, prints);
    const sale = await shopOrder(customer, shop, await product(owner, shop));
    const declined = await printOrder(customer, prints);
    expect((await call("POST", `/vendor/orders/${declined.id}/status`, owner.token, { status: "rejected", reason: "Out of paper today" })).statusCode).toBe(200);
    // One sale moves to yesterday, a minute before midnight in India.
    const today = empty.to as string;
    const midnight = new Date(`${today}T00:00:00+05:30`).getTime();
    await stack.db.ledgerEntries.updateMany({ "source.id": new ObjectId(sale.id) }, { $set: { at: new Date(midnight - 60_000) } });
    // Money becoming available and a withdrawal change the balance, never what was earned.
    const vendor = `vendor:${owner.userId.toHexString()}`;
    const id = new ObjectId();
    await stack.db.ledgerEntries.insertMany([
      { txnId: `release:${id}`, kind: "release", accountId: vendor, bucket: "withdrawable", signedPaise: 5_000, source: { type: "payout", id }, at: new Date() },
      { txnId: `payout:${id}`, kind: "payout", accountId: vendor, bucket: "withdrawable", signedPaise: -5_000, source: { type: "payout", id }, at: new Date() },
    ]);

    const priceOf = async (which: "podOrders" | "shopOrders", order: string) => (await stack.db[which].findOne({ _id: new ObjectId(order) } as never))!.price.total;
    const [a, b, c] = [await priceOf("podOrders", print.id), await priceOf("shopOrders", sale.id), await priceOf("podOrders", declined.id)];
    const got = (await get("/vendor/earnings", owner.token)).data;
    expect(got).toMatchObject({ sales: a + b + c, orders: 3, today: { sales: a + c, orders: 2 } });
    expect(got.refunds).toBeGreaterThan(0);
    const statement = (await get("/vendor/payments/statement?limit=50", owner.token)).data as { kind: string; amount: number }[];
    const added = statement.filter((l) => ["paid", "refund", "delivery"].includes(l.kind)).reduce((n, l) => n + l.amount, 0);
    expect(got.earnings).toBe(added);
    const sum = (list: { sales: number; earnings: number }[], key: "sales" | "earnings") => list.reduce((n, d) => n + d[key], 0);
    for (const key of ["sales", "earnings"] as const) {
      expect(sum(got.days, key)).toBe(got[key]);
      expect(sum(got.businesses, key)).toBe(got[key]);
    }
    expect(got.days.at(-2).sales).toBe(b);

    const one = (await get(`/vendor/earnings?business=${shop}&from=${today}&to=${today}`, owner.token)).data;
    expect(one).toMatchObject({ sales: 0, earnings: 0, businesses: [], days: [{ day: today, sales: 0, earnings: 0 }] });
    expect((await call("GET", "/vendor/earnings?from=2024-01-01&to=2026-01-01", owner.token)).statusCode).toBe(400);
    expect((await call("GET", `/vendor/earnings?from=${today}&to=2020-01-01`, owner.token)).statusCode).toBe(400);
    expect((await get("/vendor/earnings", (await person(true)).token)).data.sales).toBe(0);
  }, 90_000);

  it("finds orders, products and invoices of your own by number and name", async () => {
    const owner = await person(true);
    const customer = await person();
    const prints = await business(owner, "pod", "Print Hub");
    const shop = await business(owner, "shop", "Coal And Crave");
    const print = await printOrder(customer, prints);
    const sale = await shopOrder(customer, shop, await product(owner, shop));
    const saleNo = (await stack.db.shopOrders.findOne({ _id: new ObjectId(sale.id) }))!.orderNo;
    const find = async (q: string, token = owner.token, extra = "") => (await get(`/vendor/search?q=${encodeURIComponent(q)}${extra}`, token)).data as { kind: string; id: string; title: string; business: string }[];

    for (const q of [String(saleNo), `#${saleNo}`]) expect((await find(q)).filter((f) => f.kind === "order").map((f) => f.id)).toContain(sale.id);
    expect((await find(String(saleNo).slice(1))).map((f) => f.id)).toContain(sale.id);
    expect((await find("cotton t")).map((f) => [f.kind, f.title, f.business])).toEqual([["product", "Cotton T-shirt", "Coal And Crave"]]);
    expect((await find(String(saleNo), owner.token, `&business=${prints}`)).map((f) => f.id)).not.toContain(sale.id);
    expect(await find(".*")).toEqual([]);
    expect(await find("#")).toEqual([]);
    expect(await find(String(saleNo), (await person(true)).token)).toEqual([]);
    const printNo = (await stack.db.podOrders.findOne({ _id: new ObjectId(print.id) }))!.orderNo;
    expect((await find(String(printNo))).filter((f) => f.kind === "order").map((f) => f.id)).toEqual([print.id]);
  }, 90_000);

  it("averages over all reviews and lists the unanswered ones", async () => {
    const owner = await person(true);
    const [a, b] = [await business(owner, "pod", "Print Hub"), await business(owner, "shop", "Coal And Crave")];
    expect((await get("/vendor/reviews/summary", owner.token)).data).toEqual({ average: null, count: 0, unanswered: 0, businesses: [] });
    const review = (shop: string, rating: number, replied: boolean) => ({
      _id: new ObjectId(), orderId: new ObjectId(), orderNo: 1, shopId: new ObjectId(shop), vendorId: owner.userId, customerId: owner.userId, productLabel: "x", rating, text: null, status: "live", editedAt: null,
      reply: replied ? { text: "Thanks", by: owner.userId, at: new Date(), editedAt: null } : null, createdAt: new Date(), updatedAt: new Date(), schemaVersion: 1,
    });
    const waiting = review(b, 1, false);
    await stack.db.reviews.insertMany([review(a, 5, true), review(a, 5, true), review(a, 5, true), waiting, { ...review(a, 1, false), status: "removed" }] as never);
    const all = (await get("/vendor/reviews/summary", owner.token)).data;
    // (5+5+5+1)/4, not the average of 5 and 1.
    expect(all).toMatchObject({ average: 4, count: 4, unanswered: 1 });
    expect(all.businesses).toHaveLength(2);
    expect((await get(`/vendor/businesses/${b}/reviews?unanswered=true`, owner.token)).data.map((r: { id: string }) => r.id)).toEqual([waiting._id.toHexString()]);
    expect((await get(`/vendor/businesses/${a}/reviews?unanswered=true`, owner.token)).data).toEqual([]);
    await stack.db.reviews.deleteMany({});
  }, 60_000);

  it("shares demand near a shop only when enough people and owners are behind it, and names nobody", async () => {
    const owner = await person(true);
    const mine = await business(owner, "pod", "Print Hub");
    const tips = async () => (await get("/vendor/demand", owner.token)).data.tips as { title: string; detail: string }[];
    // The last Saturday, 7 pm in India.
    const today = new Date(Date.now() + 5.5 * 3_600_000);
    const back = ((today.getUTCDay() + 1) % 7) + 7;
    const day = new Date(today.getTime() - back * 86_400_000).toISOString().slice(0, 10);
    const looked = async (shop: string, n: number, offset: number) =>
      stack.db.businessVisits.insertMany(
        Array.from({ length: n }, (_, i) => ({
          _id: new ObjectId(),
          businessId: new ObjectId(shop),
          vendorId: owner.userId,
          day,
          device: (offset + i).toString(16).padStart(32, "0"),
          views: 1,
          firstAt: new Date(`${day}T19:00:00+05:30`),
          at: new Date(`${day}T19:00:00+05:30`),
        })),
      );
    expect(await tips()).toEqual([]);

    const rivals = [await person(true), await person(true), await person(true)];
    const shops = [await business(rivals[0]!, "pod", "Rival One"), await business(rivals[1]!, "pod", "Rival Two")];
    await looked(shops[0]!, 12, 100);
    // Two other owners aren't enough to hide who is who.
    expect(await tips()).toEqual([]);
    shops.push(await business(rivals[2]!, "pod", "Rival Three"));
    const area = await tips();
    expect(area).toHaveLength(1);
    expect(area[0]!.title).toBe("People in Hyderabad look at print shops most on Saturday evening");
    expect(JSON.stringify(area)).not.toContain("Rival");

    await looked(mine, 9, 500);
    expect(await tips()).toHaveLength(1);
    await looked(mine, 1, 600);
    expect((await tips())[0]!.title).toBe("Your page is busiest on Saturday evening");
    expect((await get("/vendor/demand", rivals[0]!.token)).data.tips.map((t: { title: string }) => t.title)).not.toContain("Your page is busiest on Friday evening");
    await stack.db.businessVisits.deleteMany({});
  }, 60_000);

  it("splits new and returning customers and measures visits, without counting refunds or the owner", async () => {
    const owner = await person(true);
    const [x, y, z] = [await person(), await person(), await person()];
    const a = await business(owner, "pod", "Print Hub");
    const b = await business(owner, "pod", "Second Hub");
    const device = (n: string) => n.repeat(32);
    const visit = (shop: string, who: string, token?: string) => stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${shop}/visit`, headers: { "x-client": "web", ...(token ? { authorization: `Bearer ${token}` } : {}) }, payload: { device: device(who) } });
    const visits = async (query = "") => (await get(`/vendor/visits${query}`, owner.token)).data;
    expect(await visits()).toMatchObject({ since: null, views: 0, visitors: 0 });

    // x bought from A long ago; the owner's page is opened by x twice, by someone signed out, and by the owner.
    const old = await printOrder(x, a);
    await stack.db.ledgerEntries.updateMany({ "source.id": new ObjectId(old.id) }, { $set: { at: new Date(Date.now() - 90 * 86_400_000) } });
    expect((await visit(a, "a")).statusCode).toBe(200);
    await visit(a, "a", x.token);
    await visit(a, "c", x.token);
    await visit(a, "b");
    await visit(a, "d", owner.token);
    await visit(b, "e", y.token);
    expect((await visit(a, "Z")).statusCode).toBe(400);

    await printOrder(x, a);
    await printOrder(x, a);
    await printOrder(x, b);
    await printOrder(y, a);
    const refunded = await printOrder(z, a);
    await call("POST", `/vendor/orders/${refunded.id}/status`, owner.token, { status: "rejected", reason: "Out of paper today" });

    const people = (await get("/vendor/customers", owner.token)).data;
    expect(people).toMatchObject({ new: 1, returning: 1 });
    expect(people.businesses.map((r: { name: string; new: number; returning: number }) => [r.name, r.new, r.returning]).sort()).toEqual([["Print Hub", 1, 1], ["Second Hub", 1, 0]]);
    expect((await get(`/vendor/customers?business=${b}`, owner.token)).data).toMatchObject({ new: 1, returning: 0 });

    const got = await visits();
    // x on two devices is one visitor; y visited B but bought at A, which isn't a sale from that visit.
    expect(got).toMatchObject({ since: got.to, views: 5, visitors: 3, buyers: 1 });
    expect(await visits(`?business=${b}`)).toMatchObject({ views: 1, visitors: 1, buyers: 0 });
    expect((await get("/vendor/customers", (await person(true)).token)).data).toMatchObject({ new: 0, returning: 0, businesses: [] });
  }, 120_000);

  it("keeps a half-added business for its vendor until it is created, and scores its setup", async () => {
    const [owner, other] = [await person(true), await person(true)];
    const empty = { name: "", phone: "", description: "", state: "", city: "", doorNo: "", building: "", street: "", area: "", pincode: "", point: null };
    const draft = { module: "pod", type: null, values: { ...empty, name: "Print Hub", phone: "123" } };
    expect((await get("/vendor/signup-draft", owner.token)).data).toBeNull();
    expect((await call("PUT", "/vendor/signup-draft", owner.token, draft)).json().data).toEqual(draft);
    const next = { ...draft, type: "print_shop", values: { ...draft.values, city: "Hyderabad" } };
    await call("PUT", "/vendor/signup-draft", owner.token, next);
    expect((await get("/vendor/signup-draft", owner.token)).data).toMatchObject({ values: { name: "Print Hub", phone: "123", city: "Hyderabad" } });
    expect((await get("/vendor/signup-draft", other.token)).data).toBeNull();
    // Saving makes no business.
    expect((await get("/vendor/businesses", owner.token)).data).toEqual([]);

    const type = (await get("/vendor/catalog", owner.token)).data.categories.find((c: { module: string }) => c.module === "pod").types[0].id;
    const created = await call("POST", "/vendor/businesses", owner.token, { module: "pod", type, name: "Print Hub", phone: "9876500011", location: { state: "Telangana", city: "Hyderabad" } });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().data).toMatchObject({ status: "draft", open: false });
    expect(created.json().data.setup).toEqual([
      { item: "phone", done: true },
      { item: "location", done: true },
      { item: "photo", done: false },
      { item: "products", done: false },
      { item: "area", done: false },
      { item: "pricing", done: false },
    ]);
    expect((await get("/vendor/signup-draft", owner.token)).data).toBeNull();
    await call("PUT", "/vendor/signup-draft", owner.token, draft);
    expect((await call("DELETE", "/vendor/signup-draft", owner.token)).statusCode).toBe(200);
    expect((await get("/vendor/signup-draft", owner.token)).data).toBeNull();
  }, 60_000);

  it("shows the latest business news once each, without personal ones or orders it already rings for", async () => {
    const owner = await person(true);
    const note = (type: string, screen: string, minutes: number) => ({
      _id: new ObjectId(), userId: owner.userId, type, actorId: owner.userId, title: type, body: "", link: { screen, id: new ObjectId().toHexString() }, readAt: null, createdAt: new Date(Date.now() - minutes * 60_000),
    });
    await stack.db.notifications.insertMany([
      note("order.placed", "shop_order", 1),
      note("post.like", "post", 2),
      note("order.updated", "order", 3),
      note("turf.booked", "vendor_ground", 4),
      note("shop.updated", "vendor_store_order", 5),
    ] as never);
    expect((await get("/vendor/alerts", owner.token)).data.map((n: { type: string }) => n.type)).toEqual(["turf.booked", "shop.updated"]);
  }, 60_000);

  it("shows the customer every kind of payment with its refunds and invoices, and tells them the invoice is ready once", async () => {
    const owner = await person(true);
    const [customer, other] = [await person(), await person()];
    const prints = await business(owner, "pod", "Print Hub");
    const shop = await business(owner, "shop", "Coal And Crave");
    const first = await printOrder(customer, prints);
    const second = await shopOrder(customer, shop, await product(owner, shop));
    const third = await printOrder(customer, prints);

    // Apps from before keep getting print orders only.
    expect((await get("/account/payments", customer.token)).data.map((p: { id: string }) => p.id)).toEqual([third.id, first.id]);
    const one = await get("/account/payments?scope=all&limit=2", customer.token);
    expect(one.data.map((p: { id: string }) => p.id)).toEqual([third.id, second.id]);
    const two = await get(`/account/payments?scope=all&limit=2&cursor=${encodeURIComponent(one.meta.nextCursor)}`, customer.token);
    expect(two.data.map((p: { id: string }) => p.id)).toEqual([first.id]);
    expect(two.meta.nextCursor ?? null).toBeNull();

    const paid = (await get(`/account/payments/${second.id}`, customer.token)).data;
    expect(paid).toMatchObject({ module: "shop", business: { name: "Coal And Crave" }, status: "paid", refunded: 0, refunds: [] });
    expect((await call("GET", `/account/payments/${second.id}`, other.token)).statusCode).toBe(404);
    const notes = await stack.db.notifications.find({ userId: customer.userId, type: "invoice.issued" }).toArray();
    expect(notes).toHaveLength(3);
    const link = notes.find((n) => n.title.endsWith(`#${second.orderNo}`))!.link;
    expect(link).toEqual({ screen: "invoice", id: paid.invoices[0].id });
    expect((await get(`/account/invoices/${link.id}`, customer.token)).data.order.id).toBe(second.id);

    // A refund that should have arrived by now is late, and support knows which payment it is about.
    const at = new Date(Date.now() - 9 * 24 * 60 * 60_000);
    await stack.db.shopOrders.updateOne(
      { _id: new ObjectId(second.id) },
      { $push: { refunds: { refundId: "rf_x", kind: "return", amount: 10_000, vendor: 9000, ruxstar: 1000, reason: "Torn", by: "staff", status: "pending", at } } } as never,
    );
    expect((await get(`/account/payments/${second.id}`, customer.token)).data).toMatchObject({
      status: "refund_pending",
      refunded: 10_000,
      refunds: [{ id: "rf_x", amount: 10_000, kind: "partial", status: "pending", late: true }],
    });
    const ticket = { category: "refunds", subject: "My refund is late", text: "It should have come by now.", context: { type: "payment", id: second.id } };
    const asked = await call("POST", "/support/tickets", customer.token, ticket);
    expect(asked.statusCode, asked.body).toBe(200);
    expect(asked.json().data.context).toEqual({ type: "payment", id: second.id, label: `Payment for order #${second.orderNo}` });
    expect((await call("POST", "/support/tickets", other.token, ticket)).statusCode).toBe(404);
  }, 120_000);

  it("groups earnings by order, counting every rupee once", async () => {
    const owner = await person(true);
    const customer = await person();
    const prints = await business(owner, "pod", "Print Hub");
    const [small, big, back] = [await printOrder(customer, prints), await printOrder(customer, prints), await printOrder(customer, prints)];
    await call("POST", `/vendor/orders/${back.id}/status`, owner.token, { status: "rejected", reason: "Out of paper today" });
    const account = `vendor:${owner.userId.toHexString()}`;
    // Shares of ₹3 and ₹119, the first already moved from pending to available.
    for (const [id, amount] of [[small.id, 300], [big.id, 11_900]] as const) {
      await stack.db.ledgerEntries.updateMany({ accountId: account, "source.id": new ObjectId(id), kind: "payment" }, { $set: { signedPaise: amount } });
    }
    const paid = (await stack.db.ledgerEntries.findOne({ accountId: account, "source.id": new ObjectId(small.id), kind: "payment" }))!;
    const moved = { ...paid, kind: "release" as const, txnId: `release:${small.id}`, at: new Date() };
    await stack.db.ledgerEntries.insertMany([
      { ...moved, _id: new ObjectId(), bucket: "pending", signedPaise: -300 },
      { ...moved, _id: new ObjectId(), bucket: "withdrawable", signedPaise: 300 },
    ]);

    type Row = { id: string; net: number; state: string; lines: { kind: string }[] };
    const rows = (await get("/vendor/payments/orders", owner.token)).data as Row[];
    const of = (id: string) => rows.find((r) => r.id === id)!;
    expect(rows).toHaveLength(3);
    expect(of(small.id)).toMatchObject({ net: 300, state: "available", lines: [{ kind: "paid" }, { kind: "available" }] });
    expect(of(big.id)).toMatchObject({ net: 11_900, state: "pending", lines: [{ kind: "paid" }] });
    expect(of(back.id)).toMatchObject({ net: 0, state: "refunded", lines: [{ kind: "paid" }, { kind: "refund" }] });
    const { balance } = (await get("/vendor/payments", owner.token)).data;
    expect(rows.reduce((sum, r) => sum + r.net, 0)).toBe(12_200);
    expect(balance.pending + balance.available + balance.paidOut).toBe(12_200);

    const one = await get("/vendor/payments/orders?limit=2", owner.token);
    const two = await get(`/vendor/payments/orders?limit=2&cursor=${encodeURIComponent(one.meta.nextCursor)}`, owner.token);
    expect([...one.data, ...two.data].map((r: Row) => r.id)).toEqual(rows.map((r) => r.id));
    expect((await get("/vendor/payments/orders", (await person(true)).token)).data).toEqual([]);
  }, 120_000);
});
