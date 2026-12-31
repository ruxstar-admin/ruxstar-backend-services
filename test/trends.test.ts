import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stamp } from "../src/platform/db.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const DAY_MS = 24 * 60 * 60_000;

describe("growth numbers and people filters", () => {
  let stack: Stack;
  let admin: User;
  const pune = new ObjectId();
  const hyderabad = new ObjectId();
  const quiet = new ObjectId();
  const college = new ObjectId();
  let no = 5000;

  const get = async (token: string, path: string, status = 200) => {
    const res = await stack.app.inject({ method: "GET", url: `/v1/ruxstar${path}`, headers: web(token) });
    expect(res.statusCode, res.body).toBe(status);
    return res.json().data;
  };
  async function staff(permissions: string[], limits: { onlyModules?: string[]; onlyCities?: string[] } = {}) {
    const user = await signIn(stack, { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      title: "Staff",
      modules: [],
      permissions,
      grantedBy: admin.userId,
      status: "active",
      ...limits,
      ...stamp(),
    } as never);
    return user;
  }

  beforeAll(async () => {
    stack = await startStack();
    admin = await signIn(stack, { admin: true });
    const d = stack.db;
    // The last minute of 10 June in India, and midnight of the 11th.
    const tenth = new Date("2026-06-10T18:29:59.000Z");
    const eleventh = new Date("2026-06-10T18:30:00.000Z");
    const user = (at: Date, extra: object = {}) => ({ _id: new ObjectId(), phone: `+9190000${++no}`, name: "Someone", status: "active", roles: {}, kyc: {}, ...stamp(at), ...extra });
    const student = user(tenth, { home: { city: "pune" }, interests: ["pod"] });
    await d.users.insertMany([student, user(eleventh, { home: { city: "Pune " }, roles: { vendor: true } }), user(eleventh), user(eleventh, { status: "deleted" })] as never);
    await d.institutions.insertOne({ _id: college, name: "Osmania University", nameKey: "osmania university", status: "active", city: "hyderabad", ...stamp() } as never);
    await d.institutionStudents.insertOne({ _id: new ObjectId(), institutionId: college, userId: student._id, status: "active", ...stamp() } as never);

    const business = (_id: ObjectId, module: string, city: string, at: Date, publishedAt: Date) => ({ _id, ownerId: new ObjectId(), name: city, module, status: "live", publishedAt, description: null, phone: null, pod: null, gstin: null, type: module === "pod" ? "print_shop" : "event_organiser", open: true, location: { city, state: "Telangana", doorNo: null, building: null, street: null, area: null, pincode: null, point: null }, photos: [], ...stamp(at) });
    await d.businesses.insertMany([
      business(pune, "pod", "Pune", tenth, tenth),
      business(hyderabad, "events", "Hyderabad", eleventh, new Date()),
      business(quiet, "pod", "Hyderabad", eleventh, eleventh),
    ] as never);

    const paid = (at: Date) => ({ gatewayOrderId: `cf_${++no}`, sessionId: "s", paymentId: "p", paidAt: at });
    const pod = { _id: new ObjectId(), orderNo: ++no, shopId: pune, status: "delivered", payment: paid(tenth), ...stamp(tenth) };
    const ticket = { _id: new ObjectId(), orderNo: ++no, businessId: hyderabad, status: "confirmed", payment: null, ...stamp(eleventh) };
    await d.podOrders.insertMany([
      pod,
      { _id: new ObjectId(), orderNo: ++no, shopId: pune, status: "cancelled", payment: { ...paid(tenth), paidAt: null }, ...stamp(tenth) },
      { _id: new ObjectId(), orderNo: ++no, shopId: pune, status: "delivered", payment: paid(new Date()), ...stamp() },
    ] as never);
    await d.eventOrders.insertOne(ticket as never);
    const entry = (kind: string, signedPaise: number, type: string, id: ObjectId, at: Date) => ({ txnId: `${kind}:${++no}`, kind, accountId: "gateway", bucket: "withdrawable", signedPaise, source: { type, id }, at });
    await d.ledgerEntries.insertMany([
      entry("payment", -20_000, "pod_order", pod._id, tenth),
      entry("refund", 5_000, "pod_order", pod._id, eleventh),
      entry("payment", -7_000, "event_order", ticket._id, eleventh),
      entry("payout", 9_000, "payout", new ObjectId(), eleventh),
    ] as never);
  });
  afterAll(() => stack?.stop());

  const RANGE = "/trends?from=2026-06-10&to=2026-06-11";

  it("counts each India day, leaving out deleted accounts and unpaid orders", async () => {
    expect(await get(admin.token, RANGE)).toEqual({
      days: ["2026-06-10", "2026-06-11"],
      people: { total: 3, days: [1, 2] },
      businesses: { total: 3, days: [1, 2] },
      orders: { total: 2, days: [1, 1] },
      collected: { total: 27_000, days: [20_000, 7_000] },
      refunded: { total: 5_000, days: [0, 5_000] },
      cities: ["hyderabad", "pune"],
    });
  });

  it("narrows by city and module, and each total matches the list it opens", async () => {
    const inPune = await get(admin.token, `${RANGE}&city=PUNE`);
    expect(inPune).toMatchObject({ people: { total: 2 }, businesses: { days: [1, 0] }, orders: { days: [1, 0] }, collected: { days: [20_000, 0] }, refunded: { days: [0, 5_000] } });
    expect(await get(admin.token, "/users?from=2026-06-10&to=2026-06-11&city=pune")).toHaveLength(2);
    expect(await get(admin.token, "/businesses?from=2026-06-10&to=2026-06-11&city=pune")).toHaveLength(1);

    const events = await get(admin.token, `${RANGE}&module=events`);
    expect(events).toMatchObject({ people: null, businesses: { total: 1 }, orders: { total: 1 }, collected: { total: 7_000 }, refunded: { total: 0 } });
  });

  it("shows staff only their permissions, modules and cities", async () => {
    const reader = await staff(["orders.view"]);
    expect(await get(reader.token, RANGE)).toMatchObject({ people: null, businesses: null, orders: { total: 2 }, collected: null, refunded: null });

    const local = await staff(["users.view", "businesses.view", "orders.view", "payouts.view"], { onlyCities: ["pune"] });
    expect(await get(local.token, RANGE)).toMatchObject({ people: null, businesses: { total: 1 }, orders: { total: 1 }, collected: null, cities: ["pune"] });
    expect(await get(local.token, `${RANGE}&city=hyderabad`)).toMatchObject({ businesses: { total: 0 }, orders: { total: 0 } });

    const prints = await staff(["businesses.view", "orders.view", "payouts.view"], { onlyModules: ["pod"] });
    expect(await get(prints.token, `${RANGE}&module=events`)).toMatchObject({ businesses: { total: 0 }, orders: { total: 0 }, collected: null });

    const someone = await signIn(stack);
    await get(someone.token, RANGE, 403);
  });

  it("refuses days that aren't, back to front, or more than a year", async () => {
    await get(admin.token, "/trends?from=2026-02-31&to=2026-03-01", 400);
    await get(admin.token, "/trends?from=2026-06-11&to=2026-06-10", 400);
    await get(admin.token, "/trends?from=2025-01-01&to=2026-06-10", 400);
  });

  it("finds people by college, kind and interest", async () => {
    const found = async (query: string) => (await get(admin.token, `/users?from=2026-06-10&to=2026-06-11&${query}`)).length;
    expect(await found("college=osmania")).toBe(1);
    expect(await found("college=nowhere")).toBe(0);
    expect(await found("role=vendor")).toBe(1);
    expect(await found("role=customer")).toBe(2);
    expect(await found("interest=pod")).toBe(1);
    expect(await found("college=osmania&role=vendor")).toBe(0);
  });

  it("splits live vendors into new, active and quiet", async () => {
    const names = async (segment: string, more = "") => (await get(admin.token, `/businesses?segment=${segment}${more}`)).map((r: { business: { id: string } }) => r.business.id);
    expect(await names("new")).toEqual([hyderabad.toHexString()]);
    expect(await names("active")).toEqual([pune.toHexString()]);
    expect(await names("quiet")).toEqual([quiet.toHexString()]);
    expect(await names("active", "&module=events")).toEqual([]);

    // Too long ago to count as selling.
    await stack.db.podOrders.updateMany({ shopId: pune }, { $set: { createdAt: new Date(Date.now() - 31 * DAY_MS) } });
    expect((await names("quiet")).sort()).toEqual([pune.toHexString(), quiet.toHexString()].sort());
  });
});
