import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakePayouts } from "../src/adapters/payouts.js";
import { DEFAULT_RIDER_RATE, rateFor, roadKm } from "../src/modules/delivery/rates.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const BACK = "https://ruxstar.com/orders";
const SHOP_POINT = { lat: 17.4486, lng: 78.3908 };
const DROP_POINT = { lat: 17.48, lng: 78.42 };
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Kondapur", city: "Hyderabad", pincode: "500084" };
const FEE = { base: 2000, includedKm: 2, perKm: 1000 };

describe("delivery", () => {
  let stack: Stack;
  let admin: User;
  let photo: Buffer;
  let pdf: Buffer;

  beforeAll(async () => {
    stack = await startStack();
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
      { $set: { live: true }, $unset: { riderRate: "", shopFeeMax: "", offerMinutes: "", areas: "", payoutFee: "", minPayout: "" } },
    );
    forgetModuleState();
  });

  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" || method === "DELETE" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });
  const putPhoto = (url: string, token: string) =>
    stack.app.inject({ method: "PUT", url: `/v1${url}`, headers: web(token, { "content-type": "image/jpeg" }), payload: photo });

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
  async function teeShop(owner: User, deliveryFee?: typeof FEE) {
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

  async function paid(customer: User, shopId: string, address: object = { ...ADDRESS, point: DROP_POINT }) {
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
    });
    expect(res.statusCode).toBe(201);
    const url = new URL(res.json().data.checkoutUrl);
    expect((await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` })).json()).toEqual({ status: "placed" });
    return res.json().data.order as { id: string; orderNo: number; price: { delivery: number; deliveryKm: number | null; total: number } };
  }

  async function ready(owner: User, orderId: string) {
    expect((await call("POST", `/vendor/orders/${orderId}/status`, owner.token, { status: "accepted" })).statusCode).toBe(200);
    expect((await call("POST", `/vendor/orders/${orderId}/status`, owner.token, { status: "ready" })).statusCode).toBe(200);
  }

  const codeOf = async (orderId: string) => (await stack.db.podOrders.findOne({ _id: new ObjectId(orderId) }))!.delivery!.dropCode;
  const sent = async (u: User, type: string) => (await stack.db.notifications.find({ userId: u.userId, type: type as never }).toArray()).map((x) => x.title);
  const step = (u: User, jobId: string, path: string, body?: object) => call("POST", `/delivery/jobs/${jobId}/${path}`, u.token, body);

  it("verifies a delivery partner: licence and vehicle on top of identity, checked with photos by the Ruxstar team", async () => {
    const user = await person({ name: "Suresh Rao" });
    const patch = (body: object, token = user.token) => call("PATCH", "/kyc/delivery", token, body);
    expect((await patch({ vehicleType: "bike" })).json().error.code).toBe("KYC_STEP_ORDER");

    await verifyIdentity(user);
    expect((await call("GET", "/kyc", user.token)).json().data.delivery).toMatchObject({ status: "not_started", identityVerified: true });
    expect((await patch({ licenceNumber: "12345" })).json().error.code).toBe("VALIDATION_FAILED");
    const filled = await patch({ licenceNumber: "ts09 2019-0001234", vehicleType: "bike", vehicleNumber: "ts 09 ab 1234" });
    expect(filled.statusCode).toBe(200);
    expect(filled.json().data.delivery).toMatchObject({
      status: "in_progress",
      licence: { number: "TS0920190001234", photo: false },
      vehicle: { type: "bike", number: "TS09AB1234", photo: false },
    });
    expect((await call("POST", "/kyc/delivery/submit", user.token)).json().error.code).toBe("KYC_STEP_ORDER");
    expect((await putPhoto("/kyc/delivery/photos/licence", user.token)).statusCode).toBe(200);
    const both = await putPhoto("/kyc/delivery/photos/vehicle", user.token);
    expect(both.json().data.delivery).toMatchObject({ licence: { photo: true }, vehicle: { photo: true } });
    expect([...stack.printFiles.objects.keys()].filter((k) => k.startsWith(`kyc/${user.userId.toHexString()}/`))).toHaveLength(2);

    const submitted = await call("POST", "/kyc/delivery/submit", user.token);
    expect(submitted.json().data.delivery.status).toBe("submitted");
    expect((await call("GET", "/account/me", user.token)).json().data.kyc.delivery).toBe("pending");
    expect((await call("GET", "/delivery/me", user.token)).json().error.code).toBe("KYC_REQUIRED");

    const copycat = await person({ verified: true });
    expect((await patch({ licenceNumber: "TS0920190001234" }, copycat.token)).json().error.message).toContain("another Ruxstar account");

    const list = (await call("GET", "/ruxstar/kyc?track=delivery", admin.token)).json().data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ track: "delivery", user: { name: "Suresh Rao" }, delivery: { licenceNumber: "TS0920190001234", vehicleNumber: "TS09AB1234" } });
    const link = new URL(list[0].delivery.licencePhotoUrl);
    const opened = await stack.app.inject({ url: `${link.pathname}${link.search}` });
    expect(opened.statusCode).toBe(200);
    expect(opened.headers["content-type"]).toBe("image/jpeg");
    expect((await stack.app.inject({ url: `${link.pathname}${link.search.replace(/t=[^&]+/, "t=forged")}` })).statusCode).toBe(401);
    expect((await call("GET", "/ruxstar/kyc", admin.token)).json().data.some((c: { id: string }) => c.id === list[0].id)).toBe(false);

    const approved = await call("POST", `/ruxstar/kyc/${list[0].id}/approve`, admin.token);
    expect(approved.statusCode).toBe(200);
    const me = (await call("GET", "/account/me", user.token)).json().data;
    expect(me.roles.delivery).toBe(true);
    expect(me.kyc.delivery).toBe("approved");
    expect(await sent(user, "kyc.approved")).toEqual(["You can deliver with Ruxstar"]);
    const rider = (await call("GET", "/delivery/me", user.token)).json().data;
    expect(rider).toMatchObject({ name: "Suresh Rao", vehicle: { type: "bike", number: "TS09AB1234" }, online: false, partnerOffers: true, active: null });
  }, 60_000);

  it("numbers an application, checks an area, and tells the people waiting once when partners start there", async () => {
    const user = await person({ verified: true });
    const mine = async () => (await call("GET", "/kyc", user.token)).json().data.delivery;
    const area = (city: string, pincode: string, updates?: boolean) => call("POST", "/kyc/delivery/area", user.token, { city, pincode, ...(updates ? { updates } : {}) });
    expect(await mine()).toMatchObject({ reference: null, waitingFor: null });

    await call("PATCH", "/kyc/delivery", user.token, { licenceNumber: "TS09 20190001234" });
    const { reference } = await mine();
    expect(reference).toMatch(/^DP-[0-9A-F]{8}$/);
    await call("PATCH", "/kyc/delivery", user.token, { vehicleType: "bike" });
    expect(await mine()).toMatchObject({ reference, status: "in_progress", licence: { number: "TS0920190001234" }, vehicle: { type: "bike" } });

    expect((await area("Hyderabad", "500081", true)).json().data).toEqual({ covered: true, updates: false });
    expect((await area("Warangal", "506002")).json().data).toEqual({ covered: false, updates: false });
    expect((await mine()).waitingFor).toBeNull();
    expect((await area("Warangal", "506002", true)).json().data).toEqual({ covered: false, updates: true });
    expect((await mine()).waitingFor).toBe("Warangal");
    expect((await area("Warangal", "5060")).statusCode).toBe(400);

    const open = (areas: string[]) => call("PATCH", "/ruxstar/modules/delivery", admin.token, { areas });
    expect((await open(["Hyderabad", "Vijayawada"])).statusCode).toBe(200);
    expect((await open(["Hyderabad", "Warangal"])).statusCode).toBe(200);
    await expect.poll(() => sent(user, "delivery.updated")).toEqual(["Deliveries have started in Warangal"]);
    await open(["Hyderabad"]);
    await open(["Hyderabad", "Warangal"]);
    expect((await mine()).waitingFor).toBeNull();
    expect(await sent(user, "delivery.updated")).toHaveLength(1);
  });

  it("lets Ruxstar ask for a GSTIN per category and cap what shops charge for delivery", async () => {
    const patch = (module: string, body: object) => call("PATCH", `/ruxstar/modules/${module}`, admin.token, body);
    expect((await patch("pod", { gstinRequired: true })).json().data.gstinRequired).toBe(true);
    expect((await patch("delivery", { gstinRequired: true })).statusCode).toBe(400);
    expect((await patch("pod", { offerMinutes: 10 })).statusCode).toBe(400);

    const owner = await person({ vendor: true, verified: true });
    const draft = await call("POST", "/vendor/businesses", owner.token, {
      module: "pod",
      type: "print_shop",
      name: "GST Prints",
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
    });
    expect(draft.json().data.missing).toContain("gstin");
    await patch("pod", { gstinRequired: false });
    const shopId = await teeShop(owner);

    const delivery = (await patch("delivery", { shopFeeMax: { base: 10_000, perKm: 2000 }, riderRate: { base: 4000, includedKm: 2, perKm: 1000 } })).json().data;
    expect(delivery.delivery).toMatchObject({ shopFeeMax: { base: 10_000, perKm: 2000 }, riderRate: { base: 4000 }, offerMinutes: 15 });
    const tooMuch = await call("PATCH", `/vendor/businesses/${shopId}/pod`, owner.token, { deliveryFee: { base: 15_000, includedKm: 2, perKm: 1000 } });
    expect(tooMuch.json().error.message).toBe("Ruxstar allows up to ₹100.");
    const fine = await call("PATCH", `/vendor/businesses/${shopId}/pod`, owner.token, { deliveryFee: FEE });
    expect(fine.json().data.pod.deliveryFee).toEqual(FEE);
  }, 60_000);

  it("keeps Ruxstar delivery to its areas, and stops an order nobody could deliver before it is paid", async () => {
    const admin = await signIn(stack, { admin: true });
    const areas = (list: string[]) => call("PATCH", "/ruxstar/modules/delivery", admin.token, { areas: list });
    const first = (await call("GET", "/ruxstar/modules", admin.token)).json().data.find((m: { module: string }) => m.module === "delivery");
    expect(first.delivery.areas).toEqual(["hyderabad"]);
    expect((await areas(["5000"])).json().error.message).toBe("5000 isn't a 6-digit pincode.");
    expect((await call("PATCH", "/ruxstar/modules/pod", admin.token, { areas: ["Pune"] })).statusCode).toBe(400);

    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const choice = { shopId, product: "tshirts", options: { size: "M" }, quantity: 12, fileIds: [] };
    const where = { line: ADDRESS.line, city: ADDRESS.city, pincode: ADDRESS.pincode, point: DROP_POINT };
    const quote = () => call("POST", "/pod/quote", customer.token, { ...choice, address: where });
    const saved = (await areas([" Vijayawada ", "vijayawada"])).json().data.delivery.areas;
    expect(saved).toEqual(["vijayawada"]);

    // The shop's own people still deliver outside the areas, but no Ruxstar partner can be sent.
    const order = await paid(customer, shopId);
    await ready(owner, order.id);
    const options = () => call("GET", `/vendor/orders/${order.id}/delivery`, owner.token);
    expect((await options()).json().data.partner).toMatchObject({ available: false, reason: "Ruxstar delivery partners don't cover this address yet." });
    expect((await call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" })).statusCode).toBe(409);
    expect((await quote()).statusCode).toBe(200);

    const set = await call("PATCH", `/vendor/businesses/${shopId}/pod`, owner.token, { ownDelivery: false });
    expect(set.json().data.pod.ownDelivery).toBe(false);
    const blocked = "Rao Prints can't deliver to this address. Try another address.";
    expect((await quote()).json().error.message).toBe(blocked);
    await areas(["Vijayawada", ADDRESS.pincode]);
    expect((await quote()).statusCode).toBe(200);
    expect((await options()).json().data.partner.available).toBe(true);
    await stack.db.moduleSettings.updateOne({ module: "delivery" }, { $set: { live: false } });
    expect((await quote()).json().error.message).toBe("Rao Prints can't deliver right now. Try again later.");
  }, 60_000);

  it("prices delivery by distance at the quote and the order, and pays it to the shop", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner, FEE);
    const customer = await signIn(stack);
    const km = roadKm(SHOP_POINT, DROP_POINT)!;
    const fee = rateFor(FEE, km);
    stack.places.set(`${ADDRESS.line}, ${ADDRESS.city}, ${ADDRESS.pincode}`, DROP_POINT);

    const choice = { shopId, product: "tshirts", options: { size: "M" }, quantity: 12, fileIds: [] };
    const bare = (await call("POST", "/pod/quote", customer.token, choice)).json().data;
    expect(bare).toMatchObject({ delivery: FEE.base, deliveryKm: null, total: 300_000 + 500 + FEE.base });
    const quote = (await call("POST", "/pod/quote", customer.token, { ...choice, address: { line: ADDRESS.line, city: ADDRESS.city, pincode: ADDRESS.pincode } })).json().data;
    expect(quote).toMatchObject({ delivery: fee, deliveryKm: km, total: 300_000 + 500 + fee });

    const typed = await paid(customer, shopId, ADDRESS);
    expect(typed.price).toMatchObject({ delivery: fee, deliveryKm: km, total: 300_000 + 500 + fee });
    const located = await paid(customer, shopId, { ...ADDRESS, line: "Somewhere new", point: DROP_POINT });
    expect(located.price.deliveryKm).toBe(km);
    const shopView = (await call("GET", `/vendor/orders/${typed.id}`, owner.token)).json().data;
    expect(shopView.price).toMatchObject({ delivery: fee, commission: 30_000, payout: 270_000 + fee });
  }, 60_000);

  it("sends a ready order with someone on the team, who picks it up and hands it over with the code and a photo", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const kiran = await person({ verified: true, name: "Kiran Das" });
    const placeId = (await call("POST", `/vendor/businesses/${shopId}/team`, owner.token, { username: kiran.username, permissions: ["orders.deliver"] })).json().data
      .id as string;
    expect((await call("POST", `/employment/${placeId}/accept`, kiran.token)).json().data.permissions).toEqual(["orders.view", "orders.deliver"]);
    const customer = await signIn(stack);
    const order = await paid(customer, shopId, { ...ADDRESS, point: DROP_POINT, landmark: "  North gate " });

    const early = (await call("GET", `/vendor/orders/${order.id}/delivery`, owner.token)).json().data;
    expect(early).toMatchObject({ canAssign: false, reason: "Mark the order ready first.", team: [{ placeId, name: "Kiran Das", ready: false }] });
    await ready(owner, order.id);
    const assign = () => call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "team", placeId });
    expect((await assign()).json().error.message).toContain("delivery verification");

    await makeRider(kiran);
    const assigned = await assign();
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json().data.delivery).toMatchObject({ carrier: "team", status: "offered", rider: null, pay: 0 });
    expect((await assign()).json().error.code).toBe("ORDER_STATE");
    expect(await sent(kiran, "delivery.offer")).toEqual(["Deliver for Rao Prints"]);
    expect((await call("POST", `/vendor/orders/${order.id}/status`, owner.token, { status: "out_for_delivery" })).json().error.message).toContain("A rider has");

    const offers = (await call("GET", "/delivery/offers", kiran.token)).json().data;
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ carrier: "team", status: "offered", drop: { name: "Customer", phone: null, line: null, landmark: null } });
    const jobId = offers[0].id as string;

    const accepted = await step(kiran, jobId, "accept");
    expect(accepted.json().data.drop.landmark).toBe("North gate");
    expect(accepted.json().data).toMatchObject({ status: "accepted", drop: { name: "Ravi Kumar", phone: "9876501234" } });
    expect(await sent(owner, "order.updated")).toContain(`Rider for order #${order.orderNo}`);
    const seen = (await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.delivery;
    expect(seen).toMatchObject({ carrier: "team", status: "accepted", rider: { name: "Kiran Das", vehicle: { type: "bike", number: "TS09AB1234" } } });
    expect(seen.dropCode).toMatch(/^\d{4}$/);

    expect((await step(kiran, jobId, "pickup")).json().data.status).toBe("picked_up");
    expect((await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.status).toBe("out_for_delivery");
    expect((await step(kiran, jobId, "deliver", { code: seen.dropCode })).json().error.code).toBe("CONFLICT");
    expect((await putPhoto(`/delivery/jobs/${jobId}/photo`, kiran.token)).json().data.proof).toBe(true);
    const wrong = seen.dropCode === "0000" ? "1111" : "0000";
    expect((await step(kiran, jobId, "deliver", { code: wrong })).json().error.code).toBe("DROP_CODE_INVALID");
    const done = await step(kiran, jobId, "deliver", { code: seen.dropCode });
    expect(done.json().data.status).toBe("delivered");

    const after = (await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data;
    expect(after).toMatchObject({ status: "delivered", delivery: { status: "delivered", dropCode: null } });
    expect(await stack.db.ledgerEntries.countDocuments({ kind: "rider_pay" })).toBe(0);
    expect((await call("GET", "/delivery/jobs?view=past", kiran.token)).json().data).toMatchObject([{ id: jobId, kind: "print", itemCount: 12 }]);
    expect((await call("GET", `/delivery/jobs/${jobId}`, kiran.token)).json().data).toMatchObject({ kind: "print", itemCount: 12 });
    expect((await call("GET", "/delivery/me", kiran.token)).json().data).toMatchObject({ active: null, today: { trips: 1, earned: 0 }, teams: [{ placeId }] });
    expect((await call("GET", "/delivery/earnings", kiran.token)).json().data).toMatchObject({
      today: 0,
      trips: 0,
      teamTrips: 1,
      recent: [{ jobId, orderNo: order.orderNo, carrier: "team", pay: 0 }],
    });
  }, 90_000);

  it("offers a ready order to Ruxstar partners in the city; the first to accept gets it and is paid out of the shop's share", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const order = await paid(customer, shopId);
    await ready(owner, order.id);
    const asha = await partner("Asha");
    const bala = await partner("Bala");
    const pay = rateFor(DEFAULT_RIDER_RATE, roadKm(SHOP_POINT, DROP_POINT));

    await stack.db.moduleSettings.updateOne({ module: "pod" }, { $set: { deliveryEnabled: false } });
    const off = (await call("GET", `/vendor/orders/${order.id}/delivery`, owner.token)).json().data.partner;
    expect(off).toMatchObject({ available: false, reason: "Ruxstar delivery partners aren't available yet." });
    await stack.db.moduleSettings.updateOne({ module: "pod" }, { $set: { deliveryEnabled: true } });
    const options = (await call("GET", `/vendor/orders/${order.id}/delivery`, owner.token)).json().data;
    expect(options).toMatchObject({ canAssign: true, partner: { available: true, pay, online: 2 } });

    const offered = await call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" });
    expect(offered.json().data.delivery).toMatchObject({ carrier: "partner", status: "offered", pay });
    expect(offered.json().data.delivery.offerUntil).not.toBeNull();
    expect(offered.json().data.refundable).toBe(270_000 - pay);
    for (const u of [asha, bala]) expect((await sent(u, "delivery.offer")).length).toBe(1);
    const offer = (await call("GET", "/delivery/offers", bala.token)).json().data[0];
    const jobId = offer.id as string;
    expect(offer).toMatchObject({ kind: "print", itemCount: 12 });
    expect(offer.drop.point).toBeNull();
    expect(offer.dropNear).toEqual({ lat: Math.round(DROP_POINT.lat * 100) / 100, lng: Math.round(DROP_POINT.lng * 100) / 100 });

    expect((await step(asha, jobId, "accept")).json().data.status).toBe("accepted");
    expect((await step(bala, jobId, "accept")).json().error.code).toBe("JOB_TAKEN");
    expect((await call("GET", "/delivery/offers", bala.token)).json().data).toEqual([]);
    expect((await call("GET", `/delivery/jobs/${jobId}`, bala.token)).json().error.code).toBe("JOB_TAKEN");

    await step(asha, jobId, "pickup");
    await putPhoto(`/delivery/jobs/${jobId}/photo`, asha.token);
    expect((await step(asha, jobId, "deliver", { code: await codeOf(order.id) })).json().data.status).toBe("delivered");

    const ledger = await stack.db.ledgerEntries.find({ txnId: `rider_pay:${order.id}` }).toArray();
    expect(ledger.map((e) => [e.accountId, e.bucket, e.signedPaise]).sort()).toEqual(
      [
        [`rider:${asha.userId.toHexString()}`, "pending", pay],
        [`vendor:${owner.userId.toHexString()}`, "pending", -pay],
      ].sort(),
    );
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement[0]).toMatchObject({ kind: "delivery", amount: -pay, order: { id: order.id }, refund: null });
    const shopSide = (await call("GET", `/vendor/orders/${order.id}`, owner.token)).json().data;
    expect(shopSide.price.payoutLeft).toBe(270_000 - pay);
    expect(shopSide.delivery).toMatchObject({ status: "delivered", rider: { name: "Asha" } });
    expect(await sent(owner, "order.updated")).toContain(`Order #${order.orderNo} delivered`);
    const earnings = (await call("GET", "/delivery/earnings", asha.token)).json().data;
    expect(earnings).toMatchObject({
      balance: { available: 0, pending: pay, paidOut: 0 },
      today: pay,
      week: pay,
      trips: 1,
      teamTrips: 0,
      recent: [{ jobId, orderNo: order.orderNo, kind: "print", itemCount: 12, carrier: "partner", pay }],
      upcoming: [{ orderId: order.id, orderNo: order.orderNo, kind: "print", itemCount: 12, amount: pay, held: false }],
      withdrawal: { minimum: 10_000, fee: 590 },
      payoutMethod: null,
      payouts: [],
    });
  }, 90_000);

  /** A ready order offered to Ruxstar partners, taken by `rider` and delivered. */
  async function partnerDelivers(owner: User, shopId: string, customer: User, rider: User) {
    const order = await paid(customer, shopId);
    await ready(owner, order.id);
    expect((await call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" })).statusCode).toBe(200);
    const jobId = (await stack.db.podOrders.findOne({ _id: new ObjectId(order.id) }))!.delivery!.jobId.toHexString();
    await step(rider, jobId, "accept");
    await step(rider, jobId, "pickup");
    await putPhoto(`/delivery/jobs/${jobId}/photo`, rider.token);
    expect((await step(rider, jobId, "deliver", { code: await codeOf(order.id) })).json().data.status).toBe("delivered");
    return order;
  }

  it("holds a partner's pay for 48 hours, longer only while a 'not received' report is open, then lets them withdraw it", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const asha = await partner("Asha");
    const pay = rateFor(DEFAULT_RIDER_RATE, roadKm(SHOP_POINT, DROP_POINT));
    const first = await partnerDelivers(owner, shopId, customer, asha);
    const second = await partnerDelivers(owner, shopId, customer, asha);
    const fake = stack.app.payouts as FakePayouts;
    fake.next = "paid";
    const earnings = async () => (await call("GET", "/delivery/earnings", asha.token)).json().data;
    const sweep = () => stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: `Bearer ${JOB_TOKEN}` } });
    const holdOver = (id: string) =>
      stack.db.podOrders.updateOne({ _id: new ObjectId(id) }, { $set: { "delivery.releaseAt": new Date(Date.now() - 60_000) } });

    expect((await call("POST", `/pod/orders/${second.id}/problem`, customer.token, { kind: "not_received", note: "Nothing arrived" })).statusCode).toBe(200);
    await holdOver(first.id);
    await holdOver(second.id);
    expect((await sweep()).json().riderPay).toBe(1);
    const now = await earnings();
    expect(now.balance).toEqual({ available: pay, pending: pay, paidOut: 0 });
    expect(now.upcoming).toEqual([expect.objectContaining({ orderId: second.id, held: true })]);

    const staff = (await call("GET", "/ruxstar/held-orders", admin.token)).json().data;
    expect(staff.find((o: { id: string }) => o.id === second.id).partner).toMatchObject({ rider: { name: "Asha" }, amount: pay, held: true });
    expect(staff.find((o: { id: string }) => o.id === first.id).partner).toBeNull();

    // Ruxstar settles it without a refund: the partner keeps their pay and it is released on the next look.
    await stack.db.podOrders.updateOne({ _id: new ObjectId(second.id) }, { $set: { "problem.status": "resolved" } });
    expect((await earnings()).balance).toEqual({ available: 2 * pay, pending: 0, paidOut: 0 });

    expect((await call("POST", "/delivery/payouts", asha.token)).json().error.code).toBe("PAYOUT_METHOD_REQUIRED");
    const method = await stack.app.inject({
      method: "PUT",
      url: "/v1/delivery/payout-method",
      headers: web(asha.token),
      payload: { kind: "upi", vpa: "Asha@OKHDFC" },
    });
    expect(method.json().data).toMatchObject({ kind: "upi", label: "asha@okhdfc" });
    expect(await stack.db.payoutMethods.countDocuments({ userId: asha.userId })).toBe(0);
    expect((await call("GET", "/delivery/payout-method", asha.token)).json().data).toMatchObject({ label: "asha@okhdfc" });

    await call("PATCH", "/ruxstar/modules/delivery", admin.token, { payoutFee: 500, minPayout: 2 * pay + 1 });
    expect((await call("POST", "/delivery/payouts", asha.token)).json().error.code).toBe("PAYOUT_TOO_SMALL");
    const rules = await call("PATCH", "/ruxstar/modules/delivery", admin.token, { minPayout: 1_000 });
    expect(rules.json().data.payouts).toEqual({ fee: 500, minimum: 1_000 });
    const payout = (await call("POST", "/delivery/payouts", asha.token)).json().data;
    expect(payout).toMatchObject({ amount: 2 * pay, fee: 500, status: "paid", to: "asha@okhdfc" });
    expect([...fake.transfers.values()].at(-1)).toMatchObject({ amount: 2 * pay - 500, to: { kind: "upi", vpa: "asha@okhdfc" } });

    const after = await earnings();
    expect(after.balance).toEqual({ available: 0, pending: 0, paidOut: 2 * pay });
    expect(after.payouts).toEqual([expect.objectContaining({ id: payout.id, status: "paid" })]);
    const lines = (await call("GET", "/delivery/earnings/statement", asha.token)).json().data;
    expect(lines.map((l: { kind: string; amount: number }) => [l.kind, l.amount])).toEqual([
      ["withdrawal", -2 * pay],
      ["available", pay],
      ["available", pay],
      ["earned", pay],
      ["earned", pay],
    ]);
    expect(lines.at(-1).order).toMatchObject({ kind: "print", itemCount: 12 });
    expect(await stack.db.notifications.findOne({ userId: asha.userId, type: "payout.updated", "link.screen": "delivery_earnings" })).not.toBeNull();

    // The console lists it with vendors' withdrawals, marked as a partner's; the shop's own Payments doesn't show it.
    const listed = (await call("GET", "/ruxstar/payouts?status=paid", admin.token)).json().data;
    expect(listed.find((p: { id: string }) => p.id === payout.id)).toMatchObject({ payee: "partner", vendor: { name: "Asha" } });
    expect((await call("GET", "/vendor/payments", owner.token)).json().data.payouts).toEqual([]);
  }, 120_000);

  it("makes one trip and one payment however many times a step is sent, and shows the steps in order after a failed attempt", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const order = await paid(customer, shopId);
    await ready(owner, order.id);
    const [asha, bala] = [await partner("Asha"), await partner("Bala")];
    const pay = rateFor(DEFAULT_RIDER_RATE, roadKm(SHOP_POINT, DROP_POINT));
    const jobs = () => stack.db.deliveryJobs.find({ orderId: new ObjectId(order.id) }).sort({ createdAt: 1 }).toArray();
    const offer = () => call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" });
    const wins = (all: { statusCode: number }[]) => all.filter((r) => r.statusCode === 200).length;

    expect(wins(await Promise.all([offer(), offer(), offer()]))).toBe(1);
    let [job] = await jobs();
    expect(await jobs()).toHaveLength(1);
    expect(wins(await Promise.all([step(asha, job!._id.toHexString(), "accept"), step(bala, job!._id.toHexString(), "accept")]))).toBe(1);
    const taker = (await jobs())[0]!.riderId!.equals(asha.userId) ? asha : bala;
    await step(taker, job!._id.toHexString(), "pickup");
    await step(taker, job!._id.toHexString(), "cancel", { reason: "Nobody at the door" });
    expect((await jobs())[0]).toMatchObject({ status: "cancelled", cancel: { by: "rider", reason: "Nobody at the door" } });
    expect(await stack.db.ledgerEntries.countDocuments({ txnId: `rider_pay:${order.id}` })).toBe(0);

    expect(wins(await Promise.all([offer(), offer()]))).toBe(1);
    expect(await jobs()).toHaveLength(2);
    job = (await jobs())[1];
    const id = job!._id.toHexString();
    await step(taker, id, "accept");
    await step(taker, id, "pickup");
    await putPhoto(`/delivery/jobs/${id}/photo`, taker.token);
    const code = await codeOf(order.id);
    // A repeated tap may be told it is already delivered; what must not repeat is the step and the pay.
    expect(wins(await Promise.all([step(taker, id, "deliver", { code }), step(taker, id, "deliver", { code })]))).toBeGreaterThan(0);
    expect((await jobs())[1]!.timeline.map((t) => t.status)).toEqual(["offered", "accepted", "picked_up", "delivered"]);
    const ledger = await stack.db.ledgerEntries.find({ txnId: `rider_pay:${order.id}` }).toArray();
    expect(ledger.map((e) => e.signedPaise).sort((a, b) => a - b)).toEqual([-pay, pay]);
    expect((await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.price.total).toBe(order.price.total);
  }, 90_000);

  it("lets Ruxstar staff see why a trip stopped and send the order again, never with two riders, up to 3 partners", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const order = await paid(customer, shopId);
    await ready(owner, order.id);
    const asha = await partner("Asha");
    const path = `/ruxstar/deliveries/print/${order.id}`;
    const list = async (status: string) =>
      (await call("GET", `/ruxstar/deliveries?status=${status}`, admin.token)).json().data.map((d: { id: string }) => d.id);
    const detail = async () => (await call("GET", path, admin.token)).json().data;
    const assign = (who = admin) => call("POST", `${path}/assign`, who.token, { carrier: "partner" });
    const jobId = async () => (await stack.db.podOrders.findOne({ _id: new ObjectId(order.id) }))!.delivery!.jobId.toHexString();

    expect(await list("waiting")).toEqual([order.id]);
    expect((await call("GET", path, customer.token)).statusCode).toBe(403);
    expect((await assign(customer)).statusCode).toBe(403);

    const both = await Promise.all([assign(), call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" })]);
    expect(both.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await stack.db.deliveryJobs.countDocuments({ orderId: new ObjectId(order.id) })).toBe(1);
    expect(await list("moving")).toEqual([order.id]);
    expect((await call("POST", `${path}/ask-shop`, admin.token)).json().error.code).toBe("ORDER_STATE");

    await step(asha, await jobId(), "accept");
    await step(asha, await jobId(), "cancel", { reason: "Tyre puncture" });
    expect(await list("stopped")).toEqual([order.id]);
    expect(await detail()).toMatchObject({
      orderStatus: "ready",
      trip: { status: "cancelled", carrier: "partner", rider: "Asha", cancel: { by: "rider", reason: "Tyre puncture" } },
      partnerTriesLeft: 2,
      options: { canAssign: true, partner: { available: true } },
    });

    expect((await assign()).statusCode).toBe(200);
    expect(await sent(customer, "order.updated")).toContain(`Finding a rider: #${order.orderNo}`);
    expect(await sent(owner, "order.updated")).toContain(`Ruxstar is sending order #${order.orderNo}`);
    await step(asha, await jobId(), "accept");
    const stopped = await call("POST", `${path}/stop`, admin.token, { reason: "Rider not answering" });
    expect(stopped.json().data).toMatchObject({ trip: { status: "cancelled", cancel: { by: "staff", reason: "Rider not answering" } }, partnerTriesLeft: 1 });
    expect(await sent(asha, "delivery.updated")).toContain("Delivery cancelled");

    expect((await assign()).statusCode).toBe(200);
    await call("POST", `${path}/stop`, admin.token, { reason: "Rider not answering" });
    expect((await assign()).json().error.code).toBe("ORDER_STATE");
    expect(await detail()).toMatchObject({ partnerTriesLeft: 0, options: { partner: { available: false } } });
    expect((await detail()).trips).toHaveLength(3);

    expect((await call("POST", `${path}/ask-shop`, admin.token)).statusCode).toBe(200);
    expect(await sent(owner, "order.updated")).toContain(`Please deliver order #${order.orderNo}`);
    expect((await call("POST", `/vendor/orders/${order.id}/status`, owner.token, { status: "out_for_delivery" })).statusCode).toBe(200);
    expect(await list("stopped")).toEqual([]);
    expect(await stack.db.ledgerEntries.countDocuments({ txnId: `rider_pay:${order.id}` })).toBe(0);
    expect((await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data.price.total).toBe(order.price.total);
    expect((await stack.db.auditLogs.find({ action: { $in: ["delivery.cancel", "delivery.ask_shop"] }, "target.id": new ObjectId(order.id) }).toArray()).length).toBe(3);
  }, 90_000);

  it("sends an order by courier once, shows its tracking, takes it back, and delivers it without a second rider", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const order = await paid(customer, shopId);
    const path = `/ruxstar/deliveries/print/${order.id}`;
    const ids = async (query: string) => (await call("GET", `/ruxstar/deliveries?${query}`, admin.token)).json().data.map((d: { id: string }) => d.id);
    const mine = async () => (await call("GET", `/pod/orders/${order.id}`, customer.token)).json().data;
    const slip = { name: "Blue Dart", reference: "AWB12345", trackingUrl: "https://track.test/AWB12345" };
    const book = (body: object = slip, who = admin) => call("POST", `${path}/courier`, who.token, body);

    // Not accepted yet: listed as new, late after an hour, and too early for a courier.
    expect(await ids("status=new")).toEqual([order.id]);
    expect((await call("GET", path, admin.token)).json().data.late).toBe(false);
    await stack.db.podOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { "payment.paidAt": new Date(Date.now() - 2 * 3600_000) } });
    expect((await call("GET", path, admin.token)).json().data.late).toBe(true);
    expect((await book()).json().error.code).toBe("ORDER_STATE");
    await ready(owner, order.id);
    expect(await ids("status=new")).toEqual([]);

    expect(await ids("status=waiting&kind=print&q=hyderabad")).toEqual([order.id]);
    expect(await ids(`status=waiting&q=%23${order.orderNo}`)).toEqual([order.id]);
    expect(await ids("status=waiting&q=nowhere.*")).toEqual([]);
    expect(await ids("status=waiting&kind=shop")).toEqual([]);
    expect((await call("POST", `${path}/handle`, admin.token, { on: true })).json().data.handler.id).toBe(admin.userId.toHexString());
    expect((await call("POST", `${path}/handle`, admin.token, { on: false })).json().data.handler).toBeNull();

    expect((await book(slip, customer)).statusCode).toBe(403);
    expect((await book({ ...slip, trackingUrl: "javascript:alert(1)" })).statusCode).toBe(400);
    expect("courier" in (await mine())).toBe(false);

    // A rider and a courier asked for at once: only one gets it.
    const both = await Promise.all([book(), call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" })]);
    expect(both.filter((r) => r.statusCode === 200)).toHaveLength(1);
    if (both[0].statusCode !== 200) {
      await call("POST", `${path}/stop`, admin.token, { reason: "Going by courier" });
      expect((await book()).statusCode).toBe(200);
    }
    expect(await mine()).toMatchObject({ status: "out_for_delivery", courier: slip });
    expect((await call("GET", `/vendor/orders/${order.id}`, owner.token)).json().data.courier).toMatchObject(slip);
    expect(await ids("status=moving")).toEqual([order.id]);
    expect((await call("POST", `${path}/assign`, admin.token, { carrier: "partner" })).json().error.code).toBe("ORDER_STATE");

    expect((await book({ ...slip, reference: "AWB99999" })).json().data.courier.reference).toBe("AWB99999");
    expect(await sent(customer, "order.updated")).toContain(`Tracking changed: #${order.orderNo}`);

    expect((await call("POST", `${path}/courier-back`, admin.token, { reason: "Address not found" })).json().data).toMatchObject({ orderStatus: "ready", courier: null });
    expect((await call("POST", `${path}/courier-delivered`, admin.token)).json().error.code).toBe("ORDER_STATE");
    expect((await book()).statusCode).toBe(200);
    const done = await Promise.all([call("POST", `${path}/courier-delivered`, admin.token), call("POST", `${path}/courier-delivered`, admin.token)]);
    expect(done.some((r) => r.statusCode === 200)).toBe(true);
    const after = (await stack.db.podOrders.findOne({ _id: new ObjectId(order.id) }))!;
    expect(after.status).toBe("delivered");
    expect(after.timeline.filter((t) => t.status === "delivered")).toHaveLength(1);
    expect(after.releaseAt).toBeInstanceOf(Date);
    expect(await sent(customer, "order.updated")).toContain(`Delivered: #${order.orderNo}`);
    expect(await stack.db.ledgerEntries.countDocuments({ txnId: `rider_pay:${order.id}` })).toBe(0);
    expect((await mine()).price.total).toBe(order.price.total);
  }, 90_000);

  it("refuses the wrong package, filters past trips, and keeps a rider's emergency contact to themselves", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shop = await teeShop(owner);
    const customer = await person();
    const kiran = await partner("Kiran");
    const order = await paid(customer, shop);
    await ready(owner, order.id);
    await call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" });
    const [job] = (await call("GET", "/delivery/offers", kiran.token)).json().data;
    expect((await step(kiran, job.id, "accept")).statusCode).toBe(200);
    const right = String(order.orderNo).slice(-4);
    const wrong = await step(kiran, job.id, `pickup?package=${right === "0000" ? "1111" : "0000"}`);
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.message).toContain(`#${order.orderNo}`);
    expect((await call("GET", `/delivery/jobs/${job.id}`, kiran.token)).json().data.status).toBe("accepted");
    expect((await step(kiran, job.id, `pickup?package=${right}`)).json().data.status).toBe("picked_up");
    await putPhoto(`/delivery/jobs/${job.id}/photo`, kiran.token);
    expect((await step(kiran, job.id, "deliver", { code: await codeOf(order.id) })).statusCode).toBe(200);

    const past = async (q: string) => (await call("GET", `/delivery/jobs?view=past${q}`, kiran.token)).json().data.length;
    expect([await past(""), await past("&status=delivered"), await past("&status=cancelled")]).toEqual([1, 1, 0]);

    const save = (contact: object | null) => stack.app.inject({ method: "PUT", url: "/v1/delivery/emergency-contact", headers: web(kiran.token), payload: { contact } });
    expect((await save({ name: "Asha", phone: "12345" })).statusCode).toBe(400);
    const saved = (await save({ name: "Asha", phone: "9876512345" })).json().data;
    expect(saved).toMatchObject({ online: true, emergencyContact: { name: "Asha", phone: "9876512345" } });
    expect(saved.supportPhone).toMatch(/^[6-9]\d{9}$/);
    expect((await call("POST", "/delivery/online", kiran.token, { online: false })).json().data.emergencyContact.name).toBe("Asha");
    expect((await save(null)).json().data.emergencyContact).toBeNull();
    const stranger = await person();
    expect((await stack.app.inject({ method: "PUT", url: "/v1/delivery/emergency-contact", headers: web(stranger.token), payload: { contact: null } })).json().error.code).toBe("KYC_REQUIRED");
  });

  it("moves an online rider to the city they are in now, and tells Firebase phones apart by what they can show", async () => {
    const rider = await partner("Meena");
    const online = (body: object) => call("POST", "/delivery/online", rider.token, body);
    const here = async (lat: number) => expect((await call("POST", "/delivery/here", rider.token, { point: { lat, lng: SHOP_POINT.lng } })).statusCode).toBe(200);
    const state = async () => (await stack.db.riderStates.findOne({ _id: rider.userId }))!;
    const cityAt = vi.spyOn(stack.app.geocoder, "cityAt").mockResolvedValue("Vijayawada");
    try {
      await online({ online: true, point: { lat: 16.5, lng: SHOP_POINT.lng } });
      expect((await state()).city).toBe("vijayawada");
      cityAt.mockClear().mockResolvedValue("Hyderabad");
      await here(16.505);
      expect(cityAt).not.toHaveBeenCalled();
      expect((await state()).city).toBe("vijayawada");
      // Not found just now: the last city stays, and the next report tries again.
      cityAt.mockRejectedValueOnce(new Error("down"));
      await here(SHOP_POINT.lat);
      expect(await state()).toMatchObject({ city: "vijayawada", point: { lat: SHOP_POINT.lat } });
      await here(SHOP_POINT.lat);
      expect((await state()).city).toBe("hyderabad");
      cityAt.mockClear();
      await online({ online: false });
      await here(16.5);
      expect(cityAt).not.toHaveBeenCalled();
      expect(await state()).toMatchObject({ online: false, city: "hyderabad", point: { lat: SHOP_POINT.lat } });
    } finally {
      cityAt.mockRestore();
    }
    const registered = await call("POST", "/account/devices", rider.token, { pushToken: "abc:meena", fullScreenOffers: true });
    expect(registered.statusCode).toBe(200);
    expect((await stack.db.sessions.findOne({ pushToken: "abc:meena" }))!.fullScreenOffers).toBe(true);
  }, 120_000);

  it("offers to the five nearest free riders first, then to everyone, and rings their Ruxstar Delivery app", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const riders: User[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await partner(`Rider ${i}`);
      expect((await call("POST", "/delivery/here", r.token, { point: { lat: SHOP_POINT.lat + 0.01 * (i + 1), lng: SHOP_POINT.lng } })).statusCode).toBe(200);
      await stack.db.sessions.updateMany({ userId: r.userId }, { $set: { client: "delivery", pushToken: `ExponentPushToken[r${i}]` } });
      riders.push(r);
    }
    const seen = async (r: User) => (await call("GET", "/delivery/offers", r.token)).json().data.length;
    const rung = () => stack.pushes.sent.filter((m) => m.urgent).map((m) => m.to).sort();
    // The nearest rider is already on a trip, so they aren't counted among the five.
    await stack.db.deliveryJobs.insertOne({ _id: new ObjectId(), riderId: riders[0]!.userId, busy: true, status: "accepted", orderId: new ObjectId() } as never);

    const order = await paid(customer, shopId);
    await ready(owner, order.id);
    stack.pushes.sent.length = 0;
    expect((await call("POST", `/vendor/orders/${order.id}/delivery`, owner.token, { carrier: "partner" })).statusCode).toBe(200);
    const jobId = (await stack.db.podOrders.findOne({ _id: new ObjectId(order.id) }))!.delivery!.jobId;
    await expect.poll(rung).toEqual([1, 2, 3, 4, 5].map((i) => `ExponentPushToken[r${i}]`));
    expect(await seen(riders[1]!)).toBe(1);
    expect(await seen(riders[6]!)).toBe(0);
    expect((await step(riders[6]!, jobId.toHexString(), "accept")).json().error.code).toBe("JOB_TAKEN");

    await stack.db.deliveryJobs.updateOne({ _id: jobId }, { $set: { openAt: new Date(Date.now() - 1000) } });
    expect(await Promise.all([seen(riders[6]!), seen(riders[1]!)])).toEqual([1, 1]);
    await expect.poll(rung).toHaveLength(7);
    expect(await seen(riders[6]!)).toBe(1);
    expect(rung()).toHaveLength(7);
    expect((await step(riders[6]!, jobId.toHexString(), "accept")).statusCode).toBe(200);
  }, 120_000);

  it("offers an order to partners as soon as it is ready when the shop doesn't deliver itself", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    await partner("Asha");
    const customer = await signIn(stack);
    const [own, handed] = [await paid(customer, shopId), await paid(customer, shopId)];
    const waiting = async () => (await call("GET", "/vendor/orders/waiting", owner.token)).json().data;
    expect((await waiting()).map((o: { id: string }) => o.id)).toEqual([own.id, handed.id]);
    expect((await waiting())[0]).toMatchObject({ kind: "print", orderNo: own.orderNo, shop: "Rao Prints" });
    await ready(owner, own.id);
    expect(await waiting()).toHaveLength(1);
    expect((await stack.db.podOrders.findOne({ _id: new ObjectId(own.id) }))!.delivery ?? null).toBeNull();
    await stack.db.businesses.updateOne({ _id: new ObjectId(shopId) }, { $set: { "pod.ownDelivery": false } });
    await ready(owner, handed.id);
    expect((await stack.db.podOrders.findOne({ _id: new ObjectId(handed.id) }))!.delivery).toMatchObject({ carrier: "partner", status: "offered" });
  }, 90_000);

  it("sends the order back to the shop when an offer runs out, the shop cancels, or the rider gives it up", async () => {
    const owner = await person({ vendor: true, verified: true });
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const order = await paid(customer, shopId);
    const other = await paid(customer, shopId);
    await ready(owner, order.id);
    await ready(owner, other.id);
    const asha = await partner("Asha");
    const offer = async (id = order.id) => {
      expect((await call("POST", `/vendor/orders/${id}/delivery`, owner.token, { carrier: "partner" })).statusCode).toBe(200);
      return (await stack.db.podOrders.findOne({ _id: new ObjectId(id) }))!.delivery!.jobId.toHexString();
    };
    const deliveryOf = async (id = order.id) => (await call("GET", `/vendor/orders/${id}`, owner.token)).json().data;

    let jobId = await offer();
    const past = new Date(Date.now() - 60_000);
    await stack.db.podOrders.updateOne({ _id: new ObjectId(order.id) }, { $set: { "delivery.offerUntil": past } });
    await stack.db.deliveryJobs.updateOne({ _id: new ObjectId(jobId) }, { $set: { offerUntil: past } });
    expect((await stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: `Bearer ${JOB_TOKEN}` } })).statusCode).toBe(200);
    expect((await deliveryOf()).delivery.status).toBe("cancelled");
    expect(await sent(owner, "order.updated")).toContain(`Nobody took order #${order.orderNo}`);

    jobId = await offer();
    await step(asha, jobId, "accept");
    const otherJob = await offer(other.id);
    expect((await step(asha, otherJob, "accept")).json().error.message).toBe("Finish the delivery you have first.");
    const cancelled = await call("DELETE", `/vendor/orders/${order.id}/delivery`, owner.token);
    expect(cancelled.json().data.delivery.status).toBe("cancelled");
    expect(await sent(asha, "delivery.updated")).toEqual(["Delivery cancelled"]);

    jobId = await offer();
    await step(asha, jobId, "accept");
    expect((await step(asha, jobId, "cancel", { reason: "Tyre puncture" })).json().data.status).toBe("cancelled");
    expect((await deliveryOf()).delivery.status).toBe("cancelled");

    jobId = await offer();
    await step(asha, jobId, "accept");
    await step(asha, jobId, "pickup");
    expect((await call("DELETE", `/vendor/orders/${order.id}/delivery`, owner.token)).json().error.code).toBe("ORDER_STATE");
    await step(asha, jobId, "cancel", { reason: "The customer's lane is closed" });
    const back = await deliveryOf();
    expect(back).toMatchObject({ status: "ready", delivery: { status: "cancelled" } });
    expect(await sent(owner, "order.updated")).toContain(`Delivery of #${order.orderNo} stopped`);
    expect((await call("GET", "/delivery/me", asha.token)).json().data.active).toBeNull();
  }, 90_000);
});
