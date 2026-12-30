import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CourierError, type CourierDesk, type CourierQuote, type DeliveryProof } from "../src/adapters/couriers.js";
import { startAuto } from "../src/modules/delivery/auto.js";
import { undeliverable } from "../src/modules/delivery/rates.js";
import { shopDeliveryOptions } from "../src/modules/shop/trips.js";
import { shopLedger, vendorLeftOf } from "../src/modules/shop/rules.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { HOOK_TOKEN, JOB_TOKEN, signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const BACK = "https://ruxstar.com/orders";
const SHOP_POINT = { lat: 17.4486, lng: 78.3908 };
const DROP_POINT = { lat: 17.48, lng: 78.42 };
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Kondapur", city: "Hyderabad", pincode: "500084" };

describe("automatic delivery", () => {
  let stack: Stack;
  let admin: User;
  let photo: Buffer;
  let pdf: Buffer;

  beforeAll(async () => {
    stack = await startStack(undefined, { couriers });
    admin = await signIn(stack, { admin: true });
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#406080" } }).jpeg().toBuffer();
    const doc = await PDFDocument.create();
    doc.addPage();
    pdf = Buffer.from(await doc.save());
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.podOrders.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.employments.deleteMany({}),
      stack.db.notifications.deleteMany({}),
      stack.db.deliveryJobs.deleteMany({}),
      stack.db.riderStates.deleteMany({}),
      stack.db.kycCases.deleteMany({}),
      stack.db.payouts.deleteMany({}),
      stack.db.riderPayoutMethods.deleteMany({}),
    ]);
    await stack.db.moduleSettings.updateOne(
      { module: "pod" },
      { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500, deliveryEnabled: true }, $unset: { gstinRequired: "" } },
    );
    await stack.db.moduleSettings.updateOne(
      { module: "delivery" },
      { $set: { live: true, couriers: true }, $unset: { riderRate: "", shopFeeMax: "", offerMinutes: "", areas: "", payoutFee: "", minPayout: "", pausedCouriers: "" } },
    );
    forgetModuleState();
    await stack.db.shopOrders.deleteMany({});
    await stack.db.courierCharges.deleteMany({});
    Object.assign(desk, { quotes: [quote(1, 6000), quote(2, 9000)], orders: new Map(), awbs: new Map(), asked: 0, noPrices: null, assigns: 0, cancelled: [], status: null, due: null, failed: null, proof: null, answers: [], charged: null, refuse: new Set(), loseAnswer: false, silent: false, noCancel: false });
  });

  const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" || method === "DELETE" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });

  let n = 0;
  async function person(opts: { vendor?: boolean; verified?: boolean; name?: string } = {}) {
    const user = await signIn(stack, opts.vendor ? { vendor: true } : {});
    const username = `rider${Date.now() % 1e6}${n++}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: opts.name ?? "Kiran Das", username } });
    if (opts.verified) await verifyIdentity(user);
    return { ...user, username };
  }

  async function verifyIdentity(user: User) {
    await stack.db.kycCases.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      track: "base",
      status: "approved",
      rejections: 0,
      steps: {},
      submittedAt: new Date(),
      review: null,
      ...stamp(),
    });
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { "kyc.base": "approved" } });
  }

  /** Delivery verification approved, as the Ruxstar team leaves it. */
  async function makeRider(user: User, plate = "TS09AB1234") {
    await stack.db.kycCases.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      track: "delivery",
      status: "approved",
      rejections: 0,
      steps: {
        licence: { number: `TS09${String(n++).padStart(11, "0")}`, photo: null, at: new Date() },
        vehicle: { type: "bike", number: plate, photo: null, at: new Date() },
      },
      submittedAt: new Date(),
      review: null,
      ...stamp(),
    });
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { "roles.delivery": true, "kyc.delivery": "approved" } });
  }

  async function partner(name: string) {
    const user = await person({ verified: true, name });
    await makeRider(user);
    expect((await call("POST", "/delivery/online", user.token, { online: true, city: "Hyderabad" })).json().data.online).toBe(true);
    return user;
  }

  /** A live tee shop pinned on the map: twelve shirts are ₹3,000 of items, plus the ₹5 platform fee. */
  async function teeShop(owner: User, deliveryFee?: object) {
    const created = await call("POST", "/vendor/businesses", owner.token, {
      module: "pod",
      type: "print_shop",
      name: "Rao Prints",
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
    });
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    const setup = await call("PATCH", `/vendor/businesses/${id}/pod`, owner.token, {
      products: ["tshirts"],
      cities: ["Hyderabad"],
      prices: [{ product: "tshirts", basePrice: 30_000, tiers: [{ from: 10, unitPrice: 25_000 }] }],
      ...(deliveryFee ? { deliveryFee } : {}),
    });
    expect(setup.statusCode).toBe(200);
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    await stack.db.businesses.updateOne({ _id: new ObjectId(id) }, { $set: { "location.point": SHOP_POINT } });
    return id;
  }

  async function paid(customer: User, shopId: string, address: object = { ...ADDRESS, point: DROP_POINT }, more: object = {}) {
    const file = (
      await stack.app.inject({
        method: "POST",
        url: "/v1/pod/files",
        headers: web(customer.token, { "content-type": "application/pdf", "x-file-name": "design.pdf" }),
        payload: pdf,
      })
    ).json().data;
    const res = await call("POST", "/pod/orders", customer.token, {
      shopId,
      product: "tshirts",
      options: { size: "M" },
      quantity: 12,
      fileIds: [file.id],
      address,
      returnTo: BACK,
      ...more,
    });
    if ("courier" in more && res.statusCode !== 201) return { refused: res.json().error, id: "", orderNo: 0, price: { delivery: 0, deliveryKm: null, total: 0 } };
    expect(res.statusCode, res.body).toBe(201);
    const url = new URL(res.json().data.checkoutUrl);
    expect((await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` })).json()).toEqual({ status: "placed" });
    return res.json().data.order as { id: string; orderNo: number; price: { delivery: number; deliveryKm: number | null; total: number } };
  }

  /** Shiprocket's side: what was booked and cancelled there, and how the next booking goes. */
  const desk = {
    quotes: [] as CourierQuote[],
    /** Price questions: how many were asked, and an error to answer with. */
    asked: 0,
    noPrices: null as CourierError | null,
    orders: new Map<string, number>(),
    awbs: new Map<number, { awb: string; courier: number }>(),
    assigns: 0,
    cancelled: [] as number[],
    status: null as number | null,
    due: null as string | null,
    failed: null as { attempt: number; reason: string | null } | null,
    proof: null as DeliveryProof | null,
    answers: [] as object[],
    charged: null as number | null,
    /** Courier ids that say no. */
    refuse: new Set<number>(),
    /** The booking goes through but the answer is lost. */
    loseAnswer: false,
    /** Bookings, or cancels, get no answer at all. */
    silent: false,
    noCancel: false,
  };
  const couriers: CourierDesk = {
    quotes: async () => {
      desk.asked += 1;
      if (desk.noPrices) throw desk.noPrices;
      return desk.quotes;
    },
    stateOf: async () => "Telangana",
    addPickup: async () => undefined,
    createOrder: async ({ key }) => {
      if (!desk.orders.has(key)) desk.orders.set(key, 100 + desk.orders.size);
      const id = desk.orders.get(key)!;
      return { orderId: id, shipmentId: id, awb: desk.awbs.get(id)?.awb ?? null };
    },
    assign: async (shipmentId, courier) => {
      const had = desk.awbs.get(shipmentId);
      if (had) return { awb: had.awb };
      if (desk.silent) throw new CourierError("No answer", false);
      if (desk.refuse.has(courier)) throw new CourierError("Not today", true);
      desk.assigns += 1;
      desk.awbs.set(shipmentId, { awb: `AWB${shipmentId}`, courier });
      if (desk.loseAnswer) {
        desk.loseAnswer = false;
        throw new CourierError("No answer", false);
      }
      return { awb: `AWB${shipmentId}` };
    },
    requestPickup: async () => undefined,
    label: async (id) => `https://labels.test/${id}.pdf`,
    cancel: async (id) => {
      if (desk.noCancel) throw new CourierError("No answer", false);
      desk.cancelled.push(id);
    },
    track: async () => (desk.status ? { status: desk.status, label: "x", due: desk.due, proof: desk.proof } : null),
    failedAttempt: async () => desk.failed,
    answerFailed: async (_awb, answer) => {
      if (desk.silent) throw new CourierError("No answer", false);
      desk.answers.push(answer);
    },
    charged: async () => desk.charged,
  };
  const quote = (id: number, charge: number, returnCharge = 4000): CourierQuote => ({ id, name: `Courier ${id}`, charge, returnCharge, hours: 48, pickup: null, onTime: null, returns: null, rating: null });
  const PARCEL = { grams: 500, length: 30, breadth: 20, height: 5 };
  const FAR = { ...ADDRESS, city: "Pune", pincode: "411001", point: { lat: 18.5204, lng: 73.8567 } };

  const doc = async (id: string) => (await stack.db.podOrders.findOne({ _id: new ObjectId(id) }))!;
  const sweep = () => stack.app.inject({ method: "POST", url: "/jobs/deliveries", headers: { authorization: `Bearer ${JOB_TOKEN}` } });
  const update = (awb: string, token = HOOK_TOKEN) => stack.app.inject({ method: "POST", url: "/webhooks/courier-updates", headers: { "x-api-key": token }, payload: { awb, shipment_status_id: 7 } });
  const booked = (owner: User) => stack.db.ledgerEntries.find({ kind: "courier", accountId: `vendor:${owner.userId.toHexString()}` }).toArray();
  const taken = async (owner: User) => (await booked(owner)).reduce((s, e) => s - e.signedPaise, 0);
  const balanced = async () => {
    const sums = await stack.db.ledgerEntries.aggregate<{ total: number }>([{ $group: { _id: "$txnId", total: { $sum: "$signedPaise" } } }]).toArray();
    expect(sums.every((s) => s.total === 0)).toBe(true);
  };
  const runOut = async (id: string) => {
    const past = new Date(Date.now() - 1000);
    await stack.db.podOrders.updateOne({ _id: new ObjectId(id) }, { $set: { "delivery.offerUntil": past } });
    await stack.db.deliveryJobs.updateMany({ orderId: new ObjectId(id), status: "offered" }, { $set: { offerUntil: past } });
    expect((await sweep()).statusCode).toBe(200);
  };
  async function makeReady(owner: User, id: string, parcel: object | null = PARCEL) {
    expect((await call("POST", `/vendor/orders/${id}/status`, owner.token, { status: "accepted" })).statusCode).toBe(200);
    const res = await call("POST", `/vendor/orders/${id}/status`, owner.token, { status: "ready", ...(parcel ? { parcel } : {}) });
    expect(res.statusCode).toBe(200);
    return res.json().data;
  }
  async function autoShop() {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": false, "pod.serveAll": true } });
    return { owner, shopId, customer: await signIn(stack) };
  }

  describe("the customer picks the courier", () => {
    /** Each test has its own weight, so a price kept for one is never seen by another. */
    async function weighed(grams: number) {
      const shop = await autoShop();
      const id = new ObjectId(shop.shopId);
      const { minQuantity: _m, model: _o, ...price } = (await stack.db.businesses.findOne({ _id: id }))!.pod!.prices[0]!;
      expect((await call("PATCH", `/vendor/businesses/${shop.shopId}/pod`, shop.owner.token, { prices: [{ product: "tshirts", basePrice: price.basePrice, tiers: price.tiers, unitGrams: grams }] })).statusCode).toBe(200);
      desk.quotes = [{ ...quote(1, 6000), hours: 96, onTime: 5, pickup: 5 }, { ...quote(2, 9000), hours: 24 }, { ...quote(3, 5000), hours: null, onTime: 0, pickup: 0, returns: 0 }];
      return shop;
    }
    const ask = async (customer: User, shopId: string, more: object) =>
      (await call("POST", "/pod/quote", customer.token, { shopId, product: "tshirts", options: { size: "M" }, quantity: 12, fileIds: [], ...more })).json();
    type Choice = { id: number; charge: number; due: string | null; labels: string[] };
    const toFar = { city: FAR.city, pincode: FAR.pincode };
    const agreed = ({ id, charge, due }: Choice) => ({ courier: { id, charge, due } });

    it("shows recommended, cheapest and fastest with their price, only where a courier would take it", async () => {
      const { owner, shopId, customer } = await weighed(101);
      const { data } = await ask(customer, shopId, { courier: null, address: toFar });
      expect(data.couriers.map((c: Choice) => [c.id, c.labels])).toEqual([[1, ["Recommended"]], [3, ["Cheapest"]], [2, ["Fastest"]]]);
      expect(data.couriers[1].due).toBeNull();
      expect(data.couriers[0].due > data.couriers[2].due).toBe(true);
      expect(data).toMatchObject({ courier: 1, delivery: 6000, total: 300_000 + 500 + 6000, deliveryKnown: true });
      expect(await ask(customer, shopId, { courier: 2, address: toFar })).toMatchObject({ data: { courier: 2, delivery: 9000, total: 309_500 } });
      // Apps from before this, Ruxstar's own area, pickup and no address yet: the shop's fee, as before.
      for (const more of [{ address: toFar }, { courier: null, address: { city: "Hyderabad", pincode: "500084" } }, { courier: null }]) {
        const same = await ask(customer, shopId, more);
        expect(same.data).toMatchObject({ delivery: 0, total: 300_500 });
        expect(same.data.couriers).toBeUndefined();
      }
      const page = async () => (await call("GET", `/pod/shops/${shopId}`, customer.token)).json().data.catalog[0].byCourier;
      expect(await page()).toBe(true);
      // An older app saves prices without the weight: it stays. Null takes it away.
      const save = (more: object) => call("PATCH", `/vendor/businesses/${shopId}/pod`, owner.token, { prices: [{ product: "tshirts", basePrice: 30_000, tiers: [{ from: 10, unitPrice: 25_000 }], ...more }] });
      await save({});
      expect(await page()).toBe(true);
      expect((await save({ unitGrams: null })).json().data.pod.prices[0].unitGrams ?? null).toBeNull();
      expect(await page()).toBeUndefined();
      expect((await ask(customer, shopId, { courier: null, address: toFar })).data.couriers).toBeUndefined();
    }, 120_000);

    it("books the one the customer paid for, straight away, and costs the shop nothing", async () => {
      const { owner, shopId, customer } = await weighed(102);
      await partner("Asha");
      const { data } = await ask(customer, shopId, { courier: 2, address: toFar });
      const order = await paid(customer, shopId, FAR, agreed(data.couriers.find((c: Choice) => c.id === 2)));
      expect(order.price).toMatchObject({ delivery: 9000, total: 309_500 });
      // Switching to Self staff later doesn't take away what the customer paid for.
      await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": true } });
      expect((await call("GET", `/vendor/orders/${order.id}/delivery`, owner.token)).json().data.askParcel).toBe(true);
      await makeReady(owner, order.id);
      const after = await doc(order.id);
      expect(after).toMatchObject({ pickedCourier: { id: 2, charge: 9000 }, courier: { name: "Courier 2" }, courierCost: 9000, shipment: { state: "booked" } });
      expect(await stack.db.deliveryJobs.countDocuments({})).toBe(0);
      await Promise.all([sweep(), sweep()]);
      expect(await taken(owner)).toBe(9000);
      await balanced();
      const { price } = (await call("GET", `/vendor/orders/${order.id}`, owner.token)).json().data;
      expect(price.payoutLeft).toBe(price.items - price.commission);
      expect((await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.pickedCourier).toMatchObject({ name: "Courier 2", charge: 9000 });
    }, 120_000);

    it("doesn't need the map to find an address a courier goes to, only one of our own trips does", async () => {
      const { owner, shopId, customer } = await weighed(105);
      await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.deliveryFee": { base: 2000, includedKm: 2, perKm: 1000 } } });
      const { point: _p, ...unmapped } = FAR;
      const { data } = await ask(customer, shopId, { courier: 2, address: { ...toFar, line: FAR.line } });
      expect(data).toMatchObject({ courier: 2, delivery: 9000, deliveryKnown: true });
      expect((await ask(customer, shopId, { address: { ...toFar, line: FAR.line } })).error.message).toContain("on the map");
      expect(await paid(customer, shopId, unmapped, { courier: undefined })).toMatchObject({ refused: { message: expect.stringContaining("on the map") } });
      const order = await paid(customer, shopId, unmapped, agreed(data.couriers.find((c: Choice) => c.id === 2)));
      await makeReady(owner, order.id);
      expect(await doc(order.id)).toMatchObject({ address: { point: null }, courierCost: 9000, shipment: { state: "booked" } });
    }, 120_000);

    it("asks again when the price rose, the date moved or the courier is gone, and never charges more than shown", async () => {
      const { shopId, customer } = await weighed(103);
      const { data } = await ask(customer, shopId, { courier: 1, address: toFar });
      const first = data.couriers[0] as Choice;
      const tryWith = (list: CourierQuote[]) => {
        desk.quotes = list;
        return paid(customer, shopId, FAR, agreed(first));
      };
      expect(await tryWith([{ ...quote(1, 6100), hours: 96 }])).toMatchObject({ refused: { code: "CONFLICT", message: expect.stringContaining("price") } });
      expect(await tryWith([{ ...quote(1, 6000), hours: 200 }])).toMatchObject({ refused: { code: "CONFLICT", message: expect.stringContaining("date") } });
      expect(await tryWith([quote(2, 1000)])).toMatchObject({ refused: { code: "CONFLICT", message: expect.stringContaining("isn't available") } });
      expect(await stack.db.podOrders.countDocuments({})).toBe(0);
      // The refused try refreshed the price shown.
      expect((await ask(customer, shopId, { courier: 1, address: toFar })).data).toMatchObject({ courier: 2, delivery: 1000 });
      expect((await tryWith([{ ...quote(1, 5500), hours: 90 }])).price).toMatchObject({ delivery: 5500, total: 306_000 });
      desk.noPrices = new CourierError("No answer", false);
      expect(await paid(customer, shopId, FAR, agreed(first))).toMatchObject({ refused: { code: "VALIDATION_FAILED" } });
    }, 120_000);

    it("tries the others when that courier says no, at no cost to the customer", async () => {
      const { owner, shopId, customer } = await weighed(104);
      const { data } = await ask(customer, shopId, { courier: 3, address: toFar });
      const order = await paid(customer, shopId, FAR, agreed(data.couriers.find((c: Choice) => c.id === 3)));
      expect(order).not.toHaveProperty("refused");
      desk.refuse = new Set([3]);
      await makeReady(owner, order.id);
      const after = await doc(order.id);
      desk.refuse = new Set();
      expect(after).toMatchObject({ courier: { name: "Courier 1" }, courierCost: 6000, price: { delivery: 5000, total: 305_500 } });
      expect(await taken(owner)).toBe(6000);
      await balanced();
    }, 120_000);
  });

  it("asks the shop's own person, then Ruxstar partners, then books one courier, one at a time", async () => {
    const { owner, shopId, customer } = await autoShop();
    const own = await partner("Kiran");
    await stack.db.employments.insertOne({ _id: new ObjectId(), userId: own.userId, businessId: new ObjectId(shopId), status: "active", current: true, permissions: ["orders.deliver"], ...stamp() } as never);
    const order = await paid(customer, shopId);
    expect((await call("GET", `/vendor/orders/${order.id}/delivery`, owner.token)).json().data.askParcel).toBe(true);
    const first = await makeReady(owner, order.id);
    expect(first).toMatchObject({ delivery: { carrier: "team", status: "offered" }, sending: { state: "finding", turn: "team" } });
    await runOut(order.id);
    expect((await doc(order.id)).delivery).toMatchObject({ carrier: "partner", status: "offered" });
    await runOut(order.id);
    const after = await doc(order.id);
    expect(after).toMatchObject({ status: "ready", delivery: { status: "cancelled" }, shipment: { state: "booked", awb: "AWB100", labelUrl: "https://labels.test/100.pdf" }, courierCost: 6000, courier: { name: "Courier 1" } });
    expect(await taken(owner)).toBe(6000);
    await balanced();
    const view = (await call("GET", `/vendor/orders/${order.id}`, owner.token)).json().data;
    expect(view.sending).toMatchObject({ state: "courier", courier: { name: "Courier 1", charge: 6000, labelUrl: "https://labels.test/100.pdf", canCancel: true } });
    expect(view.price.payoutLeft).toBe(view.price.payout - 6000);
    // Nobody else can take it now, by hand or by a second run.
    expect((await call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" })).json().error.code).toBe("ORDER_STATE");
    expect((await call("POST", `/vendor/orders/${order.id}/status`, owner.token, { status: "out_for_delivery" })).json().error.code).toBe("ORDER_STATE");
    await Promise.all([sweep(), sweep()]);
    expect(desk.assigns).toBe(1);
    expect(await taken(owner)).toBe(6000);
  }, 120_000);

  it("sends a far order straight by courier, follows it, and changes nothing on repeated or made-up updates", async () => {
    const { owner, shopId, customer } = await autoShop();
    await partner("Asha");
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    expect(await stack.db.deliveryJobs.countDocuments({})).toBe(0);
    const awb = (await doc(order.id)).shipment!.awb!;
    expect((await update(awb, "wrong-token-of-the-same-size")).statusCode).toBe(401);
    // It says delivered, but Shiprocket itself knows of no scan yet.
    expect((await update(awb)).statusCode).toBe(200);
    expect((await doc(order.id)).status).toBe("ready");
    desk.status = 42;
    await update(awb);
    expect((await doc(order.id)).status).toBe("out_for_delivery");
    expect((await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.courier).toMatchObject({ reference: awb });
    desk.status = 7;
    await Promise.all([update(awb), update(awb)]);
    await update(awb);
    const done = await doc(order.id);
    expect(done).toMatchObject({ status: "delivered", shipment: { state: "delivered" }, courierCost: 6000 });
    expect(done.timeline.filter((t) => t.status === "delivered")).toHaveLength(1);
    expect(await taken(owner)).toBe(6000);
    await balanced();
  }, 120_000);

  it("finishes a booking whose answer was lost, without booking or charging twice", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    desk.loseAnswer = true;
    await makeReady(owner, order.id);
    expect((await doc(order.id)).shipment).toMatchObject({ state: "booking", awb: null });
    expect(await taken(owner)).toBe(0);
    // The charge is held meanwhile, so the shop can't refund it away.
    const held = (await call("GET", `/vendor/orders/${order.id}`, owner.token)).json().data;
    expect(held.refundable).toBe(held.price.payout - 9000);
    await sweep();
    expect((await doc(order.id)).shipment!.state).toBe("booking");
    await stack.db.podOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { "shipment.lease": new Date(0) } });
    await Promise.all([sweep(), sweep(), sweep()]);
    expect((await doc(order.id)).shipment).toMatchObject({ state: "booked", awb: "AWB100" });
    expect([desk.assigns, desk.orders.size, await taken(owner)]).toEqual([1, 1, 6000]);
    await balanced();
  }, 120_000);

  it("stops an unclear booking after two hours, only once Shiprocket confirms the cancel", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    desk.silent = true;
    await makeReady(owner, order.id);
    const later = () => stack.db.podOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { "shipment.lease": new Date(0), "shipment.createdAt": new Date(Date.now() - 3 * 60 * 60_000) } });
    await later();
    desk.noCancel = true;
    await sweep();
    expect((await doc(order.id)).shipment!.state).toBe("booking");
    await later();
    desk.noCancel = false;
    await sweep();
    expect(await doc(order.id)).toMatchObject({ status: "ready", shipment: { state: "failed" }, auto: { state: "stuck", why: "Shiprocket didn't answer." } });
    expect(desk.cancelled).toEqual([100]);
    expect(await taken(owner)).toBe(0);
  }, 120_000);

  it("tries the next courier when one refuses, and says why when none can", async () => {
    const { owner, shopId, customer } = await autoShop();
    const [a, b, c, d] = [await paid(customer, shopId, FAR), await paid(customer, shopId, FAR), await paid(customer, shopId, FAR), await paid(customer, shopId, FAR)];
    desk.refuse.add(1);
    await makeReady(owner, a!.id);
    expect(await doc(a!.id)).toMatchObject({ shipment: { state: "booked" }, courier: { name: "Courier 2" }, courierCost: 9000 });
    desk.refuse.add(2);
    expect((await makeReady(owner, b!.id)).sending).toMatchObject({ state: "stuck", why: "No courier would take the parcel." });
    expect(desk.cancelled).toHaveLength(1);
    desk.refuse.clear();
    expect((await makeReady(owner, c!.id, null)).sending).toMatchObject({ state: "stuck", hasParcel: false, why: "The parcel's weight and size are missing." });
    desk.quotes = [quote(1, 9_000_000)];
    expect((await makeReady(owner, d!.id)).sending.why).toContain("more than the shop's share");
    expect(await taken(owner)).toBe(9000);
    // The team adds the parcel and sends it again.
    desk.quotes = [quote(1, 6000)];
    const again = await call("POST", `/ruxstar/deliveries/print/${c!.id}/automatic`, admin.token, { parcel: PARCEL });
    expect(again.json().data).toMatchObject({ sending: { state: "courier" }, courier: { name: "Courier 1" } });
    expect(await taken(owner)).toBe(15000);
    await balanced();
  }, 120_000);

  it("gives the charge back once when the courier is cancelled before pickup, and never after", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    const listed = async (status: string) => (await call("GET", `/ruxstar/deliveries?status=${status}`, admin.token)).json().data.length;
    expect([await listed("waiting"), await listed("moving")]).toEqual([0, 1]);
    const cancel = () => call("POST", `/ruxstar/deliveries/print/${order.id}/courier-cancel`, admin.token, { reason: "Customer asked" });
    const codes = (await Promise.all([cancel(), cancel()])).map((r) => r.statusCode).sort();
    expect(codes[0]).toBe(200);
    expect(codes[1]).toBeGreaterThanOrEqual(400);
    expect(await doc(order.id)).toMatchObject({ status: "ready", courier: null, courierCost: 0, shipment: { state: "cancelled" }, auto: { state: "off" } });
    expect(await taken(owner)).toBe(0);
    expect([await listed("waiting"), await listed("moving")]).toEqual([1, 0]);
    await sweep();
    expect(desk.assigns).toBe(1);
    // Sent again, it is a new booking; once collected it can't be cancelled.
    expect((await call("POST", `/ruxstar/deliveries/print/${order.id}/automatic`, admin.token, {})).statusCode).toBe(200);
    expect([desk.assigns, await taken(owner)]).toEqual([2, 6000]);
    desk.status = 42;
    await update((await doc(order.id)).shipment!.awb!);
    expect((await cancel()).json().error.code).toBe("ORDER_STATE");
    await balanced();
  }, 120_000);

  it("charges a returned parcel's trip back once and hands the order to people", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    const awb = (await doc(order.id)).shipment!.awb!;
    desk.status = 9;
    await update(awb);
    expect(await doc(order.id)).toMatchObject({ status: "out_for_delivery", shipment: { state: "returning" } });
    desk.status = 10;
    await Promise.all([update(awb), update(awb)]);
    await update(awb);
    expect(await doc(order.id)).toMatchObject({ status: "ready", courier: null, courierCost: 10_000, shipment: { state: "returned" }, auto: { state: "stuck" } });
    expect(await taken(owner)).toBe(10_000);
    await sweep();
    expect(desk.assigns).toBe(1);
    await balanced();
  }, 120_000);

  it("shows the courier's own arrival day, and tells of each failed attempt once", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    const awb = (await doc(order.id)).shipment!.awb!;
    const seen = async () => (await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.courier;
    const told = () => stack.db.notifications.countDocuments({ title: `Delivery attempt failed: #${order.orderNo}` });
    desk.status = 42;
    await update(awb);
    expect(await seen()).toMatchObject({ due: null, failed: null });
    desk.due = "2099-01-05";
    await update(awb);
    expect((await seen()).due).toBe("2099-01-05");
    desk.due = "2020-01-05";
    await update(awb);
    expect((await seen()).due).toBeNull();
    Object.assign(desk, { status: 21, failed: { attempt: 1, reason: "Customer not available" } });
    await Promise.all([update(awb), update(awb)]);
    await update(awb);
    expect((await seen()).failed).toEqual({ attempt: 1, reason: "Customer not available" });
    expect(await told()).toBe(2);
    // Out again, then a second attempt fails: told again.
    desk.status = 17;
    await update(awb);
    expect((await seen()).failed).toBeNull();
    Object.assign(desk, { status: 21, failed: { attempt: 2, reason: null } });
    await update(awb);
    expect((await seen()).failed).toEqual({ attempt: 2, reason: null });
    expect(await told()).toBe(4);
    expect(await taken(owner)).toBe(6000);
  }, 120_000);

  it("lets the team ask for another try or a return, once for each failed attempt", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    const answer = (what: string, token = admin.token) => call("POST", `/ruxstar/deliveries/print/${order.id}/courier-attempt`, token, { do: what, reason: "The customer is home now" });
    const detail = async () => (await call("GET", `/ruxstar/deliveries/print/${order.id}`, admin.token)).json().data;
    const awb = (await doc(order.id)).shipment!.awb!;
    const fails = async (attempt: number) => {
      Object.assign(desk, { status: 21, failed: { attempt, reason: "Customer not available" } });
      await update(awb);
    };
    expect((await answer("retry")).statusCode).toBe(409);
    await fails(1);
    expect((await detail()).attempt).toEqual({ canRetry: true });
    expect((await answer("retry", owner.token)).statusCode).toBeGreaterThanOrEqual(403);

    // No answer from Shiprocket: nothing is recorded, so it can be asked again.
    desk.silent = true;
    expect((await answer("retry")).statusCode).toBe(409);
    desk.silent = false;
    const both = await Promise.all([answer("retry"), answer("retry")]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(desk.answers).toHaveLength(1);
    const { date } = desk.answers[0] as { date: string };
    expect(new Date(date).getUTCDay()).not.toBe(0);
    expect(Date.parse(date)).toBeGreaterThan(Date.now() - 12 * 60 * 60_000);
    expect((await detail()).attempt).toBeNull();
    expect((await doc(order.id)).status).toBe("out_for_delivery");

    await fails(3);
    expect((await detail()).attempt).toEqual({ canRetry: false });
    expect((await answer("retry")).statusCode).toBe(409);
    expect((await answer("return")).statusCode).toBe(200);
    expect(desk.answers[1]).toEqual({ do: "return", note: "The customer is home now" });
    // The return itself is charged only when the parcel is back.
    expect(await taken(owner)).toBe(6000);
  });

  it("keeps the courier's proof, and lists a delivery without any until it comes", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    const list = async () => (await call("GET", "/ruxstar/courier-charges", admin.token)).json().data;
    const proof = async () => (await call("GET", `/ruxstar/deliveries/print/${order.id}`, admin.token)).json().data.proof;
    expect(await proof()).toBeNull();
    desk.status = 7;
    await update((await doc(order.id)).shipment!.awb!);
    expect((await doc(order.id)).status).toBe("delivered");
    expect(await proof()).toEqual({ how: "none", url: null });
    // Staff find it again after it was delivered, and not among the moving ones.
    const listed = async (status: string) => (await call("GET", `/ruxstar/deliveries?status=${status}&q=${order.orderNo}`, admin.token)).json().data.map((o: { id: string }) => o.id);
    expect([await listed("delivered"), await listed("moving")]).toEqual([[order.id], []]);
    expect((await call("GET", `/ruxstar/deliveries/print/${order.id}`, admin.token)).json().data.next).toBe("Delivered. Nothing to do.");
    expect(await list()).toMatchObject([{ orderId: order.id, noProof: true }]);

    desk.proof = { how: "photo", url: "https://courier.test/1.png" };
    await stack.db.courierCharges.updateMany({}, { $set: { checkedAt: new Date(Date.now() - 25 * 60 * 60_000) } });
    await sweep();
    expect(await proof()).toEqual(desk.proof);
    expect(await list()).toEqual([]);
    await balanced();
  });

  it("lists what Shiprocket charged differently from the shop, and moves no money", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id);
    const list = async (token = admin.token) => (await call("GET", "/ruxstar/courier-charges", token)).json();
    const aDayOn = async () => {
      await stack.db.courierCharges.updateMany({}, { $set: { checkedAt: new Date(Date.now() - 25 * 60 * 60_000) } });
      await sweep();
    };
    expect((await list(owner.token)).error.code).toBe("FORBIDDEN");
    // Not said yet, then the same as the shop paid: nothing to show.
    for (const charged of [null, 6000]) {
      desk.charged = charged;
      await aDayOn();
      expect((await list()).data).toEqual([]);
    }
    desk.charged = 8500;
    await sweep();
    expect((await list()).data).toEqual([]);
    await aDayOn();
    expect((await list()).data).toMatchObject([{ kind: "print", orderNo: order.orderNo, courier: "Courier 1", taken: 6000, charged: 8500 }]);
    expect(await taken(owner)).toBe(6000);
    // The return is taken from the shop too, and counted.
    const awb = (await doc(order.id)).shipment!.awb!;
    desk.status = 10;
    await update(awb);
    expect((await list()).data).toEqual([]);
    desk.charged = 10_000;
    await aDayOn();
    expect((await list()).data).toEqual([]);
    expect(await taken(owner)).toBe(10_000);
    // A cancelled booking leaves nothing to compare.
    const second = await paid(customer, shopId, FAR);
    desk.status = null;
    await makeReady(owner, second.id);
    expect(await stack.db.courierCharges.countDocuments({})).toBe(2);
    await call("POST", `/ruxstar/deliveries/print/${second.id}/courier-cancel`, admin.token, { reason: "Customer asked" });
    expect(await stack.db.courierCharges.countDocuments({})).toBe(1);
    await balanced();
  }, 120_000);

  it("lets the team compare couriers and book the one they choose, once, at today's price", async () => {
    const { owner, shopId, customer } = await autoShop();
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": true } });
    const order = await paid(customer, shopId, FAR);
    await makeReady(owner, order.id, null);
    const path = `/ruxstar/deliveries/print/${order.id}`;
    const prices = (body: object, token = admin.token) => call("POST", `${path}/courier-prices`, token, body);
    const book = (body: object, token = admin.token) => call("POST", `${path}/courier-book`, token, body);
    desk.quotes = [{ ...quote(1, 6000), hours: 96 }, { ...quote(2, 9000), hours: 24, pickup: 5, onTime: 5, returns: 5, rating: 5 }, quote(3, 9_000_000)];
    expect((await prices({}, owner.token)).json().error.code).toBe("FORBIDDEN");
    expect((await book({ courierId: 1, charge: 6000, parcel: PARCEL }, owner.token)).json().error.code).toBe("FORBIDDEN");
    expect((await prices({})).json().error.message).toContain("weight and size are missing");
    const { offers } = (await prices({ parcel: PARCEL })).json().data;
    expect(offers.map((o: { id: number }) => o.id)[0]).toBe(2);
    expect(offers.find((o: { id: number }) => o.id === 2)).toMatchObject({ best: true, cheapest: false, fastest: true, history: true, affordable: true });
    expect(offers.find((o: { id: number }) => o.id === 1)).toMatchObject({ best: false, cheapest: true, fastest: false, history: false, affordable: true });
    expect(offers.find((o: { id: number }) => o.id === 3).affordable).toBe(false);
    expect([desk.assigns, await taken(owner)]).toEqual([0, 0]);
    // An old price, one the share doesn't cover, and one nobody offers are refused.
    expect((await book({ courierId: 1, charge: 5000, parcel: PARCEL })).json().error.code).toBe("CONFLICT");
    expect((await book({ courierId: 3, charge: 9_000_000 })).json().error.code).toBe("ORDER_STATE");
    expect((await book({ courierId: 77, charge: 6000 })).json().error.code).toBe("CONFLICT");
    expect(desk.assigns).toBe(0);
    const both = await Promise.all([book({ courierId: 1, charge: 6000 }), book({ courierId: 1, charge: 6000 })]);
    expect(both.filter((r) => r.statusCode === 200).length).toBeGreaterThanOrEqual(1);
    expect(await doc(order.id)).toMatchObject({ courier: { name: "Courier 1" }, courierCost: 6000, auto: { state: "off" }, shipment: { state: "booked", ranking: { version: 1, by: "staff" } } });
    expect((await doc(order.id)).shipment!.ranking!.offers).toHaveLength(3);
    expect([desk.assigns, await taken(owner)]).toEqual([1, 6000]);
    expect((await prices({})).json().error.code).toBe("ORDER_STATE");
    // A courier that refuses leaves the order free and uncharged.
    const second = await paid(customer, shopId, FAR);
    await makeReady(owner, second.id);
    desk.refuse.add(1);
    expect((await call("POST", `/ruxstar/deliveries/print/${second.id}/courier-book`, admin.token, { courierId: 1, charge: 6000 })).json().error.code).toBe("ORDER_STATE");
    expect(await doc(second.id)).toMatchObject({ status: "ready", shipment: { state: "failed" } });
    expect(await taken(owner)).toBe(6000);
    await balanced();
  }, 120_000);

  it("sends a paused courier nothing new, while its parcels go on", async () => {
    const { owner, shopId, customer } = await autoShop();
    const first = await paid(customer, shopId, FAR);
    await makeReady(owner, first.id);
    const { awb, options, at } = (await doc(first.id)).shipment!;
    expect(options[at]!.name).toBe("Courier 1");
    const save = (pausedCouriers: object[], token = admin.token) => call("PATCH", "/ruxstar/modules/delivery", token, { pausedCouriers });
    expect((await save([{ courier: "Courier 1", area: null }], owner.token)).json().error.code).toBe("FORBIDDEN");
    expect((await save([{ courier: "Courier 1", area: "4110" }])).json().error.code).toBe("VALIDATION_FAILED");
    expect((await call("PATCH", "/ruxstar/modules/pod", admin.token, { pausedCouriers: [] })).json().error.code).toBe("VALIDATION_FAILED");
    // Paused in Pune only.
    const saved = await save([{ courier: " courier 1 ", area: "Pune" }]);
    expect(saved.json().data.delivery.pausedCouriers).toEqual([{ courier: "courier 1", area: "pune" }]);
    const second = await paid(customer, shopId, FAR);
    await makeReady(owner, second.id);
    expect((await doc(second.id)).courier!.name).toBe("Courier 2");
    desk.status = 7;
    await update(awb!);
    expect((await doc(first.id)).status).toBe("delivered");
    const shop = { name: "Rao", ownDelivery: false, pickup: true, pincode: "500081" };
    const to = (pincode: string, city: string) => undeliverable(stack.db, shop, "shopPartners", { city, pincode }, couriers);
    await save([{ courier: "courier", area: "pune" }]);
    expect(await to("411002", "Pune")).toContain("can't deliver to this address");
    expect(await to("560002", "Bengaluru")).toBeNull();
    const third = await paid(customer, shopId, { ...FAR, city: "Bengaluru", pincode: "560001" });
    await save([{ courier: "courier", area: "560001" }]);
    expect((await makeReady(owner, third.id)).sending).toMatchObject({ state: "stuck", why: "Every courier that serves this address is paused." });
    await save([]);
    expect(await to("411002", "Pune")).toBeNull();
    expect(await stack.db.auditLogs.countDocuments({ action: "module_settings.update", "diff.pausedCouriers": { $exists: true } })).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it("keeps claims against a courier apart from the customer's case, one open of each kind", async () => {
    const { owner, shopId, customer } = await autoShop();
    const order = await paid(customer, shopId, FAR);
    const path = `/ruxstar/deliveries/print/${order.id}/claims`;
    const claim = (kind: string, token = admin.token) => call("POST", path, token, { kind, note: "The box was open at the door." });
    expect((await claim("lost")).json().error.message).toBe("No courier had this parcel.");
    await makeReady(owner, order.id);
    const awb = (await doc(order.id)).shipment!.awb!;
    expect((await claim("lost", owner.token)).json().error.code).toBe("FORBIDDEN");
    const two = await Promise.all([claim("damaged"), claim("damaged")]);
    expect(two.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await claim("lost")).json().data.claims).toMatchObject([{ kind: "lost", status: "open" }, { kind: "damaged", status: "open", courier: "Courier 1", reference: awb }]);
    // The customer reports and is answered while the claim is open.
    desk.status = 7;
    await update(awb);
    expect((await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.canReport).toBe(true);
    const [lost, damaged] = (await call("GET", `/ruxstar/deliveries/print/${order.id}`, admin.token)).json().data.claims as { id: string }[];
    const close = (id: string, body: object) => call("POST", `${path}/${id}/close`, admin.token, { note: "Their answer by email.", ...body });
    expect((await close(damaged!.id, { result: "paid" })).json().error.code).toBe("VALIDATION_FAILED");
    const entries = await stack.db.ledgerEntries.countDocuments({});
    expect((await close(damaged!.id, { result: "paid", amount: 50_000 })).statusCode).toBe(200);
    expect((await close(damaged!.id, { result: "refused" })).json().error.code).toBe("ORDER_STATE");
    expect((await close(lost!.id, { result: "refused" })).json().data.claims).toMatchObject([{ kind: "lost", status: "refused", amount: null }, { kind: "damaged", status: "paid", amount: 50_000 }]);
    expect(await stack.db.ledgerEntries.countDocuments({})).toBe(entries);
    expect((await claim("damaged")).statusCode).toBe(200);
  }, 120_000);

  it("takes one delivery rating from the buyer, and reports each order once under who delivered it", async () => {
    const { owner, shopId, customer } = await autoShop();
    const [sent, own, waiting] = [await paid(customer, shopId, FAR), await paid(customer, shopId), await paid(customer, shopId)];
    const rate = (id: string, stars: number, user = customer, text?: string) => call("PUT", `/pod/orders/${id}/delivery-rating`, user.token, { stars, ...(text ? { text } : {}) });
    expect((await rate(sent.id, 5)).json().error.code).toBe("ORDER_STATE");
    await makeReady(owner, sent.id);
    desk.status = 7;
    await update((await doc(sent.id)).shipment!.awb!);
    expect((await rate(sent.id, 5, owner)).json().error.code).toBe("NOT_FOUND");
    expect((await rate(sent.id, 6)).statusCode).toBe(400);
    expect((await rate(sent.id, 2, customer, "Late")).json().data).toMatchObject({ deliveryRating: { stars: 2, text: "Late" }, rateDeliveryUntil: expect.any(String) });
    expect((await rate(sent.id, 4)).json().data.deliveryRating).toEqual({ stars: 4, text: null });
    // The shop doesn't see it.
    expect((await call("GET", `/vendor/orders/${sent.id}`, owner.token)).json().data.deliveryRating).toBeUndefined();
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": true } });
    await makeReady(owner, own.id, null);
    for (const status of ["out_for_delivery", "delivered"]) expect((await call("POST", `/vendor/orders/${own.id}/status`, owner.token, { status })).statusCode).toBe(200);
    await makeReady(owner, waiting.id, null);

    const report = (query = "", token = admin.token) => call("GET", `/ruxstar/delivery-report${query}`, token);
    expect((await report("", owner.token)).json().error.code).toBe("FORBIDDEN");
    const all = (await report()).json().data;
    expect(all).toMatchObject({ days: 30, orders: 2, cities: ["hyderabad", "pune"], capped: false });
    expect(all.lines.find((l: { way: string }) => l.way === "courier")).toMatchObject({ courier: "Courier 1", automatic: true, orders: 1, delivered: 1, moving: 0, other: 0, failures: 0, returns: 0, cost: 6000, stars: 4, ratings: 1, assignMinutes: 0 });
    expect(all.lines.find((l: { way: string }) => l.way === "shop")).toMatchObject({ automatic: false, orders: 1, delivered: 1, cost: 0, stars: null, assignMinutes: null, deliveryMinutes: 0 });
    expect((await report("?city=Pune")).json().data.lines).toHaveLength(1);
    // The rating closes after 30 days; a pickup has no delivery to rate.
    await stack.db.podOrders.updateOne({ _id: new ObjectId(sent.id) }, { $set: { deliveredAt: new Date(Date.now() - 31 * 86_400_000) } });
    expect((await rate(sent.id, 1)).json().error.message).toBe("Ratings close 30 days after delivery.");
    await stack.db.podOrders.updateOne({ _id: new ObjectId(own.id) }, { $set: { method: "pickup" } });
    expect((await rate(own.id, 1)).json().error.code).toBe("ORDER_STATE");
  }, 120_000);

  it("refuses an address no courier goes to before anything is paid", async () => {
    const { shopId, customer } = await autoShop();
    const ask = ({ line, city, pincode, point }: typeof FAR, url = "/pod/quote") => {
      const ordering = url === "/pod/orders";
      return call("POST", url, customer.token, {
        shopId, product: "tshirts", options: { size: "M" }, quantity: 12, fileIds: ordering ? [new ObjectId().toHexString()] : [],
        address: { line, city, pincode, point, ...(ordering ? { name: ADDRESS.name, phone: ADDRESS.phone } : {}) }, ...(ordering ? { returnTo: BACK } : {}),
      });
    };
    const at = (pincode: string) => ({ ...FAR, city: "Port Blair", pincode });

    // Ruxstar partners go there: no courier is asked about.
    expect((await ask({ ...ADDRESS, point: DROP_POINT })).statusCode).toBe(200);
    expect(desk.asked).toBe(0);
    // One goes there, and the answer is remembered.
    expect((await ask(at("744101"))).statusCode).toBe(200);
    expect((await ask(at("744101"))).statusCode).toBe(200);
    expect(desk.asked).toBe(1);
    // Nobody goes there: refused in the price and again when ordering.
    desk.quotes = [];
    for (const url of ["/pod/quote", "/pod/orders"]) {
      const res = await ask(at("744102"), url);
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "body/address", message: "Rao Prints can't deliver to this address. Try another address." }] });
    }
    expect(await stack.db.podOrders.countDocuments({})).toBe(0);
    // Shiprocket refuses the pincode, or doesn't answer; neither is remembered.
    desk.quotes = [quote(1, 6000)];
    desk.noPrices = new CourierError("No courier", true);
    expect((await ask(at("744103"))).json().error.details[0].message).toContain("can't deliver to this address");
    desk.noPrices = new CourierError("No answer", false);
    expect((await ask(at("744103"))).json().error.details[0].message).toBe("We couldn't check delivery to this address. Try again in a minute.");
    desk.noPrices = null;
    expect((await ask(at("744103"))).statusCode).toBe(200);

    // Local shops follow the same rule; groceries never go by courier; Self staff isn't checked.
    const shop = { name: "Rao", ownDelivery: false, pickup: true, pincode: "500081" };
    desk.quotes = [];
    expect(await undeliverable(stack.db, shop, "shopPartners", at("744104"), couriers)).toContain("Choose pickup instead.");
    const asked = desk.asked;
    await undeliverable(stack.db, shop, "groceryPartners", at("744105"), couriers);
    expect(await undeliverable(stack.db, { ...shop, ownDelivery: true }, "shopPartners", at("744105"), couriers)).toBeNull();
    // Couriers off: as before, only the Ruxstar areas count.
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { couriers: false } });
    expect((await ask(at("744101"))).statusCode).toBe(400);
    expect(desk.asked).toBe(asked);
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": true } });
    expect((await ask(at("744105"))).statusCode).toBe(200);
  }, 120_000);

  it("leaves shops on Self staff, groceries, and everyone while couriers are off, without a courier", async () => {
    const { owner, shopId, customer } = await autoShop();
    const [own, off] = [await paid(customer, shopId, FAR), await paid(customer, shopId, FAR)];
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": true } });
    const asks = async (id: string) => (await call("GET", `/vendor/orders/${id}/delivery`, owner.token)).json().data.askParcel;
    expect(await asks(own!.id)).toBe(false);
    expect((await makeReady(owner, own!.id)).sending).toBeUndefined();
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": false, "shop.ownDelivery": false } });
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { couriers: false } });
    expect(await asks(off!.id)).toBe(false);
    expect((await makeReady(owner, off!.id)).sending).toMatchObject({ state: "stuck", why: "Couriers are switched off." });
    const refused = await call("GET", `/pod/orders/${off!.id}`, customer.token);
    expect(refused.json().data.sending).toBeUndefined();
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { couriers: true } });

    const store = (module: "shop" | "grocery") => ({
      _id: new ObjectId(), module, orderNo: 20_000_000 + (module === "shop" ? 1 : 2), customerId: customer.userId, customerName: "Ravi", businessId: new ObjectId(shopId), vendorId: owner.userId, businessName: "Rao",
      lines: [{ id: new ObjectId(), title: "Mug", options: [], quantity: 1, unitPrice: 50_000 }], method: "delivery", address: { ...FAR }, status: "packed", timeline: [], refunds: [], return: null, returnRule: null, cancellation: null,
      price: { items: 50_000, delivery: 0, deliveryKm: null, platformFee: 500, discount: 0, coupon: null, total: 50_500, commissionBps: 1000, commission: 5000 },
      payment: { gatewayOrderId: `gw_${module}`, paidAt: new Date() }, note: null, holdUntil: null, stockTaken: true, acceptBy: null, deliveredAt: null, returnUntil: null, releaseAt: null, releasedAt: null, ...stamp(),
    });
    const before = desk.assigns;
    const [mug, milk] = [store("shop"), store("grocery")];
    await stack.db.shopOrders.insertMany([mug, milk] as never);
    expect((await Promise.all([mug, milk].map((o) => shopDeliveryOptions(stack.db, o as never)))).map((x) => x.askParcel)).toEqual([true, false]);
    await startAuto(stack.app, stack.db, (await stack.db.shopOrders.findOne({ _id: milk._id }))!, PARCEL);
    expect(await stack.db.shopOrders.findOne({ _id: milk._id })).toMatchObject({ auto: { state: "stuck", why: "Groceries don't go by courier." } });
    expect(desk.assigns).toBe(before);
    await startAuto(stack.app, stack.db, (await stack.db.shopOrders.findOne({ _id: mug._id }))!, PARCEL);
    const sold = (await stack.db.shopOrders.findOne({ _id: mug._id }))!;
    expect(sold).toMatchObject({ shipment: { state: "booked" }, courierCost: 6000 });
    expect(vendorLeftOf(sold)).toBe(39_000);
    expect(shopLedger("refund", sold, new Date()).reduce((s, e) => s + e.signedPaise, 0)).toBe(0);
    await balanced();
  }, 120_000);
});
