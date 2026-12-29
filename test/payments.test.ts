import { createHmac } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPaymentGateway, type FakeGateway } from "../src/adapters/payments.js";
import { PAID_MODULES, paymentsOf, sweepLatePayments } from "../src/modules/payments/registry.js";
import { refundEntries, retryRefund } from "../src/modules/payments/refunds.js";
import { PENDING_GRACE_MS } from "../src/modules/payments/track.js";
import { stamp } from "../src/platform/db.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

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
    gateway.failedRefunds.clear();
    gateway.failRefunds = null;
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
  const refundsOf = (doc: Record<string, any>) => (doc.refunds ?? (doc.refund ? [doc.refund] : [])) as { amount: number; status: string; by: string }[];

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

  /** A cancelled, paid order whose full refund Cashfree turned down. */
  async function failedRefund(key: string) {
    const o = await unpaid(key);
    gateway.markPaid(o.gatewayOrderId);
    gateway.failRefunds = "Beneficiary bank is offline";
    expect((await hook(o.gatewayOrderId)).statusCode).toBe(200);
    const refund = async () => refundEntries((await o.read()) as never)[0]!;
    expect(await refund()).toMatchObject({ status: "pending", amount: TOTAL, tries: { count: 1, error: "Beneficiary bank is offline", failedAt: expect.any(Date) } });
    expect(gateway.refunds.size).toBe(0);
    return { ...o, refund, retry: async () => retryRefund(stack.app, o.m.coll(stack.db), await o.read(), (await refund()).refundId, "again") };
  }

  it.each(PAID_MODULES.map((m) => m.key))("keeps a failed %s refund for staff, and sends it again once however many ask", async (key) => {
    const o = await failedRefund(key);
    // Webhooks and sweeps leave it alone; only staff start another.
    await hook(o.gatewayOrderId);
    await o.m.sync(stack.app, stack.db, await o.read());
    expect(gateway.failedRefunds.size).toBe(1);

    gateway.failRefunds = null;
    const { refundId } = await o.refund();
    await Promise.all([o.retry(), o.retry(), o.retry(), o.retry()].map((p) => p.catch(() => null)));
    expect(await o.refund()).toMatchObject({ refundId, status: "done", tries: { id: `${refundId}_r2`, count: 2, error: null, failedAt: null } });
    expect([...gateway.refunds]).toEqual([[`${refundId}_r2`, { orderId: o.gatewayOrderId, amount: TOTAL }]]);
    await expect(o.retry()).rejects.toMatchObject({ code: "CONFLICT" });
    await expectRefundedOnce(o);
  });

  it("doesn't send a refund again when Cashfree says the last attempt went through after all", async () => {
    const o = await failedRefund("shop");
    const { refundId } = await o.refund();
    gateway.failRefunds = null;
    gateway.failedRefunds.clear();
    gateway.refunds.set(refundId, { orderId: o.gatewayOrderId, amount: TOTAL });
    await o.retry();
    expect(await o.refund()).toMatchObject({ status: "done", tries: { failedAt: null } });
    expect([...gateway.refunds.keys()]).toEqual([refundId]);
  });

  it("tries again by itself, on the same attempt, when Cashfree couldn't be asked", async () => {
    const o = await unpaid("stays");
    gateway.markPaid(o.gatewayOrderId);
    const refund = gateway.refund;
    gateway.refund = async () => {
      throw new Error("down");
    };
    try {
      await hook(o.gatewayOrderId);
      await hook(o.gatewayOrderId);
    } finally {
      gateway.refund = refund;
    }
    const [waiting] = refundEntries((await o.read()) as never);
    expect(waiting).toMatchObject({ status: "pending", tries: { count: 2, error: "Something went wrong." } });
    expect(waiting!.tries!.failedAt ?? null).toBeNull();
    await Promise.all([hook(o.gatewayOrderId), hook(o.gatewayOrderId)]);
    expect([...gateway.refunds.keys()]).toEqual([waiting!.refundId]);
    await expectRefundedOnce(o);
  });

  it("keeps Cashfree's own words for staff, off the reply customers get", async () => {
    const log = { error: () => {}, warn: () => {}, info: () => {} } as never;
    const cashfree = createPaymentGateway({ payments: { provider: "cashfree", cashfree: { env: "sandbox", clientId: "id", clientSecret: "secret", apiVersion: "2023-08-01" } } } as never, log);
    const real = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ message: "Merchant balance is low" }, { status: 400 })) as typeof fetch;
    try {
      await expect(cashfree.refund("rx_1", "rf_1", 100, "note")).rejects.toMatchObject({ code: "PAYMENTS_UNAVAILABLE", details: [], cause: "Merchant balance is low" });
    } finally {
      globalThis.fetch = real;
    }
  });

  it("lists failed refunds to staff, who send them again with a trace; others can't", async () => {
    const o = await failedRefund("halls");
    const staff = await signIn(stack, { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({ _id: new ObjectId(), userId: staff.userId, title: "Ops", modules: [], permissions: ["orders.view", "orders.manage"], grantedBy: staff.userId, status: "active", ...stamp() });
    const other = await signIn(stack);
    const call = (method: "GET" | "POST", url: string, token: string, payload?: object) =>
      stack.app.inject({ method, url: `/v1/ruxstar${url}`, headers: web(token, payload ? { "idempotency-key": new ObjectId().toHexString() } : {}), ...(payload ? { payload } : {}) });
    const { refundId } = await o.refund();
    expect((await call("GET", "/refunds", other.token)).statusCode).toBe(403);
    expect((await call("GET", "/refunds", staff.token)).json().data).toMatchObject([
      { id: refundId, module: "halls", order: { orderNo: 1001, label: "Main, Grand" }, amount: TOTAL, status: "failed", attempts: 1, lastError: "Beneficiary bank is offline", overdue: false },
    ]);
    expect((await call("GET", "/refunds?status=pending", staff.token)).json().data).toEqual([]);
    expect((await call("POST", `/refunds/${refundId}/retry`, other.token, { module: "halls" })).statusCode).toBe(403);
    // Turned down again: still on the list, with another attempt.
    expect((await call("POST", `/refunds/${refundId}/retry`, staff.token, { module: "halls" })).json().data).toMatchObject({ status: "failed", attempts: 2 });
    gateway.failRefunds = null;
    expect((await call("POST", `/refunds/${refundId}/retry`, staff.token, { module: "halls" })).json().data).toMatchObject({ status: "done", attempts: 3, lastError: null });
    expect((await call("POST", `/refunds/${refundId}/retry`, staff.token, { module: "halls" })).statusCode).toBe(409);
    expect((await call("GET", "/refunds", staff.token)).json().data).toEqual([]);
    expect(await stack.db.auditLogs.countDocuments({ action: "refund.retry", "target.id": o._id })).toBe(2);

    await hook("rx_nobody");
    expect((await call("GET", "/unmatched-payments", staff.token)).json().data).toMatchObject([{ gatewayOrderId: "rx_nobody", count: 1 }]);
  });

  it("reads failed and cancelled refunds from Cashfree", async () => {
    const log = { error: () => {}, warn: () => {}, info: () => {} } as never;
    const cashfree = createPaymentGateway({ payments: { provider: "cashfree", cashfree: { env: "sandbox", clientId: "id", clientSecret: "secret", apiVersion: "2023-08-01" } } } as never, log);
    const real = globalThis.fetch;
    let reply: object = {};
    globalThis.fetch = (async () => Response.json(reply)) as typeof fetch;
    try {
      for (const [refund_status, status] of [["SUCCESS", "done"], ["PENDING", "pending"], ["ONHOLD", "pending"], ["FAILED", "failed"], ["CANCELLED", "failed"]]) {
        reply = { refund_status, status_description: "In words" };
        expect(await cashfree.refund("rx_1", "rf_1", 100, "note")).toEqual({ status, reason: status === "failed" ? "In words" : null });
      }
    } finally {
      globalThis.fetch = real;
    }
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
