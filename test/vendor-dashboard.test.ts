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

  const call = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, token: string, payload?: object) =>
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
});
