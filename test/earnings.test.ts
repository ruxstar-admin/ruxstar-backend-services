import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stamp, type LedgerEntryDoc } from "../src/platform/db.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Line = [accountId: string, bucket: LedgerEntryDoc["bucket"], signedPaise: number];

describe("what Ruxstar earns on each order", () => {
  let stack: Stack;
  let admin: User;
  let vendor: User;
  const shop = new ObjectId();
  const at = new Date("2026-06-10T06:30:00.000Z");
  const RANGE = "from=2026-06-10&to=2026-06-10";
  let no = 7000;

  const get = async (token: string, path: string, status = 200) => {
    const res = await stack.app.inject({ method: "GET", url: `/v1${path}`, headers: web(token) });
    expect(res.statusCode, res.body).toBe(status);
    return res.json().data;
  };
  const setRate = (token: string, bps: number) =>
    stack.app.inject({ method: "PUT", url: "/v1/ruxstar/earnings/gateway-rate", headers: { ...web(token), "idempotency-key": new ObjectId().toHexString() }, payload: { bps } });

  /** A paid shop order with the ledger lines its money made. Every movement has to balance. */
  async function sale(moves: [LedgerEntryDoc["kind"], Line[]][], price: object = {}, paidAt = at) {
    const _id = new ObjectId();
    await stack.db.shopOrders.insertOne({
      _id, orderNo: ++no, customerId: new ObjectId(), vendorId: vendor.userId, businessId: shop, businessName: "Test shop", customerName: "Ravi", lines: [{ title: "Mug", quantity: 1, price: 50_000 }], method: "delivery", note: null,
      price: { items: 50_000, delivery: 0, platformFee: 0, discount: 0, coupon: null, total: 50_000, commissionBps: 0, commission: 0, ...price }, timeline: [], refund: null, refunds: [],
      status: "delivered", payment: { gatewayOrderId: `cf_${no}`, sessionId: "s", paymentId: "p", paidAt }, ...stamp(paidAt),
    } as never);
    for (const [kind, lines] of moves) {
      expect(lines.reduce((sum, l) => sum + l[2], 0), kind).toBe(0);
      await stack.db.ledgerEntries.insertMany(
        lines.map(([accountId, bucket, signedPaise]) => ({ _id: new ObjectId(), txnId: `${kind}:${_id.toHexString()}`, kind, accountId, bucket, signedPaise, source: { type: "shop_order", id: _id }, at: paidAt })) as never,
      );
    }
    return _id.toHexString();
  }
  const own = () => `vendor:${vendor.userId.toHexString()}`;

  beforeAll(async () => {
    stack = await startStack();
    admin = await signIn(stack, { admin: true });
    vendor = await signIn(stack, { vendor: true } as never);
  });
  afterAll(() => stack?.stop());

  it("matches the ticket's sums, a loss included, and the vendor's own payments", async () => {
    // Rs 500 goods + Rs 50 delivery + Rs 10 fee; the courier took Rs 60 of it.
    const good = await sale([
      ["payment", [["gateway", "withdrawable", -56_000], [own(), "pending", 51_000], ["ruxstar", "pending", 5_000]]],
      ["courier", [[own(), "pending", -6_000], ["ruxstar", "withdrawable", 6_000]]],
    ]);
    const zero = await sale([["payment", [["gateway", "withdrawable", -50_000], [own(), "pending", 50_000]]]]);
    const partial = await sale([
      ["payment", [["gateway", "withdrawable", -20_000], [own(), "pending", 16_000], ["ruxstar", "pending", 4_000]]],
      ["refund", [["gateway", "withdrawable", 5_000], [own(), "pending", -4_000], ["ruxstar", "pending", -1_000]]],
    ]);
    const before = await get(admin.token, `/ruxstar/earnings?${RANGE}`);
    expect(before.every((r: { gatewayFee: number | null }) => r.gatewayFee === null)).toBe(true);
    expect((await setRate(admin.token, 200)).statusCode).toBe(200);

    const rows = await get(admin.token, `/ruxstar/earnings?${RANGE}`);
    const row = (id: string) => rows.find((r: { id: string }) => r.id === id);
    expect(row(good)).toMatchObject({ paid: 56_000, vendor: 45_000, courier: 6_000, ruxstar: 5_000, gatewayFee: 1_120, contribution: 3_880, final: false });
    expect(row(zero)).toMatchObject({ ruxstar: 0, gatewayFee: 1_000, contribution: -1_000 });
    expect(row(partial)).toMatchObject({ paid: 20_000, refunded: 5_000, vendor: 12_000, ruxstar: 3_000, contribution: 2_600 });
    for (const r of rows) expect(r.paid - r.refunded).toBe(r.vendor + r.rider + r.courier + r.deposit + r.ruxstar);

    const mine = await get(vendor.token, "/vendor/payments/orders");
    for (const id of [good, zero, partial]) expect(mine.find((o: { id: string }) => o.id === id).net).toBe(row(id).vendor);

    const total = await get(admin.token, `/ruxstar/earnings/summary?${RANGE}`);
    expect(total.orders).toBe(rows.length);
    for (const key of ["paid", "refunded", "vendor", "rider", "courier", "deposit", "ruxstar", "college", "gatewayFee", "contribution"]) {
      expect(total[key], key).toBe(rows.reduce((sum: number, r: Record<string, number>) => sum + r[key]!, 0));
    }
  });

  it("takes the college's part off, and pages without repeating an order", async () => {
    const id = await sale([["payment", [["gateway", "withdrawable", -10_000], [own(), "pending", 8_000], ["ruxstar", "pending", 2_000]]]]);
    await stack.db.institutionShares.insertOne({ _id: new ObjectId(), institutionId: new ObjectId(), kind: "share", amount: 500, source: { type: "shop_order", id: new ObjectId(id) }, month: "2026-06", at, releasedAt: null } as never);
    const seen: string[] = [];
    let cursor = "";
    do {
      const res = await stack.app.inject({ method: "GET", url: `/v1/ruxstar/earnings?${RANGE}&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, headers: web(admin.token) });
      for (const r of res.json().data) {
        seen.push(r.id);
        if (r.id === id) expect(r).toMatchObject({ college: 500, contribution: 2_000 - 500 - 200 });
      }
      cursor = res.json().meta.nextCursor ?? "";
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toContain(id);
  });

  it("keeps the old rate for old payments, and lets only admins change it", async () => {
    const [first] = await get(admin.token, `/ruxstar/earnings?${RANGE}`);
    expect((await setRate(admin.token, 300)).statusCode).toBe(200);
    expect((await get(admin.token, `/ruxstar/earnings?${RANGE}`))[0].gatewayFee).toBe(first.gatewayFee);
    const staff = await signIn(stack, { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({ _id: new ObjectId(), userId: staff.userId, title: "Staff", modules: [], permissions: ["payouts.view"], grantedBy: admin.userId, status: "active", ...stamp() } as never);
    await get(staff.token, `/ruxstar/earnings?${RANGE}`);
    expect((await setRate(staff.token, 100)).statusCode).toBe(403);
    await get(vendor.token, `/ruxstar/earnings?${RANGE}`, 403);
  });
});
