import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rateFor, roadKm } from "../src/modules/delivery/rates.js";
import { forgetStats } from "../src/modules/ruxstar/stats.js";
import { DEFAULT_GROCERY_RULES, packLabel } from "../src/modules/shop/rules.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { paysLate, signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>> & { username: string };
const BACK = "https://ruxstar.com/grocery";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const IST = 5.5 * HOUR;
const STORE_POINT = { lat: 17.4486, lng: 78.3908 };
const DROP_POINT = { lat: 17.48, lng: 78.42 };
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Kondapur", city: "Hyderabad", pincode: "500084", point: DROP_POINT };
const DROP = { line: ADDRESS.line, city: ADDRESS.city, pincode: ADDRESS.pincode, point: DROP_POINT };
const FEE = { base: 2000, includedKm: 2, perKm: 1000 };
const DELIVERY = rateFor(FEE, roadKm(STORE_POINT, DROP_POINT));

/** The date, weekday and HH:MM in India at a moment. */
function india(at: number) {
  const d = new Date(at + IST);
  return { date: d.toISOString().slice(0, 10), day: d.getUTCDay(), time: d.toISOString().slice(11, 16) };
}
/** The same window, 10:00 to 12:00, every day of the week. */
const everyDay = (capacity: number) => Array.from({ length: 7 }, (_, day) => ({ day, start: "10:00", end: "12:00", capacity }));

describe("grocery packs", () => {
  it("labels fixed packs the way they're sold", () => {
    expect(packLabel({ quantity: 500, unit: "g" })).toBe("500 g");
    expect(packLabel({ quantity: 1, unit: "kg" })).toBe("1 kg");
    expect(packLabel({ quantity: 1, unit: "l" })).toBe("1 L");
    expect(packLabel({ quantity: 6, unit: "pc" })).toBe("Pack of 6");
    expect(packLabel({ quantity: 1, unit: "pc" })).toBe("1 piece");
    expect(packLabel({ quantity: 0.5, unit: "kg" })).toBe("0.5 kg");
  });
});

describe("grocery", () => {
  let stack: Stack;
  let admin: User;
  let photo: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    admin = { ...(await signIn(stack, { admin: true })), username: "admin" };
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#6b8e23" } }).jpeg().toBuffer();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.shopProducts.deleteMany({}),
      stack.db.shopOrders.deleteMany({}),
      stack.db.grocerySlots.deleteMany({}),
      stack.db.coupons.deleteMany({}),
      stack.db.couponRedemptions.deleteMany({}),
      stack.db.employments.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.invoices.deleteMany({}),
      stack.db.reviews.deleteMany({}),
      stack.db.notifications.deleteMany({}),
      stack.db.auditLogs.deleteMany({}),
    ]);
    const on = { live: true, signupsOpen: true, deliveryEnabled: true };
    await stack.db.moduleSettings.updateOne(
      { module: "grocery" },
      { $set: { ...on, commissionBps: 1000, platformFee: 500 }, $unset: { groceryRules: "", gstinRequired: "" } },
      { upsert: true },
    );
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { ...on, commissionBps: 2000, platformFee: 900 }, $unset: { shopRules: "", gstinRequired: "" } }, { upsert: true });
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { live: true }, $unset: { riderRate: "", shopFeeMax: "", offerMinutes: "" } }, { upsert: true });
    await stack.db.platformSettings.deleteMany({ key: "gst.module.grocery" });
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

  let n = 0;
  async function person(opts: { vendor?: boolean; name?: string } = {}): Promise<User> {
    const user = await signIn(stack, opts.vendor ? { vendor: true } : {});
    const username = `grocer${Date.now() % 1e6}${n++}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: opts.name ?? "Kiran Das", username, "kyc.base": "approved" } });
    return { ...user, username };
  }
  const vendor = () => person({ vendor: true, name: "Lakshmi Rao" });

  async function business(owner: User, module: "grocery" | "shop", name: string) {
    const created = await call("POST", "/vendor/businesses", owner.token, {
      module,
      type: module === "grocery" ? "kirana" : "clothing",
      name,
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    await stack.db.businesses.updateOne({ _id: new ObjectId(id) }, { $set: { "location.point": STORE_POINT } });
    return id;
  }

  /** A live kirana in Hyderabad delivering for FEE in a 10:00–12:00 slot every day, with pickup and returns, unless told otherwise. */
  async function store(owner: User, setup: object = {}, name = "Nilgiri Fresh") {
    const id = await business(owner, "grocery", name);
    const set = await call("PUT", `/vendor/grocery/businesses/${id}/grocery`, owner.token, {
      delivery: true,
      pickup: true,
      deliveryFee: FEE,
      returns: true,
      slots: everyDay(5),
      cutoffMinutes: 60,
      ...setup,
    });
    expect(set.statusCode, set.body).toBe(200);
    return id;
  }

  interface Product {
    id: string;
    variants: { id: string; values: string[]; price: number; stock: number; pack: { quantity: number; unit: string; label: string } }[];
  }
  const RICE = {
    title: "Sona masoori rice",
    category: "staples",
    perishable: false,
    packs: [
      { quantity: 1, unit: "kg", price: 8_000, mrp: 9_000, stock: 20, sku: "RICE-1KG" },
      { quantity: 5, unit: "kg", price: 36_000, stock: 10 },
    ],
  };
  const MILK = {
    title: "Toned milk",
    category: "dairy_eggs",
    perishable: true,
    packs: [
      { quantity: 500, unit: "ml", price: 3_000, stock: 30 },
      { quantity: 1, unit: "l", price: 5_600, stock: 30 },
    ],
  };
  const SOAP = { title: "Neem soap", category: "household", perishable: false, packs: [{ quantity: 6, unit: "pc", price: 24_000, stock: 10 }] };

  async function product(owner: User, bizId: string, body: object): Promise<Product> {
    const res = await call("POST", `/vendor/grocery/businesses/${bizId}/products`, owner.token, body);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data;
  }
  const pack = (p: Product, label: string) => p.variants.find((v) => v.pack.label === label)!;
  const line = (p: Product, label: string, quantity = 1) => ({ productId: p.id, variantId: pack(p, label).id, quantity });
  const stockOf = async (p: Product, label: string) => {
    const doc = await stack.db.shopProducts.findOne({ _id: new ObjectId(p.id) });
    return doc!.variants.find((v) => v.id.toHexString() === pack(p, label).id)!.stock;
  };

  const tomorrow = () => india(Date.now() + DAY);
  const slotsOf = async (bizId: string) => (await anon(`/grocery/${bizId}/slots`)).json().data as { asap: object; slots: { slotId: string; date: string; left: number }[] };
  /** Tomorrow's 10:00 slot. */
  async function tomorrowSlot(bizId: string) {
    const { date } = tomorrow();
    const found = (await slotsOf(bizId)).slots.find((s) => s.date === date)!;
    return { kind: "slot", slotId: found.slotId, date };
  }
  const place = (customer: User, bizId: string, body: object) =>
    call("POST", `/grocery/${bizId}/orders`, customer.token, { returnTo: BACK, method: "delivery", address: ADDRESS, ...body });
  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    return (await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` })).json() as { status: string };
  }
  interface Order {
    id: string;
    orderNo: number;
    returnRule: string;
    price: { items: number; delivery: number; platformFee: number; discount: number; total: number };
    lines: { id: string; title: string }[];
  }
  async function paid(customer: User, bizId: string, body: object): Promise<Order> {
    const res = await place(customer, bizId, { slot: await tomorrowSlot(bizId), ...body });
    expect(res.statusCode, res.body).toBe(201);
    expect(await pay(res.json().data.checkoutUrl)).toEqual({ status: "paid" });
    return res.json().data.order;
  }
  const move = (u: User, orderId: string, status: string) => call("POST", `/grocery/desk/orders/${orderId}/move`, u.token, { status });
  async function moveAll(u: User, orderId: string, steps: string[]) {
    for (const s of steps) {
      const res = await move(u, orderId, s);
      expect(res.statusCode, `${s}: ${res.body}`).toBe(200);
    }
  }
  const unavailable = (u: User, orderId: string, lineIds: string[], note?: string) =>
    call("POST", `/grocery/desk/orders/${orderId}/unavailable`, u.token, { lineIds, ...(note ? { note } : {}) });
  const orderDoc = async (id: string) => (await stack.db.shopOrders.findOne({ _id: new ObjectId(id) }))!;
  const invoicesOf = (id: string) => stack.db.invoices.find({ "source.id": new ObjectId(id) }).sort({ issuedAt: 1, _id: 1 }).toArray();
  const balanceOf = async (owner: User) =>
    (await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray()).reduce(
      (sum, e) => ({ ...sum, [e.bucket]: (sum[e.bucket] ?? 0) + e.signedPaise }),
      {} as Record<string, number>,
    );
  /** Each of the order's ledger transactions, with what its entries add up to. */
  async function txns(orderId: string) {
    const entries = await stack.db.ledgerEntries.find({ "source.id": new ObjectId(orderId) }).toArray();
    const sums = new Map<string, number>();
    for (const e of entries) sums.set(e.txnId, (sums.get(e.txnId) ?? 0) + e.signedPaise);
    return { sums: Object.fromEntries(sums), types: [...new Set(entries.map((e) => e.source.type))] };
  }
  async function staffAt(owner: User, bizId: string, permissions: string[], name = "Meena") {
    const staff = await person({ name });
    await stack.db.employments.insertOne({
      _id: new ObjectId(),
      businessId: new ObjectId(bizId),
      module: "grocery",
      ownerId: owner.userId,
      userId: staff.userId,
      status: "active",
      current: true,
      permissions: permissions as never,
      invitedBy: owner.userId,
      invitedAt: new Date(),
      expiresAt: new Date(Date.now() + DAY),
      joinedAt: new Date(),
      endedAt: null,
      endedBy: null,
      ...stamp(),
    });
    return staff;
  }

  it("sets a store up with slots, ASAP and returns, and keeps each product's packs as variants with their own price and stock", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const setup = (await call("GET", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token)).json().data;
    expect(setup).toMatchObject({ delivery: true, pickup: true, returns: true, returnDays: 2, cutoffMinutes: 60, asap: false, hours: { from: "08:00", to: "21:00" } });
    expect(setup.slots).toHaveLength(7);
    expect(setup.slots[1]).toMatchObject({ day: 1, start: "10:00", end: "12:00", capacity: 5 });

    const kept = await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, {
      slots: [{ id: setup.slots[1].id, day: 1, start: "10:00", end: "12:00", capacity: 8 }, { day: 1, start: "18:00", end: "20:00", capacity: 4 }],
      asap: true,
      hours: { from: "07:00", to: "22:00" },
    });
    expect(kept.statusCode, kept.body).toBe(200);
    expect(kept.json().data.slots).toMatchObject([{ id: setup.slots[1].id, capacity: 8 }, { day: 1, start: "18:00" }]);
    const overlap = await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, {
      slots: [
        { day: 1, start: "10:00", end: "12:00", capacity: 2 },
        { day: 1, start: "11:00", end: "13:00", capacity: 2 },
      ],
    });
    expect(overlap.json().error.message).toBe("Two Monday slots overlap: 10:00–12:00 and 11:00–13:00.");
    expect((await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, { slots: [{ id: "s404", day: 2, start: "10:00", end: "11:00", capacity: 1 }] })).statusCode).toBe(400);
    expect(await stack.db.auditLogs.countDocuments({ action: "grocery.setup" })).toBe(2);

    const rice = await product(owner, bizId, RICE);
    expect(rice).toMatchObject({ title: "Sona masoori rice", priceFrom: 8_000, inStock: true, status: "live", options: [{ name: "Pack", values: ["1 kg", "5 kg"] }] });
    expect(rice.variants.map((v) => [v.values[0], v.pack, v.price, v.stock])).toEqual([
      ["1 kg", { quantity: 1, unit: "kg", label: "1 kg" }, 8_000, 20],
      ["5 kg", { quantity: 5, unit: "kg", label: "5 kg" }, 36_000, 10],
    ]);
    const detail = (await anon(`/grocery/products/${rice.id}`)).json().data;
    expect(detail).toMatchObject({ canOrder: true, grocery: { category: "staples", perishable: false } });
    expect(detail.variants[0].pack).toEqual({ quantity: 1, unit: "kg", label: "1 kg" });

    const bad = async (body: object) => (await call("POST", `/vendor/grocery/businesses/${bizId}/products`, owner.token, { ...RICE, ...body })).json().error;
    expect((await bad({ category: "toys" })).message).toBe("Pick one of the grocery categories.");
    expect((await bad({ packs: [RICE.packs[0], RICE.packs[0]] })).code).toBe("VALIDATION_FAILED");
    expect((await bad({ packs: [{ ...RICE.packs[0], mrp: 7_000 }] })).message).toBe("The MRP can't be less than the price.");
    await stack.db.moduleSettings.updateOne({ module: "grocery" }, { $set: { groceryRules: { ...DEFAULT_GROCERY_RULES, maxPacks: 1 } } });
    expect((await bad({})).code).toBe("VALIDATION_FAILED");
    await stack.db.moduleSettings.updateOne({ module: "grocery" }, { $unset: { groceryRules: "" } });

    const edited = await call("PATCH", `/vendor/grocery/products/${rice.id}`, owner.token, {
      packs: [
        { quantity: 1, unit: "kg", price: 7_500, stock: 25 },
        { quantity: 10, unit: "kg", price: 70_000, stock: 4 },
      ],
      perishable: false,
    });
    expect(edited.statusCode, edited.body).toBe(200);
    const after = edited.json().data as Product;
    expect(pack(after, "1 kg").id).toBe(pack(rice, "1 kg").id);
    expect(after.variants.map((v) => v.pack.label)).toEqual(["1 kg", "10 kg"]);
    expect(after).toMatchObject({ priceFrom: 7_500 });

    const stock = await call("PUT", `/grocery/desk/products/${rice.id}/stock`, owner.token, { variants: [{ variantId: pack(after, "1 kg").id, stock: 0 }] });
    expect(stock.statusCode, stock.body).toBe(200);
    expect(await stockOf(after, "1 kg")).toBe(0);
    expect((await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, { title: "Tee", variants: [{ price: 1000, stock: 1 }] })).json().error.message).toBe(
      "Products are for local shop businesses.",
    );
    expect((await call("GET", `/vendor/businesses/${bizId}/shop`, owner.token)).statusCode).toBe(409);
  }, 90_000);

  it("takes a slot's places one order at a time, refuses a full slot even under concurrency, and closes it at the cutoff", async () => {
    const owner = await vendor();
    const bizId = await store(owner, { slots: everyDay(2) });
    const rice = await product(owner, bizId, RICE);
    const [a, b, c] = [await person({ name: "Ravi" }), await person({ name: "Meena" }), await person({ name: "Arun" })];
    const lines = [line(rice, "1 kg", 2)];

    const listed = await slotsOf(bizId);
    expect(listed.asap).toEqual({ offered: false, now: false, whyNot: "Nilgiri Fresh doesn't deliver ASAP. Pick a delivery slot." });
    expect(listed.slots.length).toBeGreaterThanOrEqual(2);
    expect(listed.slots.length).toBeLessThanOrEqual(DEFAULT_GROCERY_RULES.slotDays);
    const slot = await tomorrowSlot(bizId);
    expect(listed.slots.find((s) => s.date === slot.date)).toMatchObject({ start: "10:00", end: "12:00", left: 2 });

    expect((await place(a, bizId, { lines })).json().error.message).toBe("Pick a delivery slot, or ASAP if the store offers it.");
    const wrongDay = india(Date.now() + 2 * DAY).date;
    expect((await place(a, bizId, { lines, slot: { ...slot, date: wrongDay } })).json().error.message).toBe("This slot isn't on that day.");
    expect((await place(a, bizId, { lines, slot: { ...slot, date: india(Date.now() + 7 * DAY).date } })).json().error.message).toBe("Pick a slot in the next 3 days.");

    const first = await place(a, bizId, { lines, slot });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().data.order.slot).toMatchObject({ kind: "slot", slotId: slot.slotId, date: slot.date, start: "10:00", end: "12:00" });
    const second = await place(b, bizId, { lines, slot });
    expect(second.statusCode).toBe(201);
    const full = await place(c, bizId, { lines, slot });
    expect(full.statusCode).toBe(409);
    expect(full.json().error.message).toBe("This slot is full. Pick another.");
    expect((await slotsOf(bizId)).slots.find((s) => s.date === slot.date)!.left).toBe(0);

    // An unpaid order cancelled gives its place back; a paid one cancelled does too.
    expect((await call("POST", `/grocery/orders/${first.json().data.order.id}/cancel`, a.token, {})).json().data.status).toBe("cancelled");
    const third = await place(c, bizId, { lines, slot });
    expect(third.statusCode).toBe(201);
    expect(await pay(third.json().data.checkoutUrl)).toEqual({ status: "paid" });
    expect((await call("POST", `/grocery/orders/${third.json().data.order.id}/cancel`, c.token, {})).json().data).toMatchObject({ status: "cancelled", refunds: [{ kind: "full" }] });
    expect((await slotsOf(bizId)).slots.find((s) => s.date === slot.date)!.left).toBe(1);

    // Two customers for the last place at once: exactly one gets it.
    const race = await Promise.all([place(a, bizId, { lines, slot }), place(c, bizId, { lines, slot })]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect((await stack.db.grocerySlots.findOne({ _id: `${bizId}:${slot.slotId}:${slot.date}` }))!.count).toBe(2);

    // A slot starting in 30 minutes is closed with a 60-minute cutoff, and open with none.
    const soon = india(Date.now() + 30 * MINUTE);
    const set = await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, {
      slots: [{ day: soon.day, start: soon.time, end: india(Date.now() + 90 * MINUTE).time, capacity: 5 }],
    });
    expect(set.statusCode, set.body).toBe(200);
    const soonId = set.json().data.slots[0].id as string;
    expect((await slotsOf(bizId)).slots.find((s) => s.slotId === soonId && s.date === soon.date)).toBeUndefined();
    const late = await place(a, bizId, { lines, slot: { kind: "slot", slotId: soonId, date: soon.date } });
    expect(late.json().error.message).toBe("This slot closed 60 minutes before it starts. Pick a later one.");
    await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, { cutoffMinutes: 0 });
    expect((await slotsOf(bizId)).slots.find((s) => s.slotId === soonId)).toMatchObject({ left: 5 });
    expect((await place(a, bizId, { lines, slot: { kind: "slot", slotId: soonId, date: soon.date } })).statusCode).toBe(201);
    expect((await place(b, bizId, { lines, slot })).json().error.message).toBe("This delivery slot isn't offered any more. Pick another.");
  }, 90_000);

  it("takes its slot place again when a late payment keeps an order, and gives it back once on cancel", async () => {
    const owner = await person({ vendor: true });
    const bizId = await store(owner);
    const p = await product(owner, bizId, RICE);
    const slot = await tomorrowSlot(bizId);
    const customer = await person();
    const { order } = (await place(customer, bizId, { lines: [{ productId: p.id, variantId: p.variants[0]!.id, quantity: 1 }], slot })).json().data;
    const count = async () => (await stack.db.grocerySlots.findOne({ _id: `${bizId}:${slot.slotId}:${slot.date}` }))!.count;
    expect(await paysLate(stack, "shop", order.id)).toEqual({ expired: "cancelled", status: "paid", refunds: 0, txns: 1 });
    expect(await count()).toBe(1);
    expect((await call("POST", `/grocery/orders/${order.id}/cancel`, customer.token, {})).statusCode).toBe(200);
    expect(await count()).toBe(0);
  });

  it("takes ASAP orders only when it's on and within the store's hours, pickup with no slot, and refuses carts under the smallest order", async () => {
    const owner = await vendor();
    const bizId = await store(owner, { minOrder: 20_000 });
    const rice = await product(owner, bizId, RICE);
    const customer = await person();
    const lines = [line(rice, "1 kg", 3)];
    const asap = { kind: "asap" };

    expect((await place(customer, bizId, { lines: [line(rice, "1 kg", 1)], slot: asap })).json().error.message).toBe("Nilgiri Fresh's smallest order is ₹200.");
    expect((await place(customer, bizId, { lines, slot: asap })).json().error.message).toBe("Nilgiri Fresh doesn't deliver ASAP. Pick a delivery slot.");

    const hours = { from: india(Date.now() - HOUR).time, to: india(Date.now() + HOUR).time };
    await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, { asap: true, hours });
    const page = (await anon(`/grocery/${bizId}`)).json().data;
    expect(page).toMatchObject({ canOrder: true, setup: { minOrder: 20_000 }, grocery: { asap: true, asapNow: true, hours, cutoffMinutes: 60, slots: 7 } });
    expect((await slotsOf(bizId)).asap).toEqual({ offered: true, now: true, whyNot: null });
    const now = await place(customer, bizId, { lines, slot: asap });
    expect(now.statusCode, now.body).toBe(201);
    expect(now.json().data.order).toMatchObject({ slot: { kind: "asap" }, price: { items: 24_000, delivery: DELIVERY, total: 24_000 + DELIVERY + 500 } });

    const later = { from: india(Date.now() + HOUR).time, to: india(Date.now() + 2 * HOUR).time };
    await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, { hours: later });
    expect((await place(customer, bizId, { lines, slot: asap })).json().error.message).toBe(
      `Nilgiri Fresh delivers ASAP between ${later.from} and ${later.to} while it's open. Pick a delivery slot.`,
    );
    expect((await anon(`/grocery/${bizId}`)).json().data.grocery.asapNow).toBe(false);
    await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, { asap: false });
    expect((await slotsOf(bizId)).asap).toMatchObject({ offered: false, now: false });

    const pickup = await place(customer, bizId, { lines, method: "pickup", address: undefined });
    expect(pickup.statusCode, pickup.body).toBe(201);
    expect(pickup.json().data.order).toMatchObject({ method: "pickup", slot: null, price: { delivery: 0, total: 24_000 + 500 } });
    await call("PUT", `/vendor/grocery/businesses/${bizId}/grocery`, owner.token, { pickup: false });
    expect((await place(customer, bizId, { lines, method: "pickup", address: undefined })).json().error.message).toBe("Nilgiri Fresh doesn't do pickup. Choose delivery.");
  }, 90_000);

  it("is paid like a shop order but as a grocery order: its own numbers, commission, fee, invoices with each product's HSN, ledger and notifications", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    await stack.db.businesses.updateOne({ _id: new ObjectId(bizId) }, { $set: { gstin: { number: "36AABCU9603R1ZM", legalName: "Lakshmi Stores", status: "Active" } } });
    const rice = await product(owner, bizId, RICE);
    const milk = await product(owner, bizId, MILK);
    const soap = await product(owner, bizId, SOAP);
    const atta = await product(owner, bizId, { title: "Chakki atta", category: "staples", perishable: false, hsn: "1101", gstRateBps: 0, packs: [{ quantity: 5, unit: "kg", price: 25_000, stock: 5 }] });
    const customer = await person();

    const order = await paid(customer, bizId, { lines: [line(rice, "1 kg", 2), line(milk, "1 L", 1), line(soap, "Pack of 6"), line(atta, "5 kg")] });
    const items = 16_000 + 5_600 + 24_000 + 25_000;
    expect(order.orderNo).toBeGreaterThan(100_000_000);
    expect(order.price).toMatchObject({ items, delivery: DELIVERY, platformFee: 500, total: items + DELIVERY + 500 });
    const doc = await orderDoc(order.id);
    expect(doc).toMatchObject({ module: "grocery", status: "paid", price: { commissionBps: 1000, commission: items / 10 } });
    expect(doc.lines.map((l) => [l.title, l.category, l.perishable])).toEqual([
      ["Sona masoori rice", "staples", false],
      ["Toned milk", "dairy_eggs", true],
      ["Neem soap", "household", false],
      ["Chakki atta", "staples", false],
    ]);
    expect(await stockOf(rice, "1 kg")).toBe(18);

    const [sale, fee] = await invoicesOf(order.id);
    expect(sale).toMatchObject({ module: "grocery", kind: "tax_invoice", source: { type: "grocery_order" }, totals: { total: items + DELIVERY } });
    expect(sale!.lines.map((l) => [l.code, l.rateBps])).toEqual([
      ["1006", 500],
      ["0401", 0],
      ["3402", 1800],
      ["1101", 0],
      ["1006", 500],
    ]);
    expect(fee).toMatchObject({ role: "fee", totals: { total: 500 } });
    expect(await txns(order.id)).toEqual({ sums: { [`payment:${order.id}`]: 0 }, types: ["grocery_order"] });
    expect(await balanceOf(owner)).toEqual({ pending: items + DELIVERY - items / 10 });
    expect(await stack.db.notifications.countDocuments({ userId: owner.userId, type: "grocery.ordered" })).toBe(1);
    expect(await stack.db.notifications.countDocuments({ type: "shop.ordered" })).toBe(0);

    const queue = (await call("GET", `/grocery/desk/stores/${bizId}/orders`, owner.token)).json().data;
    expect(queue).toMatchObject([{ id: order.id, status: "paid", canMarkUnavailable: true, slot: { kind: "slot", start: "10:00" } }]);
    expect((await call("GET", "/grocery/desk/stores", owner.token)).json().data).toMatchObject([{ id: bizId, owner: true, open: 1 }]);
    expect((await call("GET", "/shop/desk/stores", owner.token)).json().data).toEqual([]);
    expect((await call("GET", `/shop/desk/orders/${order.id}`, owner.token)).statusCode).toBe(404);
    expect((await call("GET", `/shop/orders/${order.id}`, customer.token)).statusCode).toBe(404);
    expect((await call("GET", "/grocery/orders", customer.token)).json().data).toMatchObject([{ id: order.id }]);
    expect((await call("GET", "/shop/orders", customer.token)).json().data).toEqual([]);
  }, 90_000);

  it("refunds a line the store doesn't have at once: its value less its part of the coupon, a credit note for it, and a balanced ledger", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const rice = await product(owner, bizId, RICE);
    const milk = await product(owner, bizId, MILK);
    const soap = await product(owner, bizId, SOAP);
    expect((await call("POST", "/vendor/coupons", owner.token, { code: "FRESH10", kind: "percent", value: 10, businessIds: [bizId] })).statusCode).toBe(201);
    expect((await stack.db.coupons.findOne({ code: "FRESH10" }))!.modules).toEqual(["grocery"]);
    const customer = await person();

    const order = await paid(customer, bizId, { lines: [line(rice, "1 kg", 2), line(milk, "500 ml", 2), line(soap, "Pack of 6")], coupon: "FRESH10" });
    const items = 16_000 + 6_000 + 24_000;
    expect(order.price).toMatchObject({ items, discount: 4_600, total: items - 4_600 + DELIVERY + 500 });
    const [riceLine, milkLine, soapLine] = order.lines;
    const commission = (items - 4_600) / 10;
    const share = items + DELIVERY - 4_600 - commission;
    expect(await balanceOf(owner)).toEqual({ pending: share });

    const staff = await staffAt(owner, bizId, ["grocery.orders"]);
    expect((await unavailable(staff, order.id, [soapLine!.id])).statusCode).toBe(403);
    expect((await unavailable(owner, order.id, [new ObjectId().toHexString()])).json().error.message).toBe("This isn't in the order.");

    const marked = await unavailable(owner, order.id, [soapLine!.id], "Supplier didn't come today.");
    expect(marked.statusCode, marked.body).toBe(200);
    // 24,000 less its 2,400 of the coupon; the store gives up that less its 2,160 of commission, Ruxstar the commission.
    expect(marked.json().data).toMatchObject({
      status: "paid",
      canMarkUnavailable: true,
      lines: [{ id: riceLine!.id }, { id: milkLine!.id }, { id: soapLine!.id, unavailable: true }],
      vendorShare: share - 19_440,
    });
    const view = (await call("GET", `/grocery/orders/${order.id}`, customer.token)).json().data;
    expect(view).toMatchObject({ refunded: 21_600, refunds: [{ kind: "line", lineIds: [soapLine!.id], amount: 21_600, status: "done", reason: "Not available: Neem soap (Pack of 6). Supplier didn't come today." }] });
    const doc = await orderDoc(order.id);
    expect(doc.refunds[0]).toMatchObject({ refundId: `rfs_${order.id}_1`, vendor: 19_440, ruxstar: 2_160 });
    expect(await stockOf(soap, "Pack of 6")).toBe(0);
    expect((await call("GET", `/grocery/products/${soap.id}`, customer.token)).json().data).toMatchObject({ inStock: false });
    const notes = (await invoicesOf(order.id)).filter((d) => d.kind === "credit_note");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ module: "grocery", refund: { id: `rfs_${order.id}_1` }, totals: { total: 21_600 } });
    expect(notes[0]!.lines.map((l) => l.description)).toEqual(["Neem soap (Pack of 6)"]);
    expect(await txns(order.id)).toEqual({ sums: { [`payment:${order.id}`]: 0, [`refund:${order.id}:1`]: 0 }, types: ["grocery_order"] });
    expect(await balanceOf(owner)).toEqual({ pending: share - 19_440 });
    expect(await stack.db.notifications.countDocuments({ userId: customer.userId, type: "grocery.updated", title: `Not available: #${order.orderNo}` })).toBe(1);
    expect(await stack.db.auditLogs.countDocuments({ action: "shop_order.unavailable" })).toBe(1);

    // A second line, numbered 2: 6,000 less its 600 of the coupon.
    const again = await unavailable(owner, order.id, [milkLine!.id]);
    expect(again.json().data.refunds).toMatchObject([{ kind: "line", amount: 21_600 }, { kind: "line", amount: 5_400 }]);
    expect(Object.keys((await txns(order.id)).sums).sort()).toEqual([`payment:${order.id}`, `refund:${order.id}:1`, `refund:${order.id}:2`].sort());
    expect((await unavailable(owner, order.id, [milkLine!.id])).json().error.message).toBe("Toned milk (500 ml) is marked unavailable already.");

    // Once packed, no more.
    await moveAll(owner, order.id, ["accepted", "packed"]);
    expect((await unavailable(owner, order.id, [riceLine!.id])).json().error.message).toBe("It's packed already, so its items can't be marked unavailable now.");
    await moveAll(owner, order.id, ["out_for_delivery", "delivered"]);
    await stack.db.shopOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { releaseAt: new Date(Date.now() - 1000), returnUntil: new Date(Date.now() - 1000) } });
    expect((await stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: "Bearer test-job-token" } })).json()).toMatchObject({ shopReleases: 1 });
    const left = share - 19_440 - 4_860;
    expect(await balanceOf(owner)).toEqual({ pending: 0, withdrawable: left });
    const ledger = await stack.db.ledgerEntries.find({ "source.id": new ObjectId(order.id) }).toArray();
    expect(ledger.reduce((s, e) => s + e.signedPaise, 0)).toBe(0);
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data as { kind: string; module: string }[];
    expect(statement.every((l) => l.module === "grocery")).toBe(true);
  }, 90_000);

  it("cancels the whole order with a full refund, fees included, when nothing would be left", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const rice = await product(owner, bizId, RICE);
    const soap = await product(owner, bizId, SOAP);
    const customer = await person();

    const one = await paid(customer, bizId, { lines: [line(rice, "5 kg")] });
    const all = await unavailable(owner, one.id, [one.lines[0]!.id]);
    expect(all.json().data).toMatchObject({ status: "cancelled", lines: [{ unavailable: true }], payout: "none" });
    const doc = await orderDoc(one.id);
    expect(doc.refunds).toMatchObject([{ kind: "full", amount: one.price.total, status: "done" }]);
    expect(doc.cancellation!.reason).toBe("Nilgiri Fresh didn't have anything in your order.");
    expect(await stockOf(rice, "5 kg")).toBe(0);
    expect((await invoicesOf(one.id)).filter((d) => d.kind === "credit_note").map((d) => d.totals.total)).toEqual([36_000 + DELIVERY, 500]);
    expect(await balanceOf(owner)).toEqual({ pending: 0 });
    expect((await slotsOf(bizId)).slots.find((s) => s.date === tomorrow().date)!.left).toBe(5);

    // One line refunded first, then the last: the rest comes back, so the customer gets everything.
    const two = await paid(customer, bizId, { lines: [line(rice, "1 kg", 2), line(soap, "Pack of 6")] });
    await unavailable(owner, two.id, [two.lines[1]!.id]);
    const rest = (await unavailable(owner, two.id, [two.lines[0]!.id])).json().data;
    expect(rest).toMatchObject({ status: "cancelled", refunded: two.price.total });
    expect((await orderDoc(two.id)).refunds).toMatchObject([
      { kind: "line", amount: 24_000 },
      { kind: "full", amount: two.price.total - 24_000 },
    ]);
    expect(await balanceOf(owner)).toEqual({ pending: 0 });
    const sums = (await txns(two.id)).sums;
    expect(Object.values(sums).every((s) => s === 0)).toBe(true);
    expect(Object.keys(sums).sort()).toEqual([`payment:${two.id}`, `refund:${two.id}`, `refund:${two.id}:1`].sort());
    expect(await stockOf(rice, "1 kg")).toBe(0);
  }, 90_000);

  it("refuses returns of perishables and takes back non-perishables by the shop rules; reviews are grocery reviews", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const rice = await product(owner, bizId, RICE);
    const milk = await product(owner, bizId, MILK);
    const customer = await person();

    const mixed = await paid(customer, bizId, { lines: [line(rice, "1 kg", 2), line(milk, "1 L", 2)] });
    await moveAll(owner, mixed.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    expect((await call("GET", `/grocery/orders/${mixed.id}`, customer.token)).json().data).toMatchObject({ canReturn: true, lines: [{ perishable: false }, { perishable: true }] });
    const milkLine = mixed.lines[1]!.id;
    const refused = await call("POST", `/grocery/orders/${mixed.id}/return`, customer.token, { reason: "damaged", lines: [{ lineId: milkLine, quantity: 1 }] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe("Toned milk (1 L) is perishable. Fresh and perishable items can't be returned.");
    const asked = await call("POST", `/grocery/orders/${mixed.id}/return`, customer.token, { reason: "changed_mind" });
    expect(asked.statusCode, asked.body).toBe(200);
    expect(asked.json().data.return).toMatchObject({ status: "requested", lines: [{ lineId: mixed.lines[0]!.id, quantity: 2 }], tripPaidBy: "customer", amount: 16_000 - DELIVERY });
    await call("POST", `/grocery/desk/orders/${mixed.id}/return/decide`, owner.token, { decision: "approve" });
    const received = (await call("POST", `/grocery/desk/orders/${mixed.id}/return/received`, owner.token, {})).json().data;
    expect(received).toMatchObject({ return: { status: "refunded" }, refunds: [{ kind: "return", amount: 16_000 - DELIVERY, status: "done" }] });
    expect(Object.values((await txns(mixed.id)).sums).every((s) => s === 0)).toBe(true);

    const fresh = await paid(customer, bizId, { lines: [line(milk, "500 ml", 2)] });
    await moveAll(owner, fresh.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    expect((await call("GET", `/grocery/orders/${fresh.id}`, customer.token)).json().data).toMatchObject({ canReturn: false, canReview: true });
    expect((await call("POST", `/grocery/orders/${fresh.id}/return`, customer.token, { reason: "changed_mind" })).json().error.message).toBe(
      "Fresh and perishable items can't be returned.",
    );

    const review = await call("PUT", `/grocery/orders/${fresh.id}/products/${milk.id}/review`, customer.token, { rating: 5, text: "Fresh every morning" });
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json().data).toMatchObject({ module: "grocery", listing: { type: "product", id: milk.id } });
    expect((await anon(`/grocery/products/${milk.id}/reviews`)).json().data).toMatchObject([{ rating: 5, text: "Fresh every morning" }]);
    expect((await anon(`/grocery/${bizId}`)).json().data.rating.count).toBe(1);
  }, 90_000);

  it("takes the store's coupons and refuses a shop's", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const shopId = await business(owner, "shop", "Lakshmi Fashions");
    const rice = await product(owner, bizId, RICE);
    await call("POST", "/vendor/coupons", owner.token, { code: "RICE50", kind: "flat", value: 5_000, businessIds: [bizId] });
    await call("POST", "/vendor/coupons", owner.token, { code: "TEES50", kind: "flat", value: 5_000, businessIds: [shopId] });
    const customer = await person();
    const lines = [line(rice, "1 kg", 2)];

    const quote = (await call("POST", `/grocery/${bizId}/quote`, customer.token, { method: "delivery", address: DROP, lines, code: "rice50" })).json().data;
    expect(quote).toMatchObject({ items: 16_000, discount: 5_000, delivery: DELIVERY, platformFee: 500, total: 11_000 + DELIVERY + 500, checked: { code: "RICE50", problem: null } });
    expect(quote.offers.map((o: { code: string }) => o.code)).toEqual(["RICE50"]);
    const shopCode = (await call("POST", `/grocery/${bizId}/quote`, customer.token, { method: "delivery", address: DROP, lines, code: "TEES50" })).json().data;
    expect(shopCode.checked.problem).not.toBeNull();
    expect(shopCode.discount).toBe(0);
    expect((await place(customer, bizId, { lines, coupon: "TEES50", slot: await tomorrowSlot(bizId) })).statusCode).toBe(422);

    const order = await paid(customer, bizId, { lines, coupon: "RICE50" });
    expect(order.price).toMatchObject({ discount: 5_000, total: 11_000 + DELIVERY + 500 });
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(1);
    expect((await call("POST", `/grocery/orders/${order.id}/cancel`, customer.token, {})).json().data.status).toBe("cancelled");
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(0);
  }, 90_000);

  it("gives the team grocery permissions one by one, apart from the shop's", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const rice = await product(owner, bizId, RICE);
    const staff = await staffAt(owner, bizId, ["grocery.orders", "grocery.stock"]);
    const customer = await person();
    const order = await paid(customer, bizId, { lines: [line(rice, "1 kg")] });

    expect((await call("GET", "/grocery/desk/stores", staff.token)).json().data).toMatchObject([{ id: bizId, owner: false, permissions: ["grocery.orders", "grocery.stock"], open: 1 }]);
    expect((await call("GET", "/shop/desk/stores", staff.token)).json().data).toEqual([]);
    expect((await call("GET", `/grocery/desk/orders/${order.id}`, staff.token)).json().data).toMatchObject({ status: "paid", slot: { kind: "slot" } });
    expect((await move(staff, order.id, "accepted")).statusCode).toBe(403);
    expect((await call("POST", `/grocery/desk/orders/${order.id}/cancel`, staff.token, { reason: "Out of stock today." })).statusCode).toBe(403);
    expect((await call("PUT", `/grocery/desk/products/${rice.id}/stock`, staff.token, { variants: [{ variantId: pack(rice, "5 kg").id, stock: 9 }] })).statusCode).toBe(200);
    expect((await call("PATCH", `/grocery/desk/products/${rice.id}`, staff.token, { title: "Rice" })).statusCode).toBe(403);
    expect(await stack.db.notifications.countDocuments({ userId: staff.userId, type: "grocery.ordered" })).toBe(1);

    const packer = await staffAt(owner, bizId, ["grocery.orders", "grocery.move", "grocery.stock", "grocery.products"], "Suresh");
    expect((await move(packer, order.id, "accepted")).statusCode).toBe(200);
    const edited = await call("PATCH", `/grocery/desk/products/${rice.id}`, packer.token, { title: "Sona masoori rice, aged", perishable: false });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().data).toMatchObject({ title: "Sona masoori rice, aged", grocery: { category: "staples", perishable: false } });

    const team = (await call("GET", `/vendor/businesses/${bizId}/team`, owner.token)).json().data;
    expect(team.permissions.map((c: { key: string }) => c.key)).toEqual([
      "grocery.orders",
      "grocery.move",
      "grocery.cancel",
      "grocery.returns",
      "orders.deliver",
      "grocery.stock",
      "grocery.products",
      "reviews.reply",
    ]);
  }, 90_000);

  it("lets the console list, inspect and take down grocery stores and products, set the grocery rules and count them apart from shops", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const shopId = await business(owner, "shop", "Lakshmi Fashions");
    await call("PUT", `/vendor/businesses/${shopId}/shop`, owner.token, { delivery: true, pickup: true, deliveryFee: FEE, returns: true });
    const tee = await call("POST", `/vendor/businesses/${shopId}/products`, owner.token, { title: "Cotton T-shirt", options: [], variants: [{ price: 49_900, stock: 5 }] });
    expect(tee.statusCode, tee.body).toBe(201);
    const rice = await product(owner, bizId, RICE);
    const milk = await product(owner, bizId, MILK);
    const customer = await person();
    const order = await paid(customer, bizId, { lines: [line(rice, "1 kg")] });
    expect(order.returnRule).toMatch(/^Return non-perishable items within 2 days of delivery; .*The store pays/);

    expect((await call("GET", "/ruxstar/grocery/stores", admin.token)).json().data).toMatchObject([{ id: bizId, products: 2, orders: 1, suspended: false }]);
    expect((await call("GET", "/ruxstar/shop/stores", admin.token)).json().data).toMatchObject([{ id: shopId, products: 1, orders: 0 }]);
    expect((await call("GET", `/ruxstar/grocery/stores/${bizId}`, admin.token)).json().data).toMatchObject({
      setup: { delivery: true },
      grocery: { slots: expect.any(Array), cutoffMinutes: expect.any(Number), asap: expect.any(Boolean) },
      openOrders: 1,
    });
    expect((await call("GET", `/ruxstar/shop/stores/${shopId}`, admin.token)).json().data).toMatchObject({ grocery: null });
    expect((await call("GET", `/ruxstar/shop/stores/${bizId}`, admin.token)).statusCode).toBe(404);
    expect((await call("GET", "/ruxstar/grocery/products", admin.token)).json().data).toHaveLength(2);
    expect((await call("GET", "/ruxstar/shop/products", admin.token)).json().data).toHaveLength(1);
    expect((await call("GET", "/ruxstar/grocery/orders", admin.token)).json().data).toMatchObject([{ id: order.id }]);
    expect((await call("GET", "/ruxstar/shop/orders", admin.token)).json().data).toEqual([]);
    expect((await call("GET", `/ruxstar/grocery/orders/${order.id}`, admin.token)).json().data).toMatchObject({ id: order.id, canMarkUnavailable: true });

    const down = await call("POST", `/ruxstar/grocery/products/${milk.id}/take-down`, admin.token, { reason: "Expired stock on sale." });
    expect(down.json().data).toMatchObject({ status: "removed", removal: { reason: "Expired stock on sale." } });
    expect((await anon(`/grocery/products/${milk.id}`)).statusCode).toBe(404);
    expect(await stack.db.notifications.countDocuments({ userId: owner.userId, type: "grocery.updated", title: "Ruxstar took down Toned milk" })).toBe(1);
    expect((await call("POST", `/ruxstar/shop/products/${rice.id}/take-down`, admin.token, { reason: "Wrong module." })).statusCode).toBe(404);

    forgetStats();
    const stats = (await call("GET", "/ruxstar/stats", admin.token)).json().data;
    const block = (module: string) => stats.modules.find((m: { module: string }) => m.module === module);
    expect(block("grocery")).toMatchObject({ businesses: { total: 1, live: 1 }, listings: { kind: "product", live: 1, takenDown: 1 }, orders: { today: 1, open: 1 } });
    expect(block("grocery").money).toMatchObject({ collectedToday: order.price.total });
    expect(block("shop")).toMatchObject({ businesses: { total: 1 }, listings: { kind: "product", live: 1, takenDown: 0 }, orders: { today: 0, open: 0 } });

    const patch = (module: string, payload: object) =>
      stack.app.inject({ method: "PATCH", url: `/v1/ruxstar/modules/${module}`, headers: web(admin.token, { "idempotency-key": randomUUID() }), payload });
    const rules = await patch("grocery", { groceryRules: { slotDays: 2, returnDays: 1 }, commissionBps: 800 });
    expect(rules.statusCode, rules.body).toBe(200);
    expect(rules.json().data).toMatchObject({ commissionBps: 800, groceryRules: { slotDays: 2, returnDays: 1, maxPacks: 6 }, shopRules: null });
    expect((await anon("/grocery/rules")).json().data).toMatchObject({ slotDays: 2, returnDays: 1, maxPacks: 6, commissionBps: 800, platformFee: 500 });
    expect((await anon("/shop/rules")).json().data).toMatchObject({ returnDays: 2, commissionBps: 2000, platformFee: 900 });
    expect((await patch("shop", { groceryRules: { slotDays: 2 } })).json().error.message).toBe("Grocery rules are set on the grocery module.");
    expect((await slotsOf(bizId)).slots.length).toBeLessThanOrEqual(2);

    const held = await call("POST", `/ruxstar/businesses/${bizId}/suspend`, admin.token, { reason: "Selling expired stock." });
    expect(held.statusCode, held.body).toBe(200);
    expect((await anon("/grocery?city=Hyderabad")).json().data).toEqual([]);
    expect((await anon(`/grocery/${bizId}`)).statusCode).toBe(404);
    expect((await call("GET", "/ruxstar/grocery/stores", admin.token)).json().data).toMatchObject([{ id: bizId, suspended: true }]);
  }, 90_000);

  it("keeps grocery and shops apart: each module's switch, commission, platform fee, listings and search by city", async () => {
    const owner = await vendor();
    const bizId = await store(owner);
    const shopId = await business(owner, "shop", "Lakshmi Fashions");
    await call("PUT", `/vendor/businesses/${shopId}/shop`, owner.token, { delivery: true, pickup: true, deliveryFee: FEE, returns: true });
    const tee = (await call("POST", `/vendor/businesses/${shopId}/products`, owner.token, { title: "Cotton T-shirt", options: [], variants: [{ price: 49_900, stock: 5 }] })).json().data;
    const rice = await product(owner, bizId, RICE);
    const milk = await product(owner, bizId, MILK);
    const customer = await person();

    expect((await anon("/grocery/categories")).json().data.map((c: { key: string }) => c.key)).toContain("dairy_eggs");
    expect((await anon("/grocery?city=hyderabad")).json().data).toMatchObject([{ id: bizId, name: "Nilgiri Fresh", type: "kirana", delivery: true, pickup: true }]);
    expect((await anon("/grocery?city=Pune")).json().data).toEqual([]);
    expect((await anon("/shop?city=Hyderabad")).json().data).toMatchObject([{ id: shopId }]);
    expect((await anon("/grocery/products?city=Hyderabad")).json().data.map((p: { id: string }) => p.id).sort()).toEqual([rice.id, milk.id].sort());
    expect((await anon("/grocery/products?category=dairy_eggs")).json().data).toMatchObject([{ id: milk.id }]);
    expect((await anon(`/grocery/products?shop=${bizId}&q=rice`)).json().data).toMatchObject([{ id: rice.id }]);
    expect((await anon("/shop/products?city=Hyderabad")).json().data).toMatchObject([{ id: tee.id }]);
    expect((await anon(`/shop/products/${rice.id}`)).statusCode).toBe(404);
    expect((await anon(`/grocery/products/${tee.id}`)).statusCode).toBe(404);
    expect((await anon(`/shop/${bizId}`)).statusCode).toBe(404);
    expect((await anon(`/grocery/${shopId}`)).statusCode).toBe(404);
    const catalog = (await anon("/vendor/catalog")).json().data;
    expect(catalog.categories.find((c: { module: string }) => c.module === "grocery")).toMatchObject({ label: "Groceries", live: true, types: [{ id: "supermarket" }, { id: "kirana" }, { id: "fruits_vegetables" }, { id: "dairy" }] });

    const groceryOrder = await paid(customer, bizId, { lines: [line(rice, "5 kg")] });
    const shopOrder = await call("POST", `/shop/${shopId}/orders`, customer.token, { returnTo: BACK, method: "delivery", address: ADDRESS, lines: [{ productId: tee.id, variantId: tee.variants[0].id, quantity: 1 }] });
    expect(shopOrder.statusCode, shopOrder.body).toBe(201);
    expect(shopOrder.json().data.order.orderNo).toBeLessThan(100_000_000);
    expect(groceryOrder.price.platformFee).toBe(500);
    expect(shopOrder.json().data.order.price.platformFee).toBe(900);
    expect((await orderDoc(groceryOrder.id)).price).toMatchObject({ commissionBps: 1000, commission: 3_600 });
    expect((await orderDoc(shopOrder.json().data.order.id)).price).toMatchObject({ commissionBps: 2000, commission: 9_980 });
    expect((await orderDoc(shopOrder.json().data.order.id)).module).toBe("shop");

    await stack.db.moduleSettings.updateOne({ module: "grocery" }, { $set: { live: false } });
    forgetModuleState();
    expect((await anon("/grocery")).json().data).toEqual([]);
    expect((await anon("/grocery/products")).json().data).toEqual([]);
    expect((await place(customer, bizId, { lines: [line(rice, "1 kg")], slot: { kind: "asap" } })).json().error.code).toBe("MODULE_OFF");
    expect((await call("POST", `/vendor/grocery/businesses/${bizId}/products`, owner.token, SOAP)).json().error.code).toBe("MODULE_OFF");
    expect((await anon("/shop")).json().data).toMatchObject([{ id: shopId }]);
    expect((await anon("/shop/products")).json().data).toMatchObject([{ id: tee.id }]);

    await stack.db.moduleSettings.updateOne({ module: "grocery" }, { $set: { live: true } });
    await stack.db.moduleSettings.updateOne({ module: "shop" }, { $set: { live: false } });
    forgetModuleState();
    expect((await anon("/shop")).json().data).toEqual([]);
    expect((await anon("/grocery")).json().data).toMatchObject([{ id: bizId }]);
  }, 90_000);
});
