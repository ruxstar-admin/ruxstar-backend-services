import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeGateway } from "../src/adapters/payments.js";
import { addDays, atTime, dayOf } from "../src/modules/coaching/rules.js";
import { endDateOf, passCode, readPass, reminderSchedule } from "../src/modules/gym/rules.js";
import { signingKey } from "../src/modules/pod/orders.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack, paysLate } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>> & { username: string };
const BACK = "https://ruxstar.com/gym";
const MINUTE = 60_000;
const TELANGANA_GSTIN = "36AABCU9603R1ZM";
const ALL_DAY = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: "05:00", close: "23:00" }));
const MADHAPUR = { lat: 17.4483, lng: 78.3915 };
const PLANS = [
  { kind: "month_1", price: 150_000 },
  { kind: "month_3", price: 400_000, freezeDays: 10 },
  { kind: "month_6", price: 700_000, freezeDays: 20 },
  { kind: "month_12", price: 1_200_000, freezeDays: 30 },
  { kind: "day_pass", price: 20_000 },
  { kind: "trial", price: 0, days: 3 },
];

const day = (n: number) => addDays(dayOf(new Date()), n);

describe("gym plans, passes and reminders", () => {
  it("runs month plans by the calendar, less a day, and day passes and trials by their days", () => {
    const month = (kind: string) => ({ kind: kind as "month_1", days: 0 });
    expect(endDateOf(month("month_1"), "2027-01-31")).toBe("2027-02-27");
    expect(endDateOf(month("month_3"), "2027-01-15")).toBe("2027-04-14");
    expect(endDateOf(month("month_6"), "2027-08-31")).toBe("2028-02-28");
    expect(endDateOf(month("month_12"), "2027-03-01")).toBe("2028-02-29");
    expect(endDateOf({ kind: "day_pass", days: 1 }, "2027-05-05")).toBe("2027-05-05");
    expect(endDateOf({ kind: "trial", days: 3 }, "2027-12-30")).toBe("2028-01-01");
  });

  it("signs passes for a minute, and refuses tampered or foreign ones", () => {
    const key = new TextEncoder().encode("a-test-secret");
    const id = new ObjectId();
    const now = Date.parse("2027-01-01T10:00:00Z");
    const exp = now / 1000 + 60;
    const code = passCode(key, id, exp);
    expect(code).toMatch(/^RXG1\.[0-9a-f]{24}\.\d+\.[A-Za-z0-9_-]{22}$/);
    expect(readPass(key, code, now)).toEqual({ id, fresh: true });
    expect(readPass(key, ` ${code}\n`, now)?.fresh).toBe(true);
    expect(readPass(key, code, (exp + 1) * 1000)).toEqual({ id, fresh: false });
    expect(readPass(key, passCode(key, id, now / 1000 + 3600), now)?.fresh).toBe(false);
    const last = code.at(-1) === "A" ? "B" : "A";
    expect(readPass(key, `${code.slice(0, -1)}${last}`, now)).toBeNull();
    expect(readPass(key, code.replace(`.${exp}.`, `.${exp + 60}.`), now)).toBeNull();
    expect(readPass(new TextEncoder().encode("another-secret"), code, now)).toBeNull();
    expect(readPass(key, "hello", now)).toBeNull();
  });

  it("reminds month plans 7 and 1 days before the last day, and the morning after, at 9 in India", () => {
    const schedule = reminderSchedule({ plan: { kind: "month_1", label: "1 month", price: 1, freezeDays: 0, days: 0 }, endDate: "2027-03-31" }, [7, 1]);
    expect(schedule.map((r) => [r.key, r.at.toISOString()])).toEqual([
      ["2027-03-31:7", "2027-03-24T03:30:00.000Z"],
      ["2027-03-31:1", "2027-03-30T03:30:00.000Z"],
      ["2027-03-31:0", "2027-04-01T03:30:00.000Z"],
    ]);
    expect(reminderSchedule({ plan: { kind: "day_pass", label: "Day pass", price: 1, freezeDays: 0, days: 1 }, endDate: "2027-03-31" }, [7, 1])).toEqual([]);
  });
});

describe("gyms", () => {
  let stack: Stack;
  let photo: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#2f6a7d" } }).jpeg().toBuffer();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.gyms.deleteMany({}),
      stack.db.gymMemberships.deleteMany({}),
      stack.db.gymCheckins.deleteMany({}),
      stack.db.coupons.deleteMany({}),
      stack.db.couponRedemptions.deleteMany({}),
      stack.db.employments.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.invoices.deleteMany({}),
      stack.db.reviews.deleteMany({}),
      stack.db.notifications.deleteMany({}),
      stack.db.auditLogs.deleteMany({}),
    ]);
    await stack.db.moduleSettings.updateOne(
      { module: "gym" },
      { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 }, $unset: { gymRules: "" } },
      { upsert: true },
    );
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
  const sweep = () => stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: `Bearer ${JOB_TOKEN}` } });

  let n = 0;
  async function person(opts: { verified?: boolean; vendor?: boolean; name?: string; gender?: "female" | "male" } = {}): Promise<User> {
    const user = await signIn(stack, opts.vendor ? { vendor: true } : {});
    const username = `gymgoer${Date.now() % 1e6}${n++}`;
    await stack.db.users.updateOne(
      { _id: user.userId },
      { $set: { name: opts.name ?? "Kiran Das", username, ...(opts.gender ? { gender: opts.gender } : {}), ...(opts.verified ? { "kyc.base": "approved" } : {}) } },
    );
    return { ...user, username };
  }
  const vendor = () => person({ vendor: true, verified: true, name: "Asha Rao" });

  async function business(owner: User, gstin = false) {
    const _id = new ObjectId();
    await stack.db.businesses.insertOne({
      _id,
      ownerId: owner.userId,
      module: "gym",
      type: "gym",
      name: "Iron Temple Fitness",
      description: null,
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "2-9", street: "Road 2", area: "Madhapur", pincode: "500081" },
      pod: null,
      gstin: gstin ? { number: TELANGANA_GSTIN, legalName: "Iron Temple LLP", status: "Active" } : null,
      photos: [],
      status: "live",
      open: true,
      publishedAt: new Date(),
      ...stamp(),
    } as never);
    return _id.toHexString();
  }

  const gymBody = (extra: object = {}) => ({
    name: "Iron Temple Madhapur",
    description: "Free weights, cardio deck and a steam room.",
    venue: { address: "Road 2, Madhapur", city: "Hyderabad", pincode: "500081", point: MADHAPUR },
    facilities: ["cardio", "weights", "lockers"],
    hours: ALL_DAY,
    trainers: [{ name: "Vikram", speciality: "Strength & conditioning" }],
    plans: PLANS,
    ...extra,
  });

  async function setup(owner: User, { gstin = false, extra = {} as object } = {}) {
    const bizId = await business(owner, gstin);
    const created = await call("POST", `/vendor/gym/businesses/${bizId}/gyms`, owner.token, gymBody(extra));
    expect(created.statusCode, created.body).toBe(201);
    const gymId = created.json().data.id as string;
    const uploaded = await stack.app.inject({ method: "POST", url: `/v1/vendor/gym/gyms/${gymId}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    expect(uploaded.statusCode).toBe(200);
    expect((await call("POST", `/vendor/gym/gyms/${gymId}/publish`, owner.token)).statusCode).toBe(200);
    return { bizId, gymId };
  }

  const join = (customer: User, gymId: string, body: object) => call("POST", `/gym/${gymId}/join`, customer.token, { returnTo: BACK, startDate: day(0), ...body });
  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    expect((await stack.app.inject({ method: "GET", url: url.pathname + url.search })).statusCode).toBe(200);
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status: "confirmed" });
  }
  async function joinPaid(customer: User, gymId: string, body: object) {
    const res = await join(customer, gymId, body);
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl);
    return res.json().data.membership as { id: string; orderNo: number; endDate: string };
  }

  it("adds a member who paid at the gym: a pass and check-ins, no money or review, and theirs once they have an account", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const plan = PLANS.find((p) => p.kind !== "trial" && p.kind !== "day_pass")!.kind;
    const phone = "9000000123";
    const addMember = (extra: object = {}, token = owner.token) =>
      call("POST", `/gym/desk/gyms/${gymId}/members`, token, { name: "Ravi Teja", phone, plan, startDate: day(-3), paid: 150_000, method: "cash", ...extra });
    expect((await addMember({}, (await person()).token)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await addMember({ startDate: day(-800) })).json().error.code).toBe("ORDER_INVALID");
    const both = await Promise.all([addMember(), addMember()]);
    expect(both.map((r) => r.statusCode).sort(), both.map((r) => r.body).join()).toEqual([201, 409]);
    const m = both.find((r) => r.statusCode === 201)!.json().data;
    expect(m).toMatchObject({ state: "active", offline: { paid: 150_000, method: "cash" }, price: { total: 0 }, vendorShare: 0, customer: { name: "Ravi Teja", phone: `+91${phone}` } });
    expect((await call("POST", `/gym/desk/orders/${m.id}/checkin`, owner.token)).json().data.result).toBe("checked_in");
    expect(await stack.db.ledgerEntries.countDocuments({})).toBe(0);
    expect(await stack.db.invoices.countDocuments({})).toBe(0);

    const member = await person();
    await stack.db.users.updateOne({ _id: member.userId }, { $set: { phone: `+91${phone}` } });
    const mine = (await call("GET", "/gym/orders", member.token)).json().data;
    expect(mine).toMatchObject([{ id: m.id, offline: { method: "cash" }, canReview: false }]);
    expect((await call("GET", `/gym/orders/${m.id}/pass`, member.token)).statusCode).toBe(200);
    expect((await addMember()).json().error.code).toBe("CONFLICT");
  });

  /** Moves a membership's days by `days` (negative: earlier), as if that much time had passed the other way. */
  async function move(id: string, days: number) {
    const _id = new ObjectId(id);
    const m = (await stack.db.gymMemberships.findOne({ _id }))!;
    const startDate = addDays(m.startDate, days);
    const endDate = addDays(m.endDate, days);
    await stack.db.gymMemberships.updateOne(
      { _id },
      {
        $set: {
          startDate,
          endDate,
          startAt: atTime(startDate, "00:00"),
          endAt: atTime(addDays(endDate, 1), "00:00"),
          ...(m.releaseAt ? { releaseAt: atTime(startDate, "00:00") } : {}),
        },
      },
    );
  }

  async function staffer(permissions: string[]) {
    const user = await signIn(stack, { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({ _id: new ObjectId(), userId: user.userId, title: "Ops", modules: [], permissions, grantedBy: user.userId, status: "active", ...stamp() });
    return user;
  }
  async function teamMember(owner: User, businessId: string, permissions: string[], verified = true) {
    const who = await person({ verified, name: "Gopal Desk" });
    const invited = await call("POST", `/vendor/businesses/${businessId}/team`, owner.token, { username: who.username, permissions });
    expect(invited.statusCode, invited.body).toBe(201);
    expect((await call("POST", `/employment/${invited.json().data.id}/accept`, who.token)).statusCode).toBe(200);
    return who;
  }

  const notesFor = (userId: ObjectId) => stack.db.notifications.find({ userId }).sort({ createdAt: 1, _id: 1 }).toArray();
  const invoicesOf = (id: string) => stack.db.invoices.find({ "source.id": new ObjectId(id) }).sort({ issuedAt: 1, _id: 1 }).toArray();
  const sumOf = async (accountId: string, bucket?: string) =>
    (await stack.db.ledgerEntries.find({ accountId, ...(bucket ? { bucket: bucket as "pending" } : {}) }).toArray()).reduce((s, e) => s + e.signedPaise, 0);
  const scan = (token: string, gymId: string, code: string) => call("POST", `/gym/desk/gyms/${gymId}/checkins`, token, { code });
  const pass = (id: string, exp = Math.floor(Date.now() / 1000) + 60) => passCode(signingKey(stack.app), new ObjectId(id), exp);

  it("sets up a gym with plans, says what publishing needs, and lists it signed out by city, facility and distance", async () => {
    const owner = await vendor();
    const bizId = await business(owner);
    const make = (extra: object) => call("POST", `/vendor/gym/businesses/${bizId}/gyms`, owner.token, gymBody(extra));
    expect((await make({ plans: [{ kind: "day_pass", price: 20_000, freezeDays: 5 }] })).json().error.details[0].path).toBe("body/plans/0/freezeDays");
    expect((await make({ plans: [{ kind: "month_1", price: 100_000 }, { kind: "month_1", price: 90_000 }] })).json().error.details[0].path).toBe("body/plans/1/kind");
    expect((await make({ plans: [{ kind: "trial", price: 0, days: 10 }] })).json().error.details[0].path).toBe("body/plans/0/days");
    expect((await make({ plans: [{ kind: "month_1", price: 50 }] })).json().error.details[0].path).toBe("body/plans/0/price");
    expect((await make({ plans: [{ kind: "month_3", price: 300_000, freezeDays: 200 }] })).statusCode).toBe(400);

    const created = await make({});
    expect(created.statusCode).toBe(201);
    const draft = created.json().data;
    expect(draft).toMatchObject({ status: "draft", missing: ["Add at least one photo"], womenOnly: false, trainers: [{ name: "Vikram", speciality: "Strength & conditioning" }] });
    expect(draft.plans.map((p: { kind: string }) => p.kind)).toEqual(["month_1", "month_3", "month_6", "month_12", "day_pass", "trial"]);
    expect(draft.plans[1]).toMatchObject({ label: "3 months", price: 400_000, perMonth: 133_333, freezeDays: 10, days: 0 });
    expect(draft.plans[5]).toMatchObject({ label: "Trial", price: 0, days: 3, perMonth: null });
    const gymId = draft.id as string;
    expect((await call("POST", `/vendor/gym/gyms/${gymId}/publish`, owner.token)).json().error.code).toBe("BUSINESS_INCOMPLETE");
    expect((await anon(`/gym/${gymId}`)).statusCode).toBe(404);
    expect((await call("DELETE", `/vendor/gym/gyms/${gymId}`, owner.token)).json().data).toEqual({ done: true });

    const { gymId: liveId } = await setup(owner);
    const list = await anon("/gym?city=hyderabad");
    expect(list.headers["cache-control"]).toBe("public, max-age=60");
    expect(list.json().data).toMatchObject([
      {
        id: liveId,
        monthlyFrom: 100_000,
        dayPass: 20_000,
        trial: { price: 0, days: 3 },
        facilities: [{ key: "cardio", name: "Cardio" }, { key: "weights" }, { key: "lockers" }],
        distanceKm: null,
        photo: { url: expect.any(String) },
      },
    ]);
    expect((await anon("/gym?facility=weights&q=temple")).json().data).toHaveLength(1);
    expect((await anon("/gym?facility=swimming_pool")).json().data).toEqual([]);
    expect((await anon("/gym?womenOnly=true")).json().data).toEqual([]);
    expect((await anon("/gym?city=pune")).json().data).toEqual([]);
    const near = (await anon("/gym?lat=17.45&lng=78.39&radiusKm=5")).json();
    expect(near.data).toMatchObject([{ id: liveId }]);
    expect(near.data[0].distanceKm).toBeLessThan(1);
    expect((await anon("/gym?lat=28.61&lng=77.2")).json().data).toEqual([]);
    expect((await anon("/gym?lat=17.45")).statusCode).toBe(400);
    expect((await anon("/gym/facilities")).json().data).toContainEqual({ key: "steam_sauna", name: "Steam & sauna" });
    expect((await anon("/gym/rules")).json().data).toMatchObject({ holdMinutes: 15, startAheadDays: 30, freezeLeadDays: 1, maxTrialDays: 7, reminderDays: [7, 1], platformFee: 500, commissionBps: 1000 });
    expect((await anon(`/gym/${liveId}`)).json().data).toMatchObject({ canJoin: true, whyNot: null, startAheadDays: 30, platformFee: 500, hours: ALL_DAY, rating: expect.any(Object) });

    const off = PLANS.map((p) => (p.kind === "trial" ? { ...p, enabled: false } : p));
    const patched = await call("PATCH", `/vendor/gym/gyms/${liveId}`, owner.token, { plans: off });
    expect(patched.json().data.plans).toHaveLength(6);
    expect((await anon(`/gym/${liveId}`)).json().data.plans).toHaveLength(5);
    expect((await anon("/gym")).json().data[0].trial).toBeNull();
    expect((await join(await person(), liveId, { plan: "trial" })).json().error.details[0].path).toBe("body/plan");
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["gym.create", "gym.publish", "gym.update", "gym.delete"] } })).toBe(5);

    const address = { address: "Road 3, Madhapur", city: "Hyderabad", pincode: "500081" };
    const kept = await call("PATCH", `/vendor/gym/gyms/${liveId}`, owner.token, { venue: address });
    expect(kept.json().data.venue).toMatchObject({ address: "Road 3, Madhapur", point: MADHAPUR });
    expect((await stack.db.gyms.findOne({ _id: new ObjectId(liveId) }))?.geo).toBeDefined();
    const unpinned = await call("PATCH", `/vendor/gym/gyms/${liveId}`, owner.token, { venue: { ...address, point: null } });
    expect(unpinned.json().data.venue.point).toBeNull();
    expect((await stack.db.gyms.findOne({ _id: new ObjectId(liveId) }))?.geo).toBeUndefined();

    await stack.db.moduleSettings.updateOne({ module: "gym" }, { $set: { live: false } });
    forgetModuleState();
    expect((await anon("/gym")).json().data).toEqual([]);
    expect((await join(await person(), liveId, { plan: "month_1" })).json().error.code).toBe("MODULE_OFF");
  });

  it("sells every plan from a start date, takes payment through checkout and issues GST documents", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner, { gstin: true });
    const start = day(1);
    const expected: Record<string, string> = {
      month_1: endDateOf({ kind: "month_1", days: 0 }, start),
      month_3: endDateOf({ kind: "month_3", days: 0 }, start),
      month_6: endDateOf({ kind: "month_6", days: 0 }, start),
      month_12: endDateOf({ kind: "month_12", days: 0 }, start),
      day_pass: start,
    };
    const placed: Record<string, { membership: { id: string; orderNo: number }; checkoutUrl: string }> = {};
    for (const [kind, endDate] of Object.entries(expected)) {
      const res = await join(await person(), gymId, { plan: kind, startDate: start });
      expect(res.statusCode, res.body).toBe(201);
      const items = PLANS.find((p) => p.kind === kind)!.price;
      expect(res.json().data.membership).toMatchObject({
        status: "awaiting_payment",
        state: "awaiting_payment",
        plan: { kind },
        startDate: start,
        endDate,
        price: { items, discount: 0, platformFee: 500, total: items + 500 },
        payBy: expect.any(String),
        canCancel: true,
      });
      expect(res.json().data.membership.orderNo).toBeGreaterThanOrEqual(100_000_000);
      expect(res.json().data.checkoutUrl).toContain(`/pay/gym/${res.json().data.membership.id}`);
      placed[kind] = res.json().data;
    }

    const customer = await person({ name: "Meera Shah" });
    const bought = await joinPaid(customer, gymId, { plan: "month_3", startDate: start });
    const view = (await call("GET", `/gym/orders/${bought.id}`, customer.token)).json().data;
    expect(view).toMatchObject({ status: "confirmed", state: "upcoming", canCancel: true, refundIfCancelled: 400_000, canFreeze: true, freezeDaysLeft: 10, visits: 0, canReview: false });
    expect(view.invoices).toHaveLength(2);
    const [sale, fee] = await invoicesOf(bought.id);
    expect(sale).toMatchObject({ kind: "tax_invoice", module: "gym", source: { type: "gym_membership", orderNo: bought.orderNo }, totals: { total: 400_000 } });
    expect(sale!.lines.map((l) => [l.code, l.rateBps])).toEqual([["999723", 1800]]);
    expect(fee).toMatchObject({ role: "fee", totals: { total: 500 } });
    expect(await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray()).toMatchObject([
      { kind: "payment", bucket: "pending", signedPaise: 360_000, source: { type: "gym_membership" } },
    ]);
    expect((await notesFor(owner.userId)).some((x) => x.title === `New member #${bought.orderNo}` && x.type === "gym.joined")).toBe(true);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ type: "gym.joined", title: "You're in: Iron Temple Madhapur", link: { screen: "gym_order", id: bought.id } });
    expect((await call("GET", "/gym/orders", customer.token)).json().data).toMatchObject([{ id: bought.id }]);

    const trialist = await person();
    const trial = await join(trialist, gymId, { plan: "trial" });
    expect(trial.statusCode).toBe(201);
    expect(trial.json().data).toMatchObject({ checkoutUrl: null, membership: { status: "confirmed", state: "active", startDate: day(0), endDate: day(2), price: { items: 0, platformFee: 0, total: 0 } } });
    const trialId = trial.json().data.membership.id as string;
    expect(await stack.db.ledgerEntries.countDocuments({ "source.id": new ObjectId(trialId) })).toBe(0);
    expect(await invoicesOf(trialId)).toEqual([]);
    expect((await join(trialist, gymId, { plan: "trial", startDate: day(5) })).json().error.message).toContain("had your trial");
  });

  it("checks the start date, refuses overlapping memberships and lets members renew from the day after", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const customer = await person();
    expect((await join(customer, gymId, { plan: "month_1", startDate: day(-1) })).json().error.details[0].path).toBe("body/startDate");
    const far = await join(customer, gymId, { plan: "month_1", startDate: day(31) });
    expect(far.json().error).toMatchObject({ code: "ORDER_INVALID", message: "Memberships can start up to 30 days ahead. Pick an earlier day." });
    expect((await join(owner, gymId, { plan: "month_1" })).json().error.message).toContain("your own gym");

    const racer = await person();
    const raced = await Promise.all([join(racer, gymId, { plan: "month_1" }), join(racer, gymId, { plan: "month_3" }), join(racer, gymId, { plan: "day_pass" })]);
    expect(raced.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    expect(await stack.db.gymMemberships.countDocuments({ customerId: racer.userId })).toBe(1);

    const first = await joinPaid(customer, gymId, { plan: "month_1" });
    const clash = await join(customer, gymId, { plan: "day_pass", startDate: day(5) });
    expect(clash.json().error.code).toBe("CONFLICT");
    expect(clash.json().error.message).toContain(`#${first.orderNo} here runs until`);
    expect((await join(customer, gymId, { plan: "month_3", startDate: addDays(first.endDate, 2) })).json().error.code).toBe("ORDER_INVALID");
    const renewal = await join(customer, gymId, { plan: "month_3", startDate: addDays(first.endDate, 1) });
    expect(renewal.statusCode).toBe(201);
    const again = await join(customer, gymId, { plan: "day_pass", startDate: addDays(first.endDate, 1) });
    expect(again.json().error.message).toContain("unpaid membership here");
    await pay(renewal.json().data.checkoutUrl);
    const renewed = renewal.json().data.membership as { endDate: string };
    expect((await join(customer, gymId, { plan: "month_1", startDate: addDays(renewed.endDate, 1) })).json().error.code).toBe("ORDER_INVALID");
    expect((await join(customer, gymId, { plan: "day_pass", startDate: day(30) })).statusCode).toBe(409);

    await stack.db.moduleSettings.updateOne({ module: "gym" }, { $set: { "gymRules.startAheadDays": 0 } });
    expect((await join(await person(), gymId, { plan: "day_pass", startDate: day(1) })).json().error.message).toBe("Memberships start today.");
  });

  it("confirms a membership from Cashfree's webhook", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const customer = await person();
    const m = (await join(customer, gymId, { plan: "month_1" })).json().data.membership;
    const gateway = stack.app.payments as FakeGateway;
    const verify = gateway.verifyWebhook;
    gateway.verifyWebhook = () => true;
    try {
      gateway.markPaid(`rxt_${m.id}`);
      const hook = await stack.app.inject({
        method: "POST",
        url: "/webhooks/cashfree",
        headers: { "content-type": "application/json", "x-webhook-timestamp": "1", "x-webhook-signature": "ok" },
        payload: JSON.stringify({ data: { order: { order_id: `rxt_${m.id}` } } }),
      });
      expect(hook.json()).toEqual({ ok: true });
    } finally {
      gateway.verifyWebhook = verify;
    }
    const doc = (await stack.db.gymMemberships.findOne({ _id: new ObjectId(m.id) }))!;
    expect(doc).toMatchObject({ status: "confirmed", holdUntil: null, payment: { paidAt: expect.any(Date) } });
    expect((await call("GET", `/gym/orders/${m.id}`, customer.token)).json().data).toMatchObject({ status: "confirmed", state: "active" });
  });

  it("drops an unpaid membership once its hold runs out, on the sweep or the next read", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const customer = await person();
    const expire = (id: string) => stack.db.gymMemberships.updateOne({ _id: new ObjectId(id) }, { $set: { holdUntil: new Date(Date.now() - MINUTE) } });
    const held = (await join(customer, gymId, { plan: "month_1" })).json().data.membership;
    await expire(held.id);
    expect((await sweep()).json().gymHolds).toBe(1);
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(held.id) }))!.status).toBe("cancelled");
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ type: "gym.updated", title: "Membership not completed", link: { screen: "gym", id: gymId } });

    const other = (await join(customer, gymId, { plan: "day_pass", startDate: day(1) })).json().data.membership;
    await expire(other.id);
    expect((await call("GET", `/gym/orders/${other.id}`, customer.token)).json().data).toMatchObject({ status: "cancelled", state: "cancelled", canCancel: false });
    expect((await join(customer, gymId, { plan: "day_pass", startDate: day(1) })).statusCode).toBe(201);
  });

  it("refunds everything but the platform fee when a member cancels before the start, and nothing once it has started", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner, { gstin: true });
    const customer = await person();
    const later = await joinPaid(customer, gymId, { plan: "month_1", startDate: day(2) });
    expect((await call("GET", `/gym/orders/${later.id}`, customer.token)).json().data).toMatchObject({ canCancel: true, refundIfCancelled: 150_000 });
    const cancelled = (await call("POST", `/gym/orders/${later.id}/cancel`, customer.token, {})).json().data;
    expect(cancelled).toMatchObject({ status: "cancelled", state: "refunded", refund: { amount: 150_000 }, refunds: [{ amount: 150_000 }], cancelledBy: "customer", canCancel: false });
    expect((await invoicesOf(later.id)).filter((d) => d.kind === "credit_note").map((x) => x.totals.total)).toEqual([150_000]);
    expect(await sumOf(`vendor:${owner.userId.toHexString()}`)).toBe(0);
    expect(await sumOf("ruxstar", "withdrawable")).toBe(500);
    expect(await sumOf("ruxstar", "pending")).toBe(0);
    expect(await sumOf("gateway")).toBe(-500);
    expect((await notesFor(owner.userId)).at(-1)).toMatchObject({ type: "gym.updated", title: `#${later.orderNo} cancelled` });
    expect((await call("POST", `/gym/orders/${later.id}/cancel`, customer.token, {})).json().error.code).toBe("ORDER_STATE");

    const today = await joinPaid(customer, gymId, { plan: "month_1", startDate: day(0) });
    expect((await call("GET", `/gym/orders/${today.id}`, customer.token)).json().data).toMatchObject({ state: "active", canCancel: false, refundIfCancelled: null });
    const refused = await call("POST", `/gym/orders/${today.id}/cancel`, customer.token, {});
    expect(refused.json().error).toMatchObject({ code: "ORDER_STATE", message: "This membership has started, so it can't be cancelled." });

    const other = await person();
    const moved = await joinPaid(other, gymId, { plan: "month_1", startDate: day(3) });
    await move(moved.id, -3);
    expect((await call("POST", `/gym/orders/${moved.id}/cancel`, other.token, {})).json().error.code).toBe("ORDER_STATE");
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(moved.id) }))!.status).toBe("confirmed");
  });

  it("lets the gym cancel a membership not started yet with a full refund, fee included, audited", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner, { gstin: true });
    const customer = await person();
    const m = await joinPaid(customer, gymId, { plan: "month_1", startDate: day(4) });
    expect((await call("POST", `/gym/desk/orders/${m.id}/cancel`, owner.token, { reason: "x" })).statusCode).toBe(400);
    const done = await call("POST", `/gym/desk/orders/${m.id}/cancel`, owner.token, { reason: "We are closing for renovation." });
    expect(done.json().data).toMatchObject({ status: "cancelled", state: "refunded", refund: { amount: 150_500 }, cancelledBy: "gym", vendorShare: 0 });
    expect((await invoicesOf(m.id)).filter((d) => d.kind === "credit_note").map((x) => x.totals.total)).toEqual([150_000, 500]);
    expect(await sumOf(`vendor:${owner.userId.toHexString()}`)).toBe(0);
    expect(await sumOf("ruxstar")).toBe(0);
    expect(await stack.db.auditLogs.countDocuments({ action: "gym_membership.cancel" })).toBe(1);
    const note = (await notesFor(customer.userId)).at(-1)!;
    expect(note).toMatchObject({ type: "gym.updated", title: "Iron Temple Madhapur: membership cancelled", link: { screen: "gym_order", id: m.id } });
    expect(note.body).toContain("We are closing for renovation.");

    const running = await joinPaid(await person(), gymId, { plan: "month_1" });
    expect((await call("POST", `/gym/desk/orders/${running.id}/cancel`, owner.token, { reason: "Changed our mind." })).json().error.code).toBe("ORDER_STATE");
  });

  it("freezes within the plan's allowance, moves the end back, and gives unused days back on unfreezing", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const customer = await person();
    const m = await joinPaid(customer, gymId, { plan: "month_3" });
    const end = m.endDate;
    const freeze = (body: object) => call("POST", `/gym/orders/${m.id}/freeze`, customer.token, body);
    expect((await freeze({ from: day(0), days: 3 })).json().error.details[0].path).toBe("body/from");
    const over = await freeze({ from: day(1), days: 11 });
    expect(over.json().error).toMatchObject({ code: "ORDER_INVALID", message: "You have 10 freeze days left." });
    const frozen = (await freeze({ from: day(1), days: 4 })).json().data;
    expect(frozen).toMatchObject({ state: "active", endDate: addDays(end, 4), freezeDaysLeft: 6, canFreeze: false, freezes: [{ from: day(1), to: day(4), days: 4, endedEarly: false }] });
    expect((await freeze({ from: day(6), days: 1 })).json().error.code).toBe("ORDER_STATE");
    const back = (await call("POST", `/gym/orders/${m.id}/unfreeze`, customer.token)).json().data;
    expect(back).toMatchObject({ endDate: end, freezeDaysLeft: 10, canFreeze: true, freezes: [{ days: 0, endedEarly: true }] });
    expect((await call("POST", `/gym/orders/${m.id}/unfreeze`, customer.token)).json().error.message).toBe("Nothing is frozen.");

    expect((await freeze({ from: day(1), days: 5 })).statusCode).toBe(200);
    await stack.db.gymMemberships.updateOne({ _id: new ObjectId(m.id) }, { $set: { "freezes.1.from": day(-2), "freezes.1.to": day(2) } });
    expect((await call("GET", `/gym/orders/${m.id}`, customer.token)).json().data.state).toBe("frozen");
    expect((await call("GET", `/gym/orders/${m.id}/pass`, customer.token)).json().error.message).toBe(`Your membership is frozen until ${new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${day(2)}T00:00:00Z`))}.`);
    expect((await call("POST", `/gym/desk/orders/${m.id}/checkin`, owner.token)).json().data).toMatchObject({ result: "frozen" });
    expect((await scan(owner.token, gymId, pass(m.id))).json().data.result).toBe("frozen");
    const early = (await call("POST", `/gym/orders/${m.id}/unfreeze`, customer.token)).json().data;
    expect(early).toMatchObject({ state: "active", endDate: addDays(end, 2), freezeDaysLeft: 8, freezes: [{ days: 0 }, { from: day(-2), to: day(-1), days: 2, endedEarly: true }] });
    expect((await call("POST", `/gym/desk/orders/${m.id}/checkin`, owner.token)).json().data.result).toBe("checked_in");

    expect((await freeze({ from: day(1), days: 9 })).json().error.message).toBe("You have 8 freeze days left.");

    const other = await person();
    const monthly = await joinPaid(other, gymId, { plan: "month_1", startDate: day(1) });
    expect((await call("POST", `/gym/orders/${monthly.id}/freeze`, other.token, { from: day(2), days: 1 })).json().error.message).toBe("This plan can't be frozen.");
  });

  it("checks members in with a signed pass that lasts a minute, once a day, and refuses passes that don't cover today", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const rival = await vendor();
    const { gymId: rivalGym } = await setup(rival);
    const customer = await person();
    const m = await joinPaid(customer, gymId, { plan: "month_1" });

    const issued = (await call("GET", `/gym/orders/${m.id}/pass`, customer.token));
    expect(issued.headers["cache-control"]).toBe("no-store");
    const code = issued.json().data.code as string;
    expect(issued.json().data).toMatchObject({ code: expect.stringMatching(/^RXG1\./), refreshIn: 50, state: "active", checkedInToday: false });
    expect(Date.parse(issued.json().data.expiresAt) - Date.now()).toBeGreaterThan(50_000);

    expect((await scan(rival.token, rivalGym, code)).json().data).toMatchObject({ result: "other_gym", member: null });
    const first = (await scan(owner.token, gymId, code)).json().data;
    expect(first).toMatchObject({ result: "checked_in", member: { membershipId: m.id, name: "Kiran Das", plan: "1 month", endDate: m.endDate, visits: 1 }, checkedInAt: expect.any(String) });
    const second = (await scan(owner.token, gymId, code)).json().data;
    expect(second).toMatchObject({ result: "already", checkedInAt: first.checkedInAt });
    expect(second.message).toContain("checked in already today");
    expect((await call("POST", `/gym/desk/orders/${m.id}/checkin`, owner.token)).json().data.result).toBe("already");
    expect(await stack.db.gymCheckins.countDocuments({})).toBe(1);
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(m.id) }))!.visits).toBe(1);

    const last = code.at(-1) === "A" ? "B" : "A";
    expect((await scan(owner.token, gymId, `${code.slice(0, -1)}${last}`)).json().data).toMatchObject({ result: "invalid", message: "This isn't a Ruxstar gym pass." });
    expect((await scan(owner.token, gymId, "hello")).json().data.result).toBe("invalid");
    expect((await scan(owner.token, gymId, pass(new ObjectId().toHexString()))).json().data.result).toBe("invalid");
    expect((await scan(owner.token, gymId, pass(m.id, Math.floor(Date.now() / 1000) - 5))).json().data.result).toBe("stale");
    expect((await call("GET", `/gym/orders/${m.id}/pass`, customer.token)).json().data.checkedInToday).toBe(true);
    expect((await call("GET", `/gym/orders/${m.id}/checkins`, customer.token)).json().data).toMatchObject([{ method: "pass", day: day(0), membershipId: m.id, plan: "1 month" }]);
    expect((await call("GET", `/gym/desk/gyms/${gymId}/checkins`, owner.token)).json().data).toMatchObject([{ customerName: "Kiran Das", orderNo: m.orderNo }]);
    expect((await call("GET", `/gym/desk/gyms/${gymId}/checkins?date=${day(-1)}`, owner.token)).json().data).toEqual([]);

    const upcoming = await joinPaid(await person(), gymId, { plan: "month_1", startDate: day(2) });
    expect((await scan(owner.token, gymId, pass(upcoming.id))).json().data.result).toBe("not_started");
    expect((await call("POST", `/gym/desk/orders/${upcoming.id}/checkin`, owner.token)).json().data.result).toBe("not_started");
    const expired = await joinPaid(await person(), gymId, { plan: "month_1" });
    await move(expired.id, -40);
    expect((await scan(owner.token, gymId, pass(expired.id))).json().data).toMatchObject({ result: "expired", member: { membershipId: expired.id } });
    const unpaid = (await join(await person(), gymId, { plan: "day_pass" })).json().data.membership;
    expect((await scan(owner.token, gymId, pass(unpaid.id))).json().data.result).toBe("not_paid");

    const walkIn = await joinPaid(await person({ name: "Sana Ali" }), gymId, { plan: "day_pass" });
    const manual = (await call("POST", `/gym/desk/orders/${walkIn.id}/checkin`, owner.token)).json().data;
    expect(manual).toMatchObject({ result: "checked_in", member: { name: "Sana Ali", plan: "Day pass" } });
    expect(await stack.db.gymCheckins.findOne({ membershipId: new ObjectId(walkIn.id) })).toMatchObject({ method: "desk", by: owner.userId });
    expect(await stack.db.auditLogs.countDocuments({ action: "gym_membership.checkin" })).toBe(1);

    await stack.db.gymMemberships.updateOne({ _id: new ObjectId(walkIn.id) }, { $set: { status: "cancelled" } });
    expect((await scan(owner.token, gymId, pass(walkIn.id))).json().data.result).toBe("cancelled");
  });

  it("lets a member pick a trainer with training times, and the gym assign or change it", async () => {
    const owner = await vendor();
    const { bizId, gymId } = await setup(owner, { extra: { trainers: [{ name: "Vikram" }, { name: "Anu" }] } });
    const [vikram, anu] = (await anon(`/gym/${gymId}`)).json().data.trainers as { id: string }[];
    const customer = await person();
    const weekly = { trainerId: vikram!.id, every: "week", days: [3, 1], time: "07:00" };
    const refused = async (trainer: object, path: string) => {
      const res = await join(customer, gymId, { plan: "month_1", trainer });
      expect(res.json().error.details[0].path).toBe(path);
    };
    await refused({ ...weekly, trainerId: "nobody" }, "body/trainer/trainerId");
    await refused({ ...weekly, days: [] }, "body/trainer/days");
    await refused({ ...weekly, every: "month", days: [0] }, "body/trainer/days");
    await refused({ ...weekly, time: "04:30" }, "body/trainer/time");

    const m = await joinPaid(customer, gymId, { plan: "month_1", trainer: weekly });
    const mine = async () => (await call("GET", `/gym/orders/${m.id}`, customer.token)).json().data;
    expect(await mine()).toMatchObject({ canSetTrainer: true, trainer: { name: "Vikram", when: "Mon, Wed at 7:00 am", by: "customer" } });
    expect(await stack.db.notifications.countDocuments({ userId: owner.userId, body: /Trainer: Vikram, Mon, Wed at 7:00 am/ })).toBe(1);

    const changed = await call("POST", `/gym/orders/${m.id}/trainer`, customer.token, { trainer: { trainerId: anu!.id, every: "day", days: [], time: "18:30" } });
    expect(changed.json().data.trainer).toMatchObject({ name: "Anu", when: "Every day at 6:30 pm" });
    expect(await stack.db.notifications.countDocuments({ userId: owner.userId, title: /trainer picked/ })).toBe(1);

    const viewer = await teamMember(owner, bizId, ["gym.members"]);
    const desk = { trainer: { trainerId: vikram!.id, every: "month", days: [5], time: "09:00" } };
    expect((await call("POST", `/gym/desk/orders/${m.id}/trainer`, viewer.token, desk)).statusCode).toBe(403);
    expect((await call("POST", `/gym/desk/orders/${m.id}/trainer`, owner.token, desk)).json().data.trainer).toMatchObject({ when: "The 5th of each month at 9:00 am", by: "gym" });
    expect(await stack.db.notifications.countDocuments({ userId: customer.userId, title: /Your trainer at/ })).toBe(1);
    expect(await stack.db.auditLogs.countDocuments({ action: "gym.trainer" })).toBe(1);

    // Another member can't touch it, and a trainer who leaves stays named on it.
    expect((await call("POST", `/gym/orders/${m.id}/trainer`, (await person()).token, { trainer: null })).statusCode).toBe(404);
    expect((await call("PATCH", `/vendor/gym/gyms/${gymId}`, owner.token, { trainers: [{ name: "Anu" }] })).statusCode).toBe(200);
    expect((await mine()).trainer.name).toBe("Vikram");
    expect((await call("POST", `/gym/orders/${m.id}/trainer`, customer.token, { trainer: null })).json().data.trainer).toBeNull();
    await move(m.id, -60);
    expect((await call("POST", `/gym/orders/${m.id}/trainer`, customer.token, { trainer: { trainerId: anu!.id, every: "day", days: [], time: "18:30" } })).statusCode).toBe(409);
  });

  it("releases the gym's share on the start date and lists it on the statement", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const m = await joinPaid(await person(), gymId, { plan: "month_1", startDate: day(2) });
    const before = (await call("GET", "/vendor/payments", owner.token)).json().data;
    expect(before.balance).toMatchObject({ available: 0, pending: 135_000 });
    expect(before.upcoming).toMatchObject([{ orderId: m.id, amount: 135_000, availableAt: atTime(day(2), "00:00").toISOString() }]);
    expect((await sweep()).json().gymReleases).toBe(0);
    await move(m.id, -2);
    expect((await sweep()).json().gymReleases).toBe(1);
    const after = (await call("GET", "/vendor/payments", owner.token)).json().data;
    expect(after.balance).toMatchObject({ available: 135_000, pending: 0 });
    expect(await sumOf("ruxstar", "withdrawable")).toBe(15_500);
    const kept = await stack.db.ledgerEntries.findOne({ txnId: `release:${m.id}`, accountId: "ruxstar", bucket: "withdrawable" });
    expect(kept).toMatchObject({ signedPaise: 15_500, commission: 15_000 });
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement.map((l: { kind: string }) => l.kind)).toEqual(["available", "paid"]);
    expect(statement[0]).toMatchObject({ module: "gym", order: { orderNo: m.orderNo, label: `Iron Temple Madhapur: 1 month from ${day(0)}` } });
    expect((await sweep()).json().gymReleases).toBe(0);
  });

  it("sends renewal reminders before the end and once it's over, only the latest due, and none once renewed", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const customer = await person();
    const m = await joinPaid(customer, gymId, { plan: "month_1" });
    const doc = (await stack.db.gymMemberships.findOne({ _id: new ObjectId(m.id) }))!;
    expect(doc.remindAt).toEqual(atTime(addDays(m.endDate, -7), "09:00"));
    const setEnd = (id: string, endDate: string) =>
      stack.db.gymMemberships.updateOne({ _id: new ObjectId(id) }, { $set: { endDate, endAt: atTime(addDays(endDate, 1), "00:00"), remindAt: new Date(Date.now() - MINUTE) } });

    await setEnd(m.id, day(6));
    expect((await sweep()).json().gymReminders).toBe(1);
    const reminder = (await notesFor(customer.userId)).at(-1)!;
    expect(reminder).toMatchObject({ type: "gym.reminder", title: "Iron Temple Madhapur: 7 days left", link: { screen: "gym", id: gymId } });
    const saved = (await stack.db.gymMemberships.findOne({ _id: new ObjectId(m.id) }))!;
    expect(saved.reminders).toEqual([`${day(6)}:7`]);
    expect(saved.remindAt).toEqual(atTime(day(5), "09:00"));
    expect((await sweep()).json().gymReminders).toBe(0);

    await setEnd(m.id, day(-2));
    expect((await sweep()).json().gymReminders).toBe(1);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ type: "gym.reminder", title: "Iron Temple Madhapur: membership over" });
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(m.id) }))!).toMatchObject({ remindAt: null, reminders: [`${day(6)}:7`, `${day(-2)}:7`, `${day(-2)}:1`, `${day(-2)}:0`] });
    expect((await call("GET", `/gym/orders/${m.id}`, customer.token)).json().data.state).toBe("expired");

    const loyal = await person({ name: "Ravi Teja" });
    const old = await joinPaid(loyal, gymId, { plan: "month_1" });
    await joinPaid(loyal, gymId, { plan: "month_3", startDate: addDays(old.endDate, 1) });
    await setEnd(old.id, day(-2));
    const sent = (await notesFor(loyal.userId)).length;
    expect((await sweep()).json().gymReminders).toBe(0);
    expect((await notesFor(loyal.userId)).length).toBe(sent);
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(old.id) }))!.reminders).toEqual([`${day(-2)}:7`, `${day(-2)}:1`, `${day(-2)}:0`]);

    const dayPass = await joinPaid(await person(), gymId, { plan: "day_pass" });
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(dayPass.id) }))!.remindAt).toBeNull();
  });

  it("gives each customer one trial per gym, even when asked for at once", async () => {
    const owner = await vendor();
    const priced = PLANS.map((p) => (p.kind === "trial" ? { ...p, price: 10_000 } : p));
    const { gymId } = await setup(owner, { extra: { plans: priced } });
    const customer = await person();
    const held = await join(customer, gymId, { plan: "trial" });
    expect(held.json().data.membership).toMatchObject({ status: "awaiting_payment", price: { items: 10_000, platformFee: 500, total: 10_500 } });
    expect((await join(customer, gymId, { plan: "trial", startDate: day(5) })).json().error.message).toContain("unpaid trial here");
    expect((await call("POST", `/gym/orders/${held.json().data.membership.id}/cancel`, customer.token, {})).json().data.status).toBe("cancelled");
    const paid = await joinPaid(customer, gymId, { plan: "trial", startDate: day(5) });
    expect(paid.endDate).toBe(day(7));
    expect((await join(customer, gymId, { plan: "trial", startDate: day(20) })).json().error).toMatchObject({ code: "CONFLICT", message: "You've had your trial at this gym. Pick a plan instead." });

    const eager = await person();
    const all = await Promise.all([1, 2, 3, 4].map((i) => join(eager, gymId, { plan: "trial", startDate: day(i * 4) })));
    expect(all.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
    expect(await stack.db.gymMemberships.countDocuments({ customerId: eager.userId })).toBe(1);

    const { gymId: other } = await setup(await vendor());
    expect((await join(customer, other, { plan: "trial" })).json().data.membership.status).toBe("confirmed");
  });

  it("checks team permissions and verification at the desk", async () => {
    const owner = await vendor();
    const { bizId, gymId } = await setup(owner);
    const viewer = await teamMember(owner, bizId, ["gym.members"]);
    const door = await teamMember(owner, bizId, ["gym.members", "gym.checkin"]);
    const unverified = await teamMember(owner, bizId, ["gym.members"], false);
    const outsider = await person({ verified: true });
    const m = await joinPaid(await person(), gymId, { plan: "month_1", startDate: day(3) });
    const running = await joinPaid(await person(), gymId, { plan: "month_1" });

    expect((await call("GET", "/gym/desk/gyms", viewer.token)).json().data).toMatchObject([{ id: gymId, owner: false, permissions: ["gym.members"] }]);
    expect((await call("GET", "/gym/desk/gyms", owner.token)).json().data).toMatchObject([{ id: gymId, owner: true, permissions: ["gym.members", "gym.checkin", "gym.cancel"] }]);
    expect((await call("GET", `/gym/desk/orders/${m.id}`, viewer.token)).json().data.customer.phone).toEqual(expect.any(String));
    expect((await call("GET", `/gym/desk/gyms/${gymId}/members?view=upcoming`, viewer.token)).json().data).toMatchObject([{ id: m.id }]);
    expect((await call("POST", `/gym/desk/orders/${running.id}/checkin`, viewer.token)).statusCode).toBe(403);
    expect((await scan(viewer.token, gymId, pass(running.id))).statusCode).toBe(403);
    expect((await call("GET", `/gym/desk/gyms/${gymId}/checkins`, viewer.token)).statusCode).toBe(403);
    expect((await scan(door.token, gymId, pass(running.id))).json().data.result).toBe("checked_in");
    expect((await call("POST", `/gym/desk/orders/${m.id}/cancel`, door.token, { reason: "Not allowed here." })).statusCode).toBe(403);
    expect((await call("GET", `/gym/desk/gyms/${gymId}/members`, unverified.token)).json().error.code).toBe("KYC_REQUIRED");
    expect((await call("GET", "/gym/desk/gyms", unverified.token)).json().data).toEqual([]);
    expect((await call("GET", `/gym/desk/gyms/${gymId}/members`, outsider.token)).statusCode).toBe(404);
    expect((await call("PATCH", `/vendor/gym/gyms/${gymId}`, viewer.token, { name: "Mine" })).statusCode).toBe(403);

    const canceller = await teamMember(owner, bizId, ["gym.members", "gym.cancel"]);
    expect((await call("POST", `/gym/desk/orders/${m.id}/cancel`, canceller.token, { reason: "Double booking at the desk." })).json().data).toMatchObject({ status: "cancelled", cancelledBy: "gym" });
  });

  it("lists members by view and counts the day at the desk", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const active = await joinPaid(await person(), gymId, { plan: "month_1" });
    const ending = await joinPaid(await person(), gymId, { plan: "day_pass" });
    const upcoming = await joinPaid(await person(), gymId, { plan: "month_3", startDate: day(5) });
    const over = await joinPaid(await person(), gymId, { plan: "month_1" });
    await move(over.id, -40);
    await join(await person(), gymId, { plan: "month_1" });
    const ids = async (view: string) => (await call("GET", `/gym/desk/gyms/${gymId}/members?view=${view}`, owner.token)).json().data.map((x: { id: string }) => x.id);
    expect((await ids("active")).sort()).toEqual([active.id, ending.id].sort());
    expect(await ids("expiring")).toEqual([ending.id]);
    expect(await ids("upcoming")).toEqual([upcoming.id]);
    expect(await ids("expired")).toEqual([over.id]);
    expect(await ids("all")).toHaveLength(4);
    await call("POST", `/gym/desk/orders/${active.id}/checkin`, owner.token);
    const member = (await call("GET", `/gym/desk/orders/${active.id}`, owner.token)).json().data;
    expect(member).toMatchObject({ checkedInToday: true, visits: 1, vendorShare: 135_000, canCancel: false, customer: { name: "Kiran Das" } });
    expect((await call("GET", `/gym/desk/gyms/${gymId}/stats`, owner.token)).json().data).toEqual({
      active: 2,
      frozenToday: 0,
      expiringIn7Days: 1,
      upcoming: 1,
      checkinsToday: 1,
      checkinsThisWeek: 1,
      joinedThisMonth: 4,
    });
  });

  it("takes a vendor's coupon on a plan, but not on a free trial", async () => {
    const owner = await vendor();
    const { bizId, gymId } = await setup(owner);
    const made = await call("POST", "/vendor/coupons", owner.token, { code: "IRON200", kind: "flat", value: 20_000, businessIds: [bizId] });
    expect(made.statusCode).toBe(201);
    expect((await stack.db.coupons.findOne({ code: "IRON200" }))!.modules).toEqual(["gym"]);
    const customer = await person();
    const offers = (await call("POST", `/gym/${gymId}/offers`, customer.token, { plan: "month_1", code: "iron200" })).json().data;
    expect(offers).toMatchObject({ offers: [{ code: "IRON200", discount: 20_000 }], checked: { code: "IRON200", discount: 20_000, problem: null } });
    expect((await join(customer, gymId, { plan: "trial", coupon: "IRON200" })).json().error.details[0].path).toBe("body/coupon");
    const res = await join(customer, gymId, { plan: "month_1", coupon: "IRON200" });
    expect(res.json().data.membership).toMatchObject({ price: { items: 150_000, discount: 20_000, total: 130_500 }, coupon: { code: "IRON200", fundedBy: "vendor" } });
    await pay(res.json().data.checkoutUrl);
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(1);
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(res.json().data.membership.id) }))!).toMatchObject({ vendorShare: 117_000, price: { commission: 13_000 } });
  });

  it("keeps women-only gyms to women, and opens reviews once a member has checked in", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner, { extra: { womenOnly: true } });
    expect((await anon("/gym?womenOnly=true")).json().data).toMatchObject([{ id: gymId, womenOnly: true }]);
    const man = await person({ gender: "male" });
    expect((await join(man, gymId, { plan: "month_1" })).json().error).toMatchObject({ code: "FORBIDDEN", message: "This gym is for women only." });
    const woman = await person({ gender: "female", name: "Priya Nair" });
    const m = await joinPaid(woman, gymId, { plan: "month_1" });
    expect((await call("GET", `/gym/orders/${m.id}`, woman.token)).json().data).toMatchObject({ canReview: false });
    expect((await call("PUT", `/gym/orders/${m.id}/review`, woman.token, { rating: 5 })).statusCode).toBe(409);
    await call("POST", `/gym/desk/orders/${m.id}/checkin`, owner.token);
    expect((await call("GET", `/gym/orders/${m.id}`, woman.token)).json().data).toMatchObject({ canReview: true, reviewUntil: expect.any(String) });
    expect((await call("PUT", `/gym/orders/${m.id}/review`, woman.token, { rating: 5, text: "Clean, safe and friendly trainers." })).statusCode).toBe(200);
    expect((await anon(`/gym/${gymId}/reviews`)).json().data).toMatchObject([{ rating: 5, text: "Clean, safe and friendly trainers." }]);
    expect((await call("PUT", `/gym/orders/${m.id}/review`, man.token, { rating: 1 })).statusCode).toBe(404);
  });

  it("lets the console list gyms, suspend one refunding memberships not started, lift it, and set the module's rules", async () => {
    const owner = await vendor();
    const { gymId } = await setup(owner);
    const customer = await person();
    const upcoming = await joinPaid(customer, gymId, { plan: "month_1", startDate: day(3) });
    const running = await joinPaid(await person(), gymId, { plan: "month_1" });
    const viewer = await staffer(["businesses.view"]);
    const manager = await staffer(["businesses.view", "businesses.manage", "modules.view", "modules.manage"]);

    expect((await call("GET", "/ruxstar/gym/gyms?status=live", viewer.token)).json().data).toMatchObject([{ id: gymId, status: "live", vendorId: owner.userId.toHexString(), suspension: null }]);
    expect((await call("GET", "/ruxstar/gym/gyms?q=nothing", viewer.token)).json().data).toEqual([]);
    expect((await call("GET", `/ruxstar/gym/gyms/${gymId}`, viewer.token)).json().data.memberships).toEqual({ active: 1, upcoming: 1, total: 2, cancelled: 0 });
    expect((await call("POST", `/ruxstar/gym/gyms/${gymId}/suspend`, viewer.token, { reason: "Unsafe equipment." })).statusCode).toBe(403);
    const down = await call("POST", `/ruxstar/gym/gyms/${gymId}/suspend`, manager.token, { reason: "Fire safety certificate expired." });
    expect(down.json().data).toMatchObject({ refunded: 1, gym: { status: "suspended", suspension: { reason: "Fire safety certificate expired." } } });
    expect((await call("GET", `/gym/orders/${upcoming.id}`, customer.token)).json().data).toMatchObject({ status: "cancelled", cancelledBy: "ruxstar", refund: { amount: 150_500 } });
    expect((await stack.db.gymMemberships.findOne({ _id: new ObjectId(running.id) }))!.status).toBe("confirmed");
    expect((await notesFor(owner.userId)).at(-1)!.title).toBe("Ruxstar suspended Iron Temple Madhapur");
    expect((await anon("/gym")).json().data).toEqual([]);
    expect((await anon(`/gym/${gymId}`)).statusCode).toBe(404);
    expect((await join(await person(), gymId, { plan: "month_1" })).statusCode).toBe(404);
    expect((await call("PATCH", `/vendor/gym/gyms/${gymId}`, owner.token, { name: "New name" })).json().error.code).toBe("CONFLICT");
    expect((await call("POST", `/ruxstar/gym/gyms/${gymId}/suspend`, manager.token, { reason: "Again and again." })).json().error.code).toBe("CONFLICT");
    const lifted = await call("POST", `/ruxstar/gym/gyms/${gymId}/reinstate`, manager.token);
    expect(lifted.json().data).toMatchObject({ refunded: 0, gym: { status: "live", suspension: null } });
    expect((await anon("/gym")).json().data).toHaveLength(1);
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["gym.suspend", "gym.reinstate"] } })).toBe(2);

    const settings = await call("PATCH", "/ruxstar/modules/gym", manager.token, { gymRules: { maxTrialDays: 5, reminderDays: [10, 3] } });
    expect(settings.json().data).toMatchObject({ gymRules: { maxTrialDays: 5, reminderDays: [10, 3], holdMinutes: 15 } });
    expect((await call("PATCH", "/ruxstar/modules/salon", manager.token, { gymRules: { holdMinutes: 10 } })).statusCode).toBe(400);
    expect((await anon("/gym/rules")).json().data).toMatchObject({ maxTrialDays: 5, reminderDays: [10, 3] });
    expect((await call("GET", "/ruxstar/modules", manager.token)).json().data.find((m: { module: string }) => m.module === "gym")).toMatchObject({ live: true });
  });

  it("keeps an order paid for after its hold ran out, when what it held is still free", async () => {
    const made = await setup(await vendor());
    const res = await join(await person(), made.gymId, { plan: "month_1" });
    const { membership } = res.json().data;
    expect(await paysLate(stack, "gym", membership.id)).toEqual({ expired: "cancelled", status: "confirmed", refunds: 0, txns: 1 });
  });
});
