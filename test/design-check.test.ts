import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const BACK = "https://ruxstar.com/orders";
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Madhapur", city: "Hyderabad", pincode: "500081" };

describe("design check before printing", () => {
  let stack: Stack;
  let photo: Buffer;
  let pdf3: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#8a6a40" } }).jpeg().toBuffer();
    const doc = await PDFDocument.create();
    for (let i = 0; i < 3; i++) doc.addPage();
    pdf3 = Buffer.from(await doc.save());
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.podOrders.deleteMany({}),
      stack.db.printFiles.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.notifications.deleteMany({}),
    ]);
    await stack.db.moduleSettings.updateOne({ module: "pod" }, { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 } });
    forgetModuleState();
  });

  const call = (method: "GET" | "POST" | "PATCH", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });

  async function vendor() {
    const user = await signIn(stack, { vendor: true });
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: "Asha Rao", "kyc.base": "approved" } });
    await stack.db.kycCases.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      track: "base",
      status: "approved",
      rejections: 0,
      steps: { aadhaar: { status: "verified", verificationId: "v", referenceId: null, name: "Asha Rao", last4: "1234", reason: null, tries: 1, at: new Date() } },
      submittedAt: new Date(),
      review: null,
      ...stamp(),
    });
    return user;
  }

  async function shop(owner: User, setup: object) {
    const created = await call("POST", "/vendor/businesses", owner.token, {
      module: "pod",
      type: "print_shop",
      name: "Rao Prints",
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
    });
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    expect((await call("PATCH", `/vendor/businesses/${id}/pod`, owner.token, setup)).statusCode).toBe(200);
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    return id;
  }

  const teeShop = (owner: User) =>
    shop(owner, {
      products: ["tshirts", "documents"],
      cities: ["Hyderabad"],
      prices: [
        { product: "tshirts", basePrice: 30_000, extras: [{ option: "size", value: "XXL", price: 5_000 }], tiers: [{ from: 10, unitPrice: 25_000 }] },
        { product: "documents", bw: 200, color: 1_000, extras: [{ option: "binding", value: "Spiral bind", price: 100 }] },
      ],
    });

  const upload = (token: string, data: Buffer, type: string, name = "design.pdf") =>
    stack.app.inject({
      method: "POST",
      url: "/v1/pod/files",
      headers: web(token, { "content-type": type, "x-file-name": encodeURIComponent(name) }),
      payload: data,
    });

  async function placed(customer: User, shopId: string, extra: object = {}) {
    const file = (await upload(customer.token, pdf3, "application/pdf")).json().data;
    const res = await call("POST", "/pod/orders", customer.token, {
      shopId,
      product: "tshirts",
      options: { size: "XXL" },
      quantity: 12,
      fileIds: [file.id],
      address: ADDRESS,
      returnTo: BACK,
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    return res.json().data as { order: { id: string; status: string; price: Record<string, number>; orderNo: number }; checkoutUrl: string };
  }

  /** Opens the checkout link the way a browser does and presses the test button. */
  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    const page = await stack.app.inject({ method: "GET", url: url.pathname + url.search });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Pay (test");
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status: "placed" });
  }


  const DAY = 24 * 60 * 60_000;
  const _id = (id: string) => ({ _id: new ObjectId(id) });
  const sweep = () => stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: `Bearer ${JOB_TOKEN}` } });
  const nextDay = (id: string) => stack.db.podOrders.updateOne(_id(id), { $set: { "designCheck.nextAt": new Date(Date.now() - 1_000) } });
  const send = (token: string, id: string, url = "/vendor/orders") =>
    stack.app.inject({ method: "POST", url: `/v1${url}/${id}/design`, headers: web(token, { "content-type": "image/jpeg", "idempotency-key": randomUUID() }), payload: photo });
  const move = (token: string, id: string, status: string) => call("POST", `/vendor/orders/${id}/status`, token, { status });
  const news = async (user: User) => (await call("GET", "/notifications", user.token)).json().data as { type: string; title: string; body: string; design?: { pictureId: string; url: string; orderId: string } }[];
  const balances = async () =>
    Object.fromEntries(
      (await stack.db.ledgerEntries.aggregate<{ _id: { a: string; b: string }; n: number }>([{ $group: { _id: { a: "$accountId", b: "$bucket" }, n: { $sum: "$signedPaise" } } }]).toArray()).map((r) => [
        `${r._id.a.split(":")[0]}.${r._id.b}`,
        r.n,
      ]),
    );

  async function accepted(extra: object = { designCheck: true }) {
    const owner = await vendor();
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const { order, checkoutUrl } = await placed(customer, shopId, extra);
    await pay(checkoutUrl);
    expect((await move(owner.token, order.id, "accepted")).statusCode).toBe(200);
    return { owner, customer, id: order.id, total: order.price.total! };
  }

  it("is only printed once the customer approves the picture, with changes first if they want", async () => {
    const { owner, customer, id } = await accepted();
    expect((await call("GET", `/pod/orders/${id}`, customer.token)).json().data.designCheck).toMatchObject({ state: "wanted", picture: null, round: 0, answerBy: null });
    expect((await news(customer))[0]!.body).toContain("picture of the design");
    for (const status of ["printing", "ready", "delivered"]) expect((await move(owner.token, id, status)).json().error.message).toContain("Send the customer a picture");

    const sent = await send(owner.token, id);
    expect(sent.statusCode).toBe(200);
    expect(sent.json().data.designCheck).toMatchObject({ state: "sent", round: 1 });
    expect((await move(owner.token, id, "printing")).json().error.message).toContain("hasn't approved");

    // The picture and its buttons are in the notification itself.
    const first = (await news(customer))[0]!;
    expect(first).toMatchObject({ type: "order.design", design: { orderId: id } });
    const url = new URL(first.design!.url);
    expect((await stack.app.inject({ method: "GET", url: url.pathname + url.search })).headers["content-type"]).toBe("image/jpeg");

    const answer = (body: object, token = customer.token) => call("POST", `/pod/orders/${id}/design`, token, { pictureId: first.design!.pictureId, ...body });
    expect((await answer({ answer: "approve" }, owner.token)).statusCode).toBe(404);
    expect((await answer({ answer: "changes" })).json().error.details[0].path).toBe("body/changes");
    const before = (await stack.db.podOrders.findOne(_id(id)))!.readyBy!;
    await stack.db.podOrders.updateOne(_id(id), { $set: { "designCheck.sentAt": new Date(Date.now() - DAY) } });
    expect((await answer({ answer: "changes", changes: "Make the logo bigger" })).json().data.designCheck).toMatchObject({ state: "changes", changes: "Make the logo bigger", answerBy: null });
    // The day the shop waited is added to its ready date.
    expect((await stack.db.podOrders.findOne(_id(id)))!.readyBy!.getTime() - before.getTime()).toBeGreaterThanOrEqual(DAY);
    expect((await news(customer)).some((n) => n.design)).toBe(false);
    expect((await news(owner))[0]).toMatchObject({ title: expect.stringContaining("Design changes"), body: "Make the logo bigger" });

    expect((await send(owner.token, id)).json().data.designCheck.round).toBe(2);
    expect((await answer({ answer: "approve" })).json().error.message).toContain("newer picture");
    const shown = (await news(customer)).filter((n) => n.design);
    expect(shown).toHaveLength(1);
    expect((await answer({ answer: "approve", pictureId: shown[0]!.design!.pictureId })).json().data.designCheck.state).toBe("approved");
    expect((await send(owner.token, id)).json().error.code).toBe("ORDER_STATE");
    expect((await move(owner.token, id, "printing")).statusCode).toBe(200);
  });

  it("reminds three times, then cancels without a refund: all of it is Ruxstar's, once", async () => {
    const { owner, customer, id, total } = await accepted();
    // Nothing is due while the shop hasn't sent a picture.
    await sweep();
    expect((await stack.db.podOrders.findOne(_id(id)))!.status).toBe("accepted");
    await send(owner.token, id);
    const held = await balances();
    expect(held["vendor.pending"]).toBeGreaterThan(0);

    for (const n of [1, 2, 3]) {
      await nextDay(id);
      await Promise.all([sweep(), sweep()]);
      expect((await stack.db.podOrders.findOne(_id(id)))!.designCheck!.reminded).toBe(n);
    }
    const asked = (await news(customer)).filter((x) => x.type === "order.design");
    expect(asked).toHaveLength(4);
    expect(asked[0]!.body).toBe("Reply within 24 hours or your order will be cancelled, with no refund.");
    // The full 24 hours after the warning.
    await sweep();
    expect((await stack.db.podOrders.findOne(_id(id)))!.status).toBe("accepted");

    await nextDay(id);
    await Promise.all([sweep(), sweep(), call("GET", `/pod/orders/${id}`, customer.token)]);
    await sweep();
    const order = (await call("GET", `/pod/orders/${id}`, customer.token)).json().data;
    expect(order).toMatchObject({ status: "cancelled", refunds: [], refunded: 0, designCheck: { state: "expired", answerBy: null } });
    expect(await stack.db.ledgerEntries.countDocuments({ kind: "forfeit" })).toBe(3);
    expect(await balances()).toEqual({ "gateway.withdrawable": -total, "vendor.pending": 0, "ruxstar.pending": 0, "ruxstar.withdrawable": total });
    expect((await call("POST", `/pod/orders/${id}/design`, customer.token, { answer: "approve", pictureId: order.designCheck.picture.id })).json().error.code).toBe("ORDER_STATE");
    expect((await move(owner.token, id, "printing")).json().error.code).toBe("ORDER_STATE");

    // The shop's own money pages agree.
    expect((await call("GET", "/vendor/earnings", owner.token)).json().data).toMatchObject({ orders: 1, earnings: 0, delivery: 0, refunds: held["vendor.pending"] });
    const lines = (await call("GET", "/vendor/payments/statement", owner.token)).json().data as { kind: string; amount: number; refund: { reason: string } | null; invoice: unknown }[];
    expect(lines.map((l) => l.kind)).toEqual(["refund", "paid"]);
    expect(lines[0]!.invoice).toBeNull();
    expect(lines[0]!.refund!.reason).toContain("Ruxstar cancelled it and kept the payment");
  });

  it("lets a problem report or a late answer stop the cancelling", async () => {
    const { owner, customer, id } = await accepted();
    await send(owner.token, id);
    await stack.db.podOrders.updateOne(_id(id), { $set: { "designCheck.reminded": 3 } });
    await nextDay(id);
    await stack.db.podOrders.updateOne(_id(id), { $set: { problem: { kind: "other", note: "Help me", photos: [], status: "open", reportedAt: new Date(), resolution: null } } });
    await sweep();
    expect((await stack.db.podOrders.findOne(_id(id)))!.status).toBe("accepted");
    await stack.db.podOrders.updateOne(_id(id), { $set: { problem: null, "designCheck.nextAt": new Date(Date.now() + DAY) } });
    const picture = (await call("GET", `/pod/orders/${id}`, customer.token)).json().data.designCheck.picture.id;
    expect((await call("POST", `/pod/orders/${id}/design`, customer.token, { answer: "approve", pictureId: picture })).statusCode).toBe(200);
    await sweep();
    expect((await stack.db.podOrders.findOne(_id(id)))!.status).toBe("accepted");
    expect(await stack.db.ledgerEntries.countDocuments({ kind: "forfeit" })).toBe(0);
  });

  it("changes nothing for orders printed without asking, and isn't offered for documents", async () => {
    const { owner, customer, id } = await accepted({});
    expect((await call("GET", `/pod/orders/${id}`, customer.token)).json().data).not.toHaveProperty("designCheck");
    expect((await send(owner.token, id)).json().error.code).toBe("ORDER_STATE");
    expect((await move(owner.token, id, "printing")).statusCode).toBe(200);

    const shopId = (await stack.db.podOrders.findOne(_id(id)))!.shopId.toHexString();
    const file = (await upload(customer.token, pdf3, "application/pdf")).json().data;
    const res = await call("POST", "/pod/orders", customer.token, { shopId, product: "documents", options: {}, colour: "bw", quantity: 1, fileIds: [file.id], address: ADDRESS, returnTo: BACK, designCheck: true });
    expect(res.json().error.details[0].path).toBe("body/designCheck");
  });

  it("offers ink colours apart from fabric colours, once the shop turns them on", async () => {
    const owner = await vendor();
    const shopId = await teeShop(owner);
    const customer = await signIn(stack);
    const quote = (options: object) => call("POST", "/pod/quote", customer.token, { shopId, product: "tshirts", options, quantity: 1, fileIds: [] });
    expect((await quote({ size: "M", "Ink colour": "White" })).json().error.code).toBe("ORDER_INVALID");
    const prices = [{ product: "tshirts", basePrice: 30_000, extras: [{ option: "Ink colour", value: "Gold", price: 2_000 }], offered: [{ option: "Ink colour", values: ["White", "Gold"] }, { option: "Fabric colour", values: ["Navy"] }] }];
    expect((await call("PATCH", `/vendor/businesses/${shopId}/pod`, owner.token, { prices })).statusCode).toBe(200);
    expect((await quote({ size: "M", "Fabric colour": "Navy", "Ink colour": "Gold" })).json().data).toMatchObject({ extrasPerUnit: 2_000 });
  });
});
