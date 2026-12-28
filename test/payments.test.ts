import { createHmac } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPaymentGateway, type FakeGateway } from "../src/adapters/payments.js";
import { PAID_MODULES, paymentsOf, sweepLatePayments } from "../src/modules/payments/registry.js";
import { PENDING_GRACE_MS } from "../src/modules/payments/track.js";
import { stamp } from "../src/platform/db.js";
import { startStack, type Stack } from "./helpers.js";

const MINUTE = 60_000;
const TOTAL = 100_500;
const price = { items: 100_000, delivery: 0, platformFee: 500, discount: 0, coupon: null, total: TOTAL, commissionBps: 1000, commission: 10_000 };

/** The least each module's document needs for its payment, its late refund and its ledger. */
const EXTRA: Record<string, (id: ObjectId) => object> = {
  pod: () => ({ shopId: new ObjectId(), shopName: "Print Hub", files: [], address: { city: "Hyderabad" }, refunds: [] }),
  events: () => ({ eventId: new ObjectId(), eventTitle: "Tech fest", lines: [], refund: null, team: null }),
  coaching: () => ({ courseId: new ObjectId(), courseTitle: "Maths", refund: null, releasedAt: null }),
  turf: () => ({ groundId: new ObjectId(), groundName: "Arena", occurrences: [{ n: 1, status: "cancelled", vendorShare: 90_000, ruxstarShare: 10_500, paid: TOTAL, releasedAt: null, cancellation: null, slots: [] }], refunds: [] }),
  stays: () => ({ propertyId: new ObjectId(), propertyName: "Sunrise PG", refund: null }),
  shop: () => ({ module: "shop", lines: [], refunds: [], stockTaken: false }),
  gigs: () => ({ title: "Logo", refunds: [], files: [], deliveries: [] }),
  appointments: () => ({ module: "salon", vendorShare: 90_000, ruxstarShare: 10_500, refunds: [], cancellation: null }),
  halls: (id) => ({
    venueId: new ObjectId(),
    venueName: "Grand",
    hallName: "Main",
    date: "2027-01-05",
    session: "evening",
    refunds: [],
    payments: [{ kind: "full", gatewayOrderId: `rxz_${id.toHexString()}`, sessionId: "s", amount: TOTAL, vendorPart: 90_000, paymentId: null, paidAt: null, createdAt: new Date() }],
  }),
  gym: () => ({ gymId: new ObjectId(), gymName: "Iron House", vendorShare: 90_000, ruxstarShare: 10_500, refunds: [], cancellation: null }),
};

describe("payments", () => {
  let stack: Stack;
  let gateway: FakeGateway;

  beforeAll(async () => {
    stack = await startStack();
    gateway = stack.app.payments as FakeGateway;
    gateway.verifyWebhook = () => true;
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([...PAID_MODULES.map((m) => m.coll(stack.db).deleteMany({})), stack.db.ledgerEntries.deleteMany({}), stack.db.paymentEvents.deleteMany({}), stack.db.notifications.deleteMany({})]);
    gateway.orders.clear();
    gateway.refunds.clear();
    gateway.pending.clear();
  });

  const hook = (gatewayOrderId: string, type = "PAYMENT_SUCCESS_WEBHOOK") =>
    stack.app.inject({
      method: "POST",
      url: "/webhooks/cashfree",
      // Hours old on purpose: Cashfree's own retries are.
      headers: { "content-type": "application/json", "x-webhook-timestamp": String(Date.now() - 20 * 60 * MINUTE), "x-webhook-signature": "ok" },
      payload: JSON.stringify({ type, data: { order: { order_id: gatewayOrderId, order_amount: 1005 } } }),
    });

  async function unpaid(key: string, status = "cancelled", holdUntil: Date | null = null) {
    const m = PAID_MODULES.find((x) => x.key === key)!;
    const _id = new ObjectId();
    const gatewayOrderId = `rxz_${_id.toHexString()}`;
    await m.coll(stack.db).insertOne({
      _id,
      orderNo: 1001,
      customerId: new ObjectId(),
      customerName: "Kiran",
      businessId: new ObjectId(),
      vendorId: new ObjectId(),
      businessName: "Shop",
      price,
      status,
      timeline: [],
      holdUntil,
      ...(m.path === "payment" ? { payment: { gatewayOrderId, sessionId: "s", paymentId: null, paidAt: null } } : {}),
      ...EXTRA[key]!(_id),
      ...stamp(),
    } as never);
    gateway.orders.set(gatewayOrderId, { amount: TOTAL, status: "terminated" });
    return { m, _id, gatewayOrderId, read: async () => (await m.coll(stack.db).findOne({ _id }))! };
  }
  const refundsOf = (doc: { refund?: unknown; refunds?: unknown[] }) => (doc.refunds ?? (doc.refund ? [doc.refund] : [])) as { amount: number; status: string; by: string }[];

  async function expectRefundedOnce(o: Awaited<ReturnType<typeof unpaid>>, notes = 1) {
    const doc = await o.read();
    expect(doc.status).toBe("cancelled");
    expect(paymentsOf(doc)[0]).toMatchObject({ paidAt: expect.any(Date), paymentId: `fake_payment_${o.gatewayOrderId}`, method: "upi" });
    expect(refundsOf(doc)).toMatchObject([{ amount: TOTAL, status: "done", by: "system" }]);
    expect([...gateway.refunds.values()]).toEqual([{ orderId: o.gatewayOrderId, amount: TOTAL }]);
    const entries = await stack.db.ledgerEntries.find({ "source.id": o._id }).toArray();
    expect(new Set(entries.map((e) => e.txnId)).size).toBe(2);
    const sums = new Map<string, number>();
    for (const e of entries) sums.set(`${e.accountId}:${e.bucket}`, (sums.get(`${e.accountId}:${e.bucket}`) ?? 0) + e.signedPaise);
    expect([...sums.values()].every((v) => v === 0)).toBe(true);
    expect(await stack.db.notifications.countDocuments({ userId: doc.customerId })).toBe(notes);
  }

  it.each(PAID_MODULES.map((m) => m.key))("refunds a %s payment that comes in after the cancel, once, however many webhooks arrive", async (key) => {
    const o = await unpaid(key);
    gateway.markPaid(o.gatewayOrderId);
    const together = await Promise.all(Array.from({ length: 5 }, () => hook(o.gatewayOrderId)));
    for (const r of together) expect([200, 409, 500, 503]).toContain(r.statusCode);
    expect((await hook(o.gatewayOrderId)).statusCode).toBe(200);
    expect((await hook(o.gatewayOrderId)).statusCode).toBe(200);
    await expectRefundedOnce(o);
  });

  it("finds a late payment without its webhook, and asks less often about ones that stay unpaid", async () => {
    const paid = await unpaid("turf");
    const never = await unpaid("events");
    expect(await sweepLatePayments(stack.app, stack.db)).toBe(0);
    gateway.markPaid(paid.gatewayOrderId);
    // Asked a moment ago, so not again yet.
    expect(await sweepLatePayments(stack.app, stack.db)).toBe(0);
    const later = new Date(Date.now() + 11 * MINUTE);
    const [a, b] = await Promise.all([sweepLatePayments(stack.app, stack.db, later), sweepLatePayments(stack.app, stack.db, later)]);
    expect(a + b).toBeGreaterThanOrEqual(1);
    await expectRefundedOnce(paid);
    expect(refundsOf(await never.read())).toEqual([]);
  });

  it("keeps a webhook no order matches, once per kind, and raises it", async () => {
    await Promise.all([hook("rx_nobody"), hook("rx_nobody"), hook("rx_nobody")]);
    expect((await hook("rx_nobody", "PAYMENT_FAILED_WEBHOOK")).json()).toEqual({ ok: true });
    const events = await stack.db.paymentEvents.find().sort({ _id: 1 }).toArray();
    expect(events).toMatchObject([
      { gatewayOrderId: "rx_nobody", type: "PAYMENT_FAILED_WEBHOOK", count: 1, amount: 100_500 },
      { gatewayOrderId: "rx_nobody", type: "PAYMENT_SUCCESS_WEBHOOK", count: 3 },
    ]);
  });

  it("asks Cashfree to send a success again when the gateway can't be asked", async () => {
    const o = await unpaid("gym");
    gateway.markPaid(o.gatewayOrderId);
    const status = gateway.status;
    gateway.status = async () => {
      throw new Error("down");
    };
    try {
      expect((await hook(o.gatewayOrderId)).statusCode).toBe(503);
    } finally {
      gateway.status = status;
    }
    expect((await hook(o.gatewayOrderId)).statusCode).toBe(200);
    await expectRefundedOnce(o);
  });

  it("keeps a hold while the bank decides, up to a limit, and lets the customer try again after a failure", async () => {
    const o = await unpaid("turf", "awaiting_payment", new Date(Date.now() - MINUTE));
    gateway.orders.set(o.gatewayOrderId, { amount: TOTAL, status: "active" });
    gateway.pending.add(o.gatewayOrderId);
    const waiting = await o.m.sync(stack.app, stack.db, await o.read());
    expect(waiting).toMatchObject({ status: "awaiting_payment", payment: { pendingAt: expect.any(Date) } });
    expect((waiting.holdUntil as Date).getTime()).toBeGreaterThan(Date.now());

    gateway.pending.delete(o.gatewayOrderId);
    expect(await o.m.sync(stack.app, stack.db, await o.read())).toMatchObject({ status: "awaiting_payment", payment: { pendingAt: null } });

    gateway.pending.add(o.gatewayOrderId);
    await o.m.coll(stack.db).updateOne({ _id: o._id }, { $set: { holdUntil: new Date(Date.now() - MINUTE), "payment.pendingAt": new Date(Date.now() - PENDING_GRACE_MS - MINUTE) } });
    expect((await o.m.sync(stack.app, stack.db, await o.read())).status).toBe("cancelled");
    // And if the bank lets it through after all, it goes back.
    gateway.markPaid(o.gatewayOrderId);
    await hook(o.gatewayOrderId);
    // Told it didn't finish, then that the money is going back.
    await expectRefundedOnce(o, 2);
  });

  it("reads pending, method and payment id from Cashfree, and accepts only its signature, however old", async () => {
    const log = { error: () => {}, warn: () => {}, info: () => {} } as never;
    const cashfree = createPaymentGateway({ payments: { provider: "cashfree", cashfree: { env: "sandbox", clientId: "id", clientSecret: "secret", apiVersion: "2023-08-01" } } } as never, log);
    const real = globalThis.fetch;
    let order = "ACTIVE";
    let payments: object[] | null = [{ payment_status: "FAILED" }, { payment_status: "PENDING" }];
    globalThis.fetch = (async (url: string | URL) =>
      String(url).endsWith("/payments")
        ? payments
          ? Response.json(payments)
          : Response.json({}, { status: 500 })
        : Response.json({ order_status: order })) as typeof fetch;
    try {
      expect(await cashfree.status("rx_1")).toEqual({ status: "active", paymentId: null, method: null, pending: true });
      payments = [{ payment_status: "FAILED" }];
      expect(await cashfree.status("rx_1")).toMatchObject({ pending: false });
      payments = null;
      expect(await cashfree.status("rx_1")).toMatchObject({ pending: null });
      order = "PAID";
      payments = [{ payment_status: "FAILED" }, { payment_status: "SUCCESS", cf_payment_id: 77, payment_group: "upi" }];
      expect(await cashfree.status("rx_1")).toEqual({ status: "paid", paymentId: "77", method: "upi", pending: false });
    } finally {
      globalThis.fetch = real;
    }
    const old = String(Date.now() - 48 * 60 * MINUTE);
    const signature = createHmac("sha256", "secret").update(`${old}{}`).digest("base64");
    expect(cashfree.verifyWebhook("{}", old, signature)).toBe(true);
    expect(cashfree.verifyWebhook('{"a":1}', old, signature)).toBe(false);
  });
});
