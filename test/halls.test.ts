import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FakeGateway } from "../src/adapters/payments.js";
import { addDays, dayOf } from "../src/modules/coaching/rules.js";
import { termsFor } from "../src/modules/halls/orders.js";
import { refundPercent, refundText, supplyPartOf } from "../src/modules/halls/rules.js";
import { priceOn } from "../src/modules/halls/sessions.js";
import type { HallBookingDoc } from "../src/platform/db.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack, paysLate } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>> & { username: string };
const BACK = "https://ruxstar.com/halls";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TELANGANA_GSTIN = "36AABCU9603R1ZM";
const SESSIONS = [
  { session: "morning", start: "07:00", end: "15:00", price: 4_000_000 },
  { session: "evening", start: "17:00", end: "23:00", price: 6_000_000 },
  { session: "full_day", start: "07:00", end: "23:00", price: 9_000_000 },
];

const day = (n: number) => addDays(dayOf(new Date()), n);

describe("hall sessions, payment terms and refunds", () => {
  it("prices weekends apart and splits a booking into an advance and a balance, or all now when the event is near", () => {
    const evening = { session: "evening" as const, start: "17:00", end: "23:00", price: 6_000_000, weekendPrice: 7_500_000 };
    expect(priceOn(evening, "2026-11-20")).toEqual({ price: 6_000_000, weekend: false });
    expect(priceOn(evening, "2026-11-21")).toEqual({ price: 7_500_000, weekend: true });
    expect(priceOn({ ...evening, weekendPrice: null }, "2026-11-22")).toEqual({ price: 6_000_000, weekend: false });

    const now = new Date("2026-11-16T04:30:00Z");
    const input = { items: 10_000_000, discount: 0, platformFee: 500, vendorShare: 9_000_000 };
    const far = termsFor({ ...input, startAt: new Date(now.getTime() + 30 * DAY) }, { advancePercent: 25, balanceDueDays: 7 }, now);
    expect(far).toEqual({ advance: 2_500_500, balance: 7_500_000, balanceDueAt: new Date(now.getTime() + 23 * DAY), kind: "advance", vendorPart: 2_250_000 });
    expect(termsFor({ ...input, startAt: new Date(now.getTime() + 5 * DAY) }, { advancePercent: 25, balanceDueDays: 7 }, now)).toMatchObject({ advance: 10_000_500, balance: 0, kind: "full" });
    expect(termsFor({ ...input, startAt: new Date(now.getTime() + 30 * DAY) }, { advancePercent: 100, balanceDueDays: 7 }, now)).toMatchObject({ balance: 0, kind: "full" });

    const booking = { price: { items: 10_000_000, discount: 0, platformFee: 500, coupon: null }, advance: 2_500_500 } as unknown as HallBookingDoc;
    expect([supplyPartOf(booking, "advance"), supplyPartOf(booking, "balance"), supplyPartOf(booking, "full")]).toEqual([2_500_000, 7_500_000, 10_000_000]);
  });

  it("refunds what was paid by the day tiers, and says so in a sentence", () => {
    const rule = { fullDays: 30, halfDays: 7, halfPercent: 50 };
    const now = new Date("2026-11-16T04:30:00Z");
    const start = (ms: number) => new Date(now.getTime() + ms);
    expect(refundPercent(rule, start(30 * DAY), now)).toBe(100);
    expect(refundPercent(rule, start(30 * DAY - MINUTE), now)).toBe(50);
    expect(refundPercent(rule, start(7 * DAY), now)).toBe(50);
    expect(refundPercent(rule, start(7 * DAY - MINUTE), now)).toBe(0);
    expect(refundText(rule)).toBe(
      "Full refund of what you've paid 30 days or more before the event. 50% back until 7 days before. No refund after that. If the venue cancels, you get everything back.",
    );
  });
});

describe("function halls and banquets", () => {
  let stack: Stack;
  let photo: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#8a5a2b" } }).jpeg().toBuffer();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.hallVenues.deleteMany({}),
      stack.db.halls.deleteMany({}),
      stack.db.hallSlots.deleteMany({}),
      stack.db.hallBookings.deleteMany({}),
      stack.db.hallVisits.deleteMany({}),
      stack.db.coupons.deleteMany({}),
      stack.db.couponRedemptions.deleteMany({}),
      stack.db.employments.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.invoices.deleteMany({}),
      stack.db.reviews.deleteMany({}),
      stack.db.notifications.deleteMany({}),
      stack.db.auditLogs.deleteMany({}),
    ]);
    for (const module of ["halls", "salon"] as const) {
      await stack.db.moduleSettings.updateOne(
        { module },
        { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 }, $unset: { hallsRules: "" } },
        { upsert: true },
      );
    }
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
  async function person(opts: { verified?: boolean; vendor?: boolean; name?: string } = {}): Promise<User> {
    const user = await signIn(stack, opts.vendor ? { vendor: true } : {});
    const username = `guest${Date.now() % 1e6}${n++}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: opts.name ?? "Kiran Das", username, ...(opts.verified ? { "kyc.base": "approved" } : {}) } });
    return { ...user, username };
  }
  const vendor = () => person({ vendor: true, verified: true, name: "Asha Rao" });

  async function business(owner: User, { gstin = false, module = "halls" }: { gstin?: boolean; module?: "halls" | "salon" } = {}) {
    const _id = new ObjectId();
    await stack.db.businesses.insertOne({
      _id,
      ownerId: owner.userId,
      module,
      type: module === "halls" ? "function_hall" : "salon",
      name: "Lotus Events",
      description: null,
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "2-9", street: "Road 2", area: "Madhapur", pincode: "500081" },
      pod: null,
      gstin: gstin ? { number: TELANGANA_GSTIN, legalName: "Lotus Events LLP", status: "Active" } : null,
      photos: [],
      status: "live",
      open: true,
      publishedAt: new Date(),
      ...stamp(),
    } as never);
    return _id.toHexString();
  }

  const venueBody = (extra: object = {}) => ({
    name: "Lotus Convention",
    description: "Two minutes from the metro.",
    venue: { address: "Road 2, Madhapur", city: "Hyderabad", pincode: "500081" },
    amenities: ["parking", "air_conditioning", "stage"],
    ...extra,
  });
  const hallBody = (extra: object = {}) => ({ name: "Grand Hall", seated: 300, floating: 500, sessions: SESSIONS, ...extra });

  interface Setup {
    bizId: string;
    venueId: string;
    hallId: string;
    hallOnly: string;
    catering: string;
    decor: string;
  }
  async function setup(owner: User, { gstin = false, venue = {} as object } = {}): Promise<Setup> {
    const bizId = await business(owner, { gstin });
    const created = await call("POST", `/vendor/halls/businesses/${bizId}/venues`, owner.token, venueBody(venue));
    expect(created.statusCode, created.body).toBe(201);
    const venueId = created.json().data.id as string;
    const uploaded = await stack.app.inject({
      method: "POST",
      url: `/v1/vendor/halls/venues/${venueId}/photos`,
      headers: web(owner.token, { "content-type": "image/jpeg" }),
      payload: photo,
    });
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    expect((await call("POST", `/vendor/halls/venues/${venueId}/halls`, owner.token, hallBody())).statusCode).toBe(201);
    expect((await call("POST", `/vendor/halls/venues/${venueId}/packages`, owner.token, { kind: "hall_only", name: "Hall only" })).statusCode).toBe(201);
    const catering = { kind: "catering", name: "Veg feast", food: "veg", platePrice: 60_000, minPlates: 200, menu: "Two starters, biryani, two curries, dessert" };
    expect((await call("POST", `/vendor/halls/venues/${venueId}/packages`, owner.token, catering)).statusCode).toBe(201);
    expect((await call("POST", `/vendor/halls/venues/${venueId}/add-ons`, owner.token, { name: "Stage decoration", price: 1_500_000 })).statusCode).toBe(201);
    const published = await call("POST", `/vendor/halls/venues/${venueId}/publish`, owner.token);
    expect(published.statusCode, published.body).toBe(200);
    const view = published.json().data;
    return { bizId, venueId, hallId: view.hallList[0].id, hallOnly: view.packages[0].id, catering: view.packages[1].id, decor: view.addOns[0].id };
  }

  const book = (customer: User, hallId: string, body: object) => call("POST", `/halls/halls/${hallId}/book`, customer.token, { returnTo: BACK, ...body });

  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    const page = await stack.app.inject({ method: "GET", url: url.pathname + url.search });
    expect(page.statusCode).toBe(200);
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status: "confirmed" });
  }
  async function bookPaid(customer: User, hallId: string, body: object) {
    const res = await book(customer, hallId, body);
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl);
    return res.json().data.booking as { id: string; orderNo: number };
  }
  /** Hall only for an evening: ₹60,000 and the ₹5 fee, ₹15,005 now and ₹45,000 later when it's a month or more away. */
  const evening = (s: Setup, n: number) => ({ date: day(n), session: "evening", packageId: s.hallOnly });

  /** Moves a booking so it starts `ms` from now (negative: that long ago), its balance due date and release with it. */
  async function startsIn(bookingId: string, ms: number) {
    const _id = new ObjectId(bookingId);
    const b = (await stack.db.hallBookings.findOne({ _id }))!;
    const by = b.startAt.getTime() - (Date.now() + ms);
    const back = (d: Date) => new Date(d.getTime() - by);
    await stack.db.hallBookings.updateOne(
      { _id },
      { $set: { startAt: back(b.startAt), endAt: back(b.endAt), balanceDueAt: b.balanceDueAt ? back(b.balanceDueAt) : null, releaseAt: b.releaseAt ? back(b.releaseAt) : null } },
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
    expect(invited.statusCode).toBe(201);
    expect((await call("POST", `/employment/${invited.json().data.id}/accept`, who.token)).statusCode).toBe(200);
    return who;
  }

  const notesFor = (userId: ObjectId) => stack.db.notifications.find({ userId }).sort({ createdAt: 1, _id: 1 }).toArray();
  const invoicesOf = (id: string) => stack.db.invoices.find({ "source.id": new ObjectId(id) }).sort({ issuedAt: 1, _id: 1 }).toArray();
  const vendorBalance = async (owner: User) =>
    (await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray()).reduce((s, e) => s + e.signedPaise, 0);
  const calendarDay = async (hallId: string, date: string) =>
    (await anon(`/halls/halls/${hallId}/calendar?month=${date.slice(0, 7)}`)).json().data.days.find((d: { date: string }) => d.date === date);
  const freeOn = async (hallId: string, date: string) =>
    Object.fromEntries((await calendarDay(hallId, date)).sessions.map((s: { session: string; free: boolean }) => [s.session, s.free]));

  it("sets up a venue with a hall, packages and add-ons, says what publishing needs, and lists it signed out", async () => {
    const owner = await vendor();
    const salon = await business(owner, { module: "salon" });
    expect((await call("POST", `/vendor/halls/businesses/${salon}/venues`, owner.token, venueBody())).statusCode).toBe(409);
    const bizId = await business(owner);
    expect((await call("POST", `/vendor/halls/businesses/${bizId}/venues`, owner.token, venueBody({ advancePercent: 5 }))).json().error.details[0].path).toBe("body/advancePercent");
    expect((await call("POST", `/vendor/halls/businesses/${bizId}/venues`, owner.token, venueBody({ refunds: { fullDays: 3, halfDays: 1 } }))).json().error.details[0].path).toBe(
      "body/refunds/fullDays",
    );
    const created = await call("POST", `/vendor/halls/businesses/${bizId}/venues`, owner.token, venueBody());
    expect(created.json().data).toMatchObject({
      status: "draft",
      terms: { advancePercent: 25, balanceDueDays: 7 },
      refunds: { fullDays: 30, halfDays: 7, halfPercent: 50 },
      missing: ["Add at least one photo", "Add a hall that's taking bookings"],
    });
    const draftId = created.json().data.id as string;
    expect((await call("POST", `/vendor/halls/venues/${draftId}/halls`, owner.token, hallBody({ floating: 100 }))).json().error.details[0].path).toBe("body/floating");
    const twice = [SESSIONS[0], SESSIONS[0]];
    expect((await call("POST", `/vendor/halls/venues/${draftId}/halls`, owner.token, hallBody({ sessions: twice }))).json().error.details[0].path).toBe("body/sessions/1/session");
    const unpriced = await call("POST", `/vendor/halls/venues/${draftId}/halls`, owner.token, hallBody({ sessions: [] }));
    expect(unpriced.json().data.missing).toEqual(["Add at least one photo", "Price at least one session of a hall"]);
    expect((await call("POST", `/vendor/halls/venues/${draftId}/packages`, owner.token, { kind: "catering", name: "Feast", food: "veg" })).json().error.details[0].path).toBe("body/platePrice");
    expect((await call("POST", `/vendor/halls/venues/${draftId}/publish`, owner.token)).json().error.code).toBe("BUSINESS_INCOMPLETE");
    expect((await anon(`/halls/${draftId}`)).statusCode).toBe(404);
    expect((await call("DELETE", `/vendor/halls/venues/${draftId}`, owner.token)).json().data).toEqual({ done: true });

    const s = await setup(owner);
    const list = await anon("/halls?city=hyderabad");
    expect(list.headers["cache-control"]).toBe("public, max-age=60");
    expect(list.json().data).toMatchObject([{ id: s.venueId, name: "Lotus Convention", capacity: 500, priceFrom: 4_000_000, halls: 1, photo: { url: expect.any(String) } }]);
    expect((await anon("/halls?city=pune")).json().data).toEqual([]);
    expect((await anon("/halls?guests=600")).json().data).toEqual([]);
    expect((await anon("/halls?q=lotus&guests=400")).json().data).toHaveLength(1);
    expect((await anon("/halls?maxPrice=3999999")).json().data).toEqual([]);
    expect((await anon("/halls?maxPrice=4000000")).json().data).toHaveLength(1);
    expect((await anon("/halls/rules")).json().data).toMatchObject({ advancePercent: 25, balanceDueDays: 7, refundFullDays: 30, holdMinutes: 15, platformFee: 500, commissionBps: 1000 });
    const detail = (await anon(`/halls/${s.venueId}`)).json().data;
    expect(detail).toMatchObject({
      canBook: true,
      whyNot: null,
      hallList: [{ name: "Grand Hall", floating: 500, sessions: [{ session: "morning", name: "Morning" }, { session: "evening" }, { session: "full_day", price: 9_000_000 }] }],
      packages: [{ kind: "hall_only" }, { kind: "catering", platePrice: 60_000, minPlates: 200 }],
      addOns: [{ name: "Stage decoration", price: 1_500_000 }],
      terms: { advancePercent: 25, balanceDueDays: 7 },
      refunds: { fullDays: 30, halfDays: 7, halfPercent: 50 },
    });
    expect(detail.refundRule).toContain("30 days");

    const calendar = (await anon(`/halls/halls/${s.hallId}/calendar?month=${day(10).slice(0, 7)}`)).json().data;
    expect(calendar).toMatchObject({ hall: { name: "Grand Hall", floating: 500, status: "live" } });
    expect(await freeOn(s.hallId, day(10))).toEqual({ morning: true, evening: true, full_day: true });
    expect((await book(await person(), s.hallId, { date: day(10), session: "full_day", packageId: s.hallOnly })).statusCode).toBe(201);
    expect(await freeOn(s.hallId, day(10))).toEqual({ morning: false, evening: false, full_day: false });
    expect((await anon(`/halls?date=${day(10)}`)).json().data).toEqual([]);
    expect((await anon(`/halls?date=${day(11)}`)).json().data).toHaveLength(1);
    const newer = await setup(await vendor());
    expect((await book(await person(), newer.hallId, { date: day(11), session: "full_day", packageId: newer.hallOnly })).statusCode).toBe(201);
    expect((await anon(`/halls?date=${day(11)}&limit=1`)).json().data.map((v: { id: string }) => v.id)).toEqual([s.venueId]);

    await stack.db.moduleSettings.updateOne({ module: "halls" }, { $set: { live: false } });
    forgetModuleState();
    expect((await anon("/halls")).json().data).toEqual([]);
  });

  it("books a hall with catering and add-ons, charging at least the minimum plates, with GST documents for the advance", async () => {
    const owner = await vendor();
    const s = await setup(owner, { gstin: true });
    const customer = await person();
    const pick = { date: day(60), session: "morning", packageId: s.catering, addOnIds: [s.decor] };

    expect((await book(owner, s.hallId, { ...pick, guests: 150 })).json().error.message).toContain("own hall");
    expect((await book(customer, s.hallId, pick)).json().error.details[0].path).toBe("body/guests");
    expect((await book(customer, s.hallId, { ...pick, guests: 600 })).json().error.details[0].path).toBe("body/guests");
    expect((await book(customer, s.hallId, { ...pick, guests: 150, date: day(400) })).json().error.details[0].path).toBe("body/date");

    const placed = await book(customer, s.hallId, { ...pick, guests: 150, note: "Engagement, about 150 guests" });
    expect(placed.statusCode, placed.body).toBe(201);
    const { booking, checkoutUrl } = placed.json().data;
    expect(booking.orderNo).toBeGreaterThanOrEqual(100_000_000);
    expect(booking).toMatchObject({
      status: "awaiting_payment",
      session: "morning",
      start: "07:00",
      end: "15:00",
      guests: 150,
      package: { kind: "catering", name: "Veg feast", plates: 200, platePrice: 60_000 },
      addOns: [{ name: "Stage decoration", price: 1_500_000 }],
      price: { hall: 4_000_000, catering: 12_000_000, addOns: 1_500_000, items: 17_500_000, platformFee: 500, total: 17_500_500 },
      payment: { advance: 4_375_500, balance: 13_125_000, paid: 0, due: 0, overdue: false },
      payments: [{ kind: "advance", amount: 4_375_500, paidAt: null }],
      payBy: expect.any(String),
    });
    expect(await stack.db.hallSlots.countDocuments({ bookingId: new ObjectId(booking.id), status: "held" })).toBe(1);
    expect((await call("GET", `/halls/desk/orders/${booking.id}`, owner.token)).json().data.customer.phone).toBeNull();

    await pay(checkoutUrl);
    const view = (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    expect(view).toMatchObject({
      status: "confirmed",
      canCancel: true,
      canPayBalance: true,
      canReview: false,
      payment: { paid: 4_375_500, due: 13_125_000 },
      refundIfCancelled: { percent: 100, amount: 4_375_500 },
    });
    expect(view.invoices).toHaveLength(2);
    const [sale, fee] = await invoicesOf(booking.id);
    expect(sale).toMatchObject({ kind: "tax_invoice", module: "halls", source: { type: "hall_booking" }, totals: { total: 4_375_000 } });
    expect(sale!.lines.map((l) => l.code)).toEqual(["997212", "996337", "997212"]);
    expect(sale!.lines.map((l) => l.total)).toEqual([1_000_000, 3_000_000, 375_000]);
    expect(sale!.lines[0]!.description).toMatch(/^Advance: Grand Hall, Lotus Convention/);
    expect(fee).toMatchObject({ role: "fee", totals: { total: 500 } });
    const ledger = await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray();
    expect(ledger).toMatchObject([{ kind: "payment", bucket: "pending", signedPaise: 3_937_500, source: { type: "hall_booking" } }]);
    expect((await notesFor(owner.userId)).some((x) => x.title === `New booking #${booking.orderNo}` && x.type === "hall.booked")).toBe(true);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ title: "Booked: Lotus Convention", link: { screen: "hall_order", id: booking.id } });
    expect((await notesFor(customer.userId)).at(-1)!.body).toContain("₹1,31,250 more is due online");

    expect((await call("GET", "/halls/orders", customer.token)).json().data).toHaveLength(1);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/bookings`, owner.token)).json().data).toMatchObject([
      { id: booking.id, customer: { name: "Kiran Das", phone: expect.any(String) }, vendorShare: 3_937_500 },
    ]);
    const desk = (await call("GET", `/halls/desk/venues/${s.venueId}/calendar?month=${day(60).slice(0, 7)}`, owner.token)).json().data;
    const today = desk.halls[0].days.find((d: { date: string }) => d.date === day(60));
    expect(today).toMatchObject({ am: { state: "booked", session: "morning", booking: { orderNo: booking.orderNo, guests: 150, due: 13_125_000 } }, pm: { state: "free" } });
  });

  it("lets a package say who may bring sound, a DJ or decoration, and charges the venue's own or the royalty once", async () => {
    const owner = await vendor();
    const s = await setup(owner, { gstin: true });
    const set = (services: object[]) => call("PATCH", `/vendor/halls/packages/${s.hallOnly}`, owner.token, { services });
    const sound = { name: "Sound", price: 500_000, outside: "free" };
    const dj = { name: "DJ", price: 800_000, outside: "royalty", royalty: 100_000, basis: "event" };
    const stage = { name: "Stage Decoration", outside: "not_allowed" };
    expect((await set([sound, { ...stage, name: " sound " }])).json().error.details[0].path).toBe("body/services/1/name");
    expect((await set([{ ...dj, royalty: null }])).json().error.details[0].path).toBe("body/services/0/royalty");
    expect((await set([{ ...dj, basis: null }])).json().error.details[0].path).toBe("body/services/0/basis");
    const saved = await set([sound, dj, stage, { name: "Generator", price: 200_000, outside: "free", status: "paused" }]);
    expect(saved.statusCode, saved.body).toBe(200);
    const services = saved.json().data.packages[0].services as { id: string; name: string; royalty: number | null }[];
    expect(services).toMatchObject([
      { name: "Sound", price: 500_000, outside: "free", royalty: null, basis: null, status: "live" },
      { name: "DJ", outside: "royalty", royalty: 100_000, basis: "event" },
      { name: "Stage Decoration", price: null, outside: "not_allowed" },
      { name: "Generator", status: "paused" },
    ]);
    const id = (name: string) => services.find((x) => x.name === name)!.id;
    expect((await anon(`/halls/${s.venueId}`)).json().data.packages[0].services).toHaveLength(4);

    const customer = await person();
    const at = { ...evening(s, 60) };
    const refused = async (list: object[], extra: object = {}) => (await book(customer, s.hallId, { ...at, ...extra, services: list })).json().error;
    expect((await refused([{ id: id("Stage Decoration"), by: "outside" }])).message).toContain("doesn't allow");
    expect((await refused([{ id: id("Stage Decoration"), by: "venue" }])).message).toContain("doesn't offer");
    expect((await refused([{ id: id("Generator"), by: "venue" }])).details[0].path).toBe("body/services/0");
    expect((await refused([{ id: id("DJ"), by: "venue" }, { id: id("DJ"), by: "outside" }])).details[0].path).toBe("body/services/1");
    expect((await refused([{ id: id("DJ"), by: "outside" }], { packageId: null })).details[0].path).toBe("body/services/0");
    // The venue sells stage decoration as an add-on too: never both.
    await set([sound, { ...dj, id: id("DJ") }, { ...stage, id: id("Stage Decoration"), outside: "free" }].map((x) => (x.name === "Sound" ? { ...x, id: id("Sound") } : x)));
    expect((await refused([{ id: id("Stage Decoration"), by: "outside" }], { addOnIds: [s.decor] })).message).toContain("already one of your add-ons");

    const mine = [{ id: id("Sound"), by: "outside" }, { id: id("DJ"), by: "outside" }];
    const booking = await bookPaid(customer, s.hallId, { ...at, services: mine });
    const read = async () => (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    const b = await read();
    expect(b.services).toEqual([
      { id: id("Sound"), name: "Sound", by: "outside", price: 0, basis: null },
      { id: id("DJ"), name: "DJ", by: "outside", price: 100_000, basis: "event" },
    ]);
    expect(b.price).toMatchObject({ hall: 6_000_000, addOns: 0, services: 100_000, items: 6_100_000 });
    const lines = (await invoicesOf(booking.id))[0]!.lines.map((l) => l.description);
    expect(lines).toEqual([expect.stringContaining("Grand Hall"), "Advance: DJ: royalty for an outside provider"]);

    // A new rate is for new bookings; this one keeps what it was booked with.
    expect((await set([{ ...dj, id: id("DJ"), royalty: 300_000 }])).json().data.packages[0].services).toMatchObject([{ id: id("DJ"), royalty: 300_000 }]);
    expect((await read()).price.services).toBe(100_000);
    // A price change elsewhere leaves the services alone.
    expect((await call("PATCH", `/vendor/halls/packages/${s.hallOnly}`, owner.token, { menu: "Chairs and a stage" })).json().data.packages[0].services).toHaveLength(1);
    const own = await book(await person(), s.hallId, { ...evening(s, 61), services: [{ id: id("DJ"), by: "venue" }] });
    expect(own.json().data.booking).toMatchObject({ services: [{ name: "DJ", by: "venue", price: 800_000 }], price: { services: 800_000, items: 6_800_000 } });
  });

  it("never gives the same half of a day to two bookings, but a morning and an evening share a date", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const customers = await Promise.all([1, 2, 3, 4, 5, 6].map(() => person()));
    const clash = await Promise.all(customers.map((c, i) => book(c, s.hallId, { date: day(20), session: i % 2 ? "morning" : "full_day", packageId: s.hallOnly })));
    expect(clash.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409, 409]);
    const halves = await Promise.all([
      book(customers[0]!, s.hallId, { date: day(21), session: "morning", packageId: s.hallOnly }),
      book(customers[1]!, s.hallId, { date: day(21), session: "evening", packageId: s.hallOnly }),
    ]);
    expect(halves.map((r) => r.statusCode)).toEqual([201, 201]);
    expect((await book(customers[2]!, s.hallId, { date: day(21), session: "full_day", packageId: s.hallOnly })).json().error.code).toBe("CONFLICT");
    expect(await stack.db.hallBookings.countDocuments({})).toBe(3);
  });

  const depositRows = async (id: string) =>
    (await stack.db.ledgerEntries.find({ "source.id": new ObjectId(id), kind: { $in: ["deposit", "deposit_return"] } }).toArray()).map((e) => [e.kind, e.accountId.split(":")[0], e.signedPaise]);
  const extras = { charges: { electricity: 200_000, cleaning: 100_000 }, deposit: 1_000_000 };
  /** An evening with everything paid: ₹60,000, ₹3,000 of charges and the ₹5 fee, and a ₹10,000 deposit with the balance. */
  async function withDeposit(owner: User, customer: User) {
    const s = await setup(owner, { gstin: true, venue: extras });
    const booking = await bookPaid(customer, s.hallId, evening(s, 60));
    const before = (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    const link = await call("POST", `/halls/orders/${booking.id}/pay-balance`, customer.token, { returnTo: BACK });
    await pay(link.json().data.checkoutUrl);
    return { s, booking, before };
  }
  async function eventOver(id: string, hoursAgo: number) {
    await startsIn(id, -(hoursAgo + 6) * HOUR);
    const b = (await stack.db.hallBookings.findOne({ _id: new ObjectId(id) }))!;
    await stack.db.hallBookings.updateOne({ _id: b._id }, { $set: { "deposit.returnAt": new Date(b.endAt.getTime() + 48 * HOUR) } });
  }

  it("adds electricity and cleaning to the price, holds a deposit apart from it, and gives the deposit back once after the event", async () => {
    const [owner, customer] = [await vendor(), await person()];
    const { s, booking, before } = await withDeposit(owner, customer);
    expect((await anon(`/halls/${s.venueId}`)).json().data).toMatchObject({ ...extras, terms: { text: expect.stringMatching(/electricity ₹2,000 and cleaning ₹1,000.*deposit of ₹10,000/) } });
    expect(before).toMatchObject({
      price: { items: 6_300_000, charges: 300_000, total: 6_300_500 },
      payment: { advance: 1_575_500, balance: 4_725_000, paid: 1_575_500, due: 5_725_000 },
      deposit: { amount: 1_000_000, state: "due" },
    });
    const paid = (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    expect(paid).toMatchObject({ payment: { paid: 6_300_500, due: 0 }, deposit: { state: "held" }, refundIfCancelled: { percent: 100, amount: 6_300_500 } });
    // The deposit is in no share, commission or invoice.
    expect(await vendorBalance(owner)).toBe(5_670_000);
    const sales = (await invoicesOf(booking.id)).filter((d) => d.role === "supply");
    expect(sales.reduce((sum, d) => sum + d.totals.total, 0)).toBe(6_300_000);
    expect(sales[0]!.lines.map((l) => l.description)).toEqual(expect.arrayContaining([expect.stringMatching(/Electricity$/), expect.stringMatching(/Cleaning$/)]));

    await eventOver(booking.id, 47);
    expect((await sweep()).json().hallDeposits).toBe(0);
    await eventOver(booking.id, 49);
    const sweeps = await Promise.all([sweep(), sweep()]);
    expect(sweeps.reduce((sum, r) => sum + r.json().hallDeposits, 0)).toBe(1);
    expect((await sweep()).json().hallDeposits).toBe(0);
    const after = (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    expect(after).toMatchObject({ deposit: { state: "returned", kept: 0 }, refunds: [{ amount: 1_000_000 }] });
    expect(await depositRows(booking.id)).toEqual(
      expect.arrayContaining([["deposit", "deposits", 1_000_000], ["deposit", "gateway", -1_000_000], ["deposit_return", "deposits", -1_000_000], ["deposit_return", "gateway", 1_000_000]]),
    );
    expect(await depositRows(booking.id)).toHaveLength(4);
    expect(await vendorBalance(owner)).toBe(5_670_000);
  });

  it("lets the venue report damage once, and Ruxstar decide what it keeps of the deposit", async () => {
    const [owner, customer] = [await vendor(), await person()];
    const { booking } = await withDeposit(owner, customer);
    const claim = (amount: number) => call("POST", `/halls/desk/orders/${booking.id}/deposit-claim`, owner.token, { amount, reason: "Two chairs and a mirror were broken." });
    expect((await claim(400_000)).json().error.code).toBe("ORDER_STATE");
    await eventOver(booking.id, 3);
    expect((await call("GET", `/halls/desk/orders/${booking.id}`, owner.token)).json().data.canClaimDeposit).toBe(true);
    expect((await claim(1_100_000)).json().error.code).toBe("ORDER_INVALID");
    expect((await claim(400_000)).json().data.deposit).toMatchObject({ state: "claimed", claim: { amount: 400_000 } });
    expect((await claim(300_000)).json().error.code).toBe("ORDER_STATE");
    await stack.db.hallBookings.updateOne({ _id: new ObjectId(booking.id) }, { $set: { endAt: new Date(Date.now() - 5 * DAY) } });
    expect((await sweep()).json().hallDeposits).toBe(0);

    const url = `/ruxstar/halls/deposits/${booking.id}/decide`;
    const looker = await staffer(["orders.view"]);
    expect((await call("GET", "/ruxstar/halls/deposits", looker.token)).json().data).toMatchObject([{ id: booking.id, deposit: { state: "claimed" } }]);
    expect((await call("POST", url, looker.token, { keep: 0, note: "No proof." })).statusCode).toBe(403);
    const staff = await staffer(["orders.view", "orders.manage"]);
    expect((await call("POST", url, staff.token, { keep: 500_000, note: "More than asked." })).json().error.code).toBe("ORDER_INVALID");
    const both = await Promise.all([1, 2].map(() => call("POST", url, staff.token, { keep: 250_000, note: "The photos show one chair." })));
    expect(both.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const after = (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    expect(after).toMatchObject({ deposit: { state: "returned", kept: 250_000, note: "The photos show one chair." }, refunds: [{ amount: 750_000 }] });
    expect(await depositRows(booking.id)).toHaveLength(5);
    expect((await depositRows(booking.id)).reduce((sum, r) => sum + (r[2] as number), 0)).toBe(0);
    expect(await vendorBalance(owner)).toBe(5_670_000 + 250_000);
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "available", amount: 250_000 })]));
    expect((await call("GET", "/ruxstar/halls/deposits?view=decided", looker.token)).json().data).toHaveLength(1);
  });

  it("gives the whole deposit back on a cancellation, even when nothing else is refunded, and takes it at once for a near event", async () => {
    const [owner, customer] = [await vendor(), await person()];
    const { s, booking } = await withDeposit(owner, customer);
    await startsIn(booking.id, 2 * DAY);
    const done = await call("POST", `/halls/orders/${booking.id}/cancel`, customer.token, {});
    expect(done.json().data).toMatchObject({ status: "cancelled", refund: { percent: 0, amount: 0 }, deposit: { state: "returned", kept: 0 }, refunds: [{ amount: 1_000_000 }] });
    expect(await depositRows(booking.id)).toHaveLength(4);
    expect(await vendorBalance(owner)).toBe(5_670_000);

    const near = await bookPaid(customer, s.hallId, evening(s, 3));
    const view = (await call("GET", `/halls/orders/${near.id}`, customer.token)).json().data;
    expect(view).toMatchObject({ payment: { paid: 6_300_500, balance: 0 }, payments: [{ kind: "full", amount: 7_300_500 }], deposit: { state: "held" } });
    const back = await call("POST", `/halls/desk/orders/${near.id}/cancel`, owner.token, { reason: "The hall is flooded after the storm." });
    expect(back.json().data.refunds.map((r: { amount: number }) => r.amount)).toEqual([6_300_500, 1_000_000]);
  });

  it("filters venues by parking, air conditioning and catering", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const ids = async (query: string) => (await anon(`/halls?${query}`)).json().data.map((v: { id: string }) => v.id);
    expect(await ids("parking=true&ac=true&catering=true")).toEqual([s.venueId]);
    await stack.db.hallVenues.updateOne({ _id: new ObjectId(s.venueId) }, { $set: { amenities: ["stage"], "packages.1.status": "paused" } });
    expect([await ids("parking=true"), await ids("ac=true"), await ids("catering=true"), await ids("city=hyderabad")]).toEqual([[], [], [], [s.venueId]]);
  });

  it("gives a held date back once the hold runs out, on the next booking or the sweep", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const expire = async (id: string) => {
      const past = new Date(Date.now() - MINUTE);
      await stack.db.hallBookings.updateOne({ _id: new ObjectId(id) }, { $set: { holdUntil: past } });
      await stack.db.hallSlots.updateMany({ bookingId: new ObjectId(id) }, { $set: { holdUntil: past } });
    };
    const held = (await book(await person(), s.hallId, evening(s, 40))).json().data.booking;
    await expire(held.id);
    expect((await freeOn(s.hallId, day(40))).evening).toBe(true);
    expect((await book(await person(), s.hallId, evening(s, 40))).statusCode).toBe(201);
    expect((await stack.db.hallBookings.findOne({ _id: new ObjectId(held.id) }))!.status).toBe("cancelled");

    const customer = await person();
    const another = (await book(customer, s.hallId, evening(s, 41))).json().data.booking;
    await expire(another.id);
    expect((await sweep()).json().hallHolds).toBe(1);
    expect(await stack.db.hallSlots.countDocuments({ bookingId: new ObjectId(another.id) })).toBe(0);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ title: "Booking not completed" });
  });

  it("takes the balance as a second payment with its own invoice, and credits both when the venue cancels", async () => {
    const owner = await vendor();
    const s = await setup(owner, { gstin: true });
    const customer = await person();
    const booking = await bookPaid(customer, s.hallId, { date: day(60), session: "morning", packageId: s.catering, guests: 150, addOnIds: [s.decor] });

    const link = await call("POST", `/halls/orders/${booking.id}/pay-balance`, customer.token, { returnTo: BACK });
    expect(link.statusCode, link.body).toBe(200);
    await pay(link.json().data.checkoutUrl);
    const view = (await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data;
    expect(view).toMatchObject({
      payment: { paid: 17_500_500, due: 0, balance: 13_125_000 },
      payments: [
        { kind: "advance", paidAt: expect.any(String) },
        { kind: "balance", amount: 13_125_000, paidAt: expect.any(String) },
      ],
      canPayBalance: false,
      refundIfCancelled: { percent: 100, amount: 17_500_500 },
    });
    expect(view.invoices).toHaveLength(3);
    const docs = await invoicesOf(booking.id);
    const balance = docs.at(-1)!;
    expect(balance).toMatchObject({ kind: "tax_invoice", role: "supply", totals: { total: 13_125_000 } });
    expect(balance.lines.map((l) => l.code)).toEqual(["997212", "996337", "997212"]);
    expect(balance.lines[0]!.description).toMatch(/^Balance: /);
    expect(await vendorBalance(owner)).toBe(15_750_000);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ title: "Paid in full: Lotus Convention" });
    expect((await notesFor(owner.userId)).at(-1)).toMatchObject({ title: `#${booking.orderNo} paid in full` });
    expect((await call("POST", `/halls/orders/${booking.id}/pay-balance`, customer.token, { returnTo: BACK })).json().error.code).toBe("ORDER_STATE");

    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement.map((l: { kind: string }) => l.kind)).toEqual(["paid", "paid"]);
    expect(statement[0]).toMatchObject({ module: "halls", amount: 11_812_500, order: { orderNo: booking.orderNo, customer: "Kiran Das" } });
    expect(statement[0].invoice.number).not.toBe(statement[1].invoice.number);

    const done = await call("POST", `/halls/desk/orders/${booking.id}/cancel`, owner.token, { reason: "The hall is flooded after the storm." });
    expect(done.json().data).toMatchObject({ status: "cancelled", refund: { percent: 100, amount: 17_500_500 }, cancelledBy: "venue", refunds: [{ amount: 13_125_000 }, { amount: 4_375_500 }] });
    const credits = (await invoicesOf(booking.id)).filter((d) => d.kind === "credit_note").map((d) => d.totals.total);
    expect(credits.sort((a, b) => a - b)).toEqual([500, 4_375_000, 13_125_000]);
    expect(await vendorBalance(owner)).toBe(0);
  });

  it("takes a part refund out of the balance first, and refunds in full a balance paid after the booking was cancelled", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const customer = await person();
    const gateway = stack.app.payments as FakeGateway;

    const first = await bookPaid(customer, s.hallId, evening(s, 60));
    await pay((await call("POST", `/halls/orders/${first.id}/pay-balance`, customer.token, { returnTo: BACK })).json().data.checkoutUrl);
    await startsIn(first.id, 10 * DAY);
    const half = (await call("POST", `/halls/orders/${first.id}/cancel`, customer.token, {})).json().data;
    expect(half).toMatchObject({ refund: { percent: 50, amount: 3_000_250 }, refunds: [{ amount: 3_000_250 }] });
    expect([...gateway.refunds.values()].at(-1)).toEqual({ orderId: `rxh_${first.id}_b1`, amount: 3_000_250 });

    const second = await bookPaid(customer, s.hallId, evening(s, 61));
    expect((await call("POST", `/halls/orders/${second.id}/pay-balance`, customer.token, { returnTo: BACK })).statusCode).toBe(200);
    expect((await call("POST", `/halls/desk/orders/${second.id}/cancel`, owner.token, { reason: "The hall is closed for repairs." })).json().data.refunds).toEqual([
      expect.objectContaining({ amount: 1_500_500 }),
    ]);
    gateway.markPaid(`rxh_${second.id}_b1`);
    const late = (await call("GET", `/halls/orders/${second.id}`, customer.token)).json().data;
    expect(late).toMatchObject({ status: "cancelled", refunds: [{ amount: 1_500_500 }, { amount: 4_500_000 }] });
    expect(gateway.refunds.get(`rfh_${second.id}_late1`)).toEqual({ orderId: `rxh_${second.id}_b1`, amount: 4_500_000 });
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ title: `#${second.orderNo}: payment refunded` });
    expect((await call("GET", `/halls/orders/${second.id}`, customer.token)).json().data.refunds).toHaveLength(2);
    const lateEntries = await stack.db.ledgerEntries.find({ "source.id": new ObjectId(second.id), txnId: { $in: [`payment:${second.id}:balance`, `refund:${second.id}:late1`] } }).toArray();
    expect(lateEntries.reduce((sum, e) => sum + e.signedPaise, 0)).toBe(0);
    expect(lateEntries.filter((e) => e.accountId === "gateway").map((e) => e.signedPaise).sort((a, b) => a - b)).toEqual([-4_500_000, 4_500_000]);
  });

  it("asks for everything up front when the event is within the balance's due days", async () => {
    const owner = await vendor();
    const s = await setup(owner, { gstin: true });
    const customer = await person();
    const res = await book(customer, s.hallId, { date: day(3), session: "morning", packageId: s.hallOnly });
    expect(res.json().data.booking).toMatchObject({ payment: { advance: 4_000_500, balance: 0, balanceDueAt: null }, payments: [{ kind: "full", amount: 4_000_500 }] });
    await pay(res.json().data.checkoutUrl);
    const id = res.json().data.booking.id as string;
    expect((await call("GET", `/halls/orders/${id}`, customer.token)).json().data).toMatchObject({ payment: { paid: 4_000_500, due: 0 }, canPayBalance: false });
    const [sale, fee] = await invoicesOf(id);
    expect(sale).toMatchObject({ totals: { total: 4_000_000 } });
    expect(sale!.lines.map((l) => [l.code, l.description.startsWith("Advance")])).toEqual([["997212", false]]);
    expect(fee).toMatchObject({ role: "fee", totals: { total: 500 } });
    expect((await call("POST", `/halls/orders/${id}/pay-balance`, customer.token, { returnTo: BACK })).json().error.code).toBe("ORDER_STATE");
    expect(await vendorBalance(owner)).toBe(3_600_000);
  });

  it("reminds the customer of the balance 3 days before it's due and on the day, once each", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const customer = await person();
    const booking = await bookPaid(customer, s.hallId, evening(s, 60));
    expect((await sweep()).json().hallReminders).toBe(0);
    await startsIn(booking.id, 9 * DAY);
    expect((await sweep()).json().hallReminders).toBe(1);
    expect((await sweep()).json().hallReminders).toBe(0);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ title: "Balance due soon: Lotus Convention", type: "hall.updated" });
    await startsIn(booking.id, 7 * DAY - HOUR);
    expect((await sweep()).json().hallReminders).toBe(1);
    expect((await sweep()).json().hallReminders).toBe(0);
    expect((await notesFor(customer.userId)).at(-1)!.title).toBe("Balance due: Lotus Convention");
    expect((await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data.payment).toMatchObject({ due: 4_500_000, overdue: true });
  });

  it("lets the venue cancel for an unpaid balance after its due date, refunding what cancelling that day would", async () => {
    const owner = await vendor();
    const s = await setup(owner, { venue: { balanceDueDays: 10 } });
    const customer = await person();
    const booking = await bookPaid(customer, s.hallId, evening(s, 60));
    expect((await call("POST", `/halls/desk/orders/${booking.id}/cancel-unpaid`, owner.token, {})).json().error.message).toBe("The balance isn't overdue yet.");
    await startsIn(booking.id, 8 * DAY + HOUR);
    expect((await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data).toMatchObject({
      payment: { overdue: true, due: 4_500_000 },
      refundIfCancelled: { percent: 50, amount: 750_250 },
    });
    expect((await call("GET", `/halls/desk/orders/${booking.id}`, owner.token)).json().data).toMatchObject({ canCancelUnpaid: true, canCancel: true });
    const done = await call("POST", `/halls/desk/orders/${booking.id}/cancel-unpaid`, owner.token, {});
    expect(done.json().data).toMatchObject({ status: "cancelled", cancelledBy: "venue", unpaidBalance: true, refund: { percent: 50, amount: 750_250 }, refunds: [{ amount: 750_250 }] });
    expect((await notesFor(customer.userId)).at(-1)!.body).toContain("The balance wasn't paid by its due date.");
    expect(await stack.db.auditLogs.countDocuments({ action: "hall_booking.cancel_unpaid" })).toBe(1);
    expect(await vendorBalance(owner)).toBe(1_350_000 - 675_000);
    expect(await stack.db.hallSlots.countDocuments({})).toBe(0);
  });

  it("refunds a customer by the tiers: in full from 30 days, half from 7 days, nothing after", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const customer = await person();
    const early = await bookPaid(customer, s.hallId, evening(s, 60));
    const middle = await bookPaid(customer, s.hallId, evening(s, 61));
    const late = await bookPaid(customer, s.hallId, evening(s, 62));
    await startsIn(early.id, 40 * DAY);
    await startsIn(middle.id, 10 * DAY);
    await startsIn(late.id, 3 * DAY);

    expect((await call("GET", `/halls/orders/${middle.id}`, customer.token)).json().data.refundIfCancelled).toEqual({ percent: 50, amount: 750_250 });
    const all = (await call("POST", `/halls/orders/${early.id}/cancel`, customer.token, {})).json().data;
    expect(all).toMatchObject({ status: "cancelled", refund: { percent: 100, amount: 1_500_500 }, refunds: [{ amount: 1_500_500 }], cancelledBy: "customer" });
    const half = (await call("POST", `/halls/orders/${middle.id}/cancel`, customer.token, {})).json().data;
    expect(half).toMatchObject({ refund: { percent: 50, amount: 750_250 }, refunds: [{ amount: 750_250 }] });
    const none = (await call("POST", `/halls/orders/${late.id}/cancel`, customer.token, {})).json().data;
    expect(none).toMatchObject({ refund: { percent: 0, amount: 0 }, refunds: [] });
    expect(await stack.db.hallSlots.countDocuments({})).toBe(0);
    expect(await vendorBalance(owner)).toBe(1_350_000 / 2 + 1_350_000);
    expect((await notesFor(owner.userId)).at(-1)!.title).toBe(`#${late.orderNo} cancelled`);

    const started = await bookPaid(customer, s.hallId, evening(s, 63));
    await startsIn(started.id, -MINUTE);
    expect((await call("GET", `/halls/orders/${started.id}`, customer.token)).json().data).toMatchObject({ canCancel: false, refundIfCancelled: null });
    expect((await call("POST", `/halls/orders/${started.id}/cancel`, customer.token, {})).json().error.code).toBe("ORDER_STATE");
  });

  it("lets the venue cancel with a full refund, fee included, issuing credit notes", async () => {
    const owner = await vendor();
    const s = await setup(owner, { gstin: true });
    const customer = await person();
    const booking = await bookPaid(customer, s.hallId, evening(s, 60));
    await startsIn(booking.id, 2 * DAY);
    expect((await call("POST", `/halls/desk/orders/${booking.id}/cancel`, owner.token, { reason: "x" })).statusCode).toBe(400);
    const done = await call("POST", `/halls/desk/orders/${booking.id}/cancel`, owner.token, { reason: "The hall is booked for an election count." });
    expect(done.json().data).toMatchObject({ status: "cancelled", refund: { percent: 100, amount: 1_500_500 }, cancelledBy: "venue" });
    expect((await invoicesOf(booking.id)).filter((d) => d.kind === "credit_note").map((x) => x.totals.total)).toEqual([1_500_000, 500]);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ type: "hall.updated" });
    expect((await notesFor(customer.userId)).at(-1)!.body).toContain("The hall is booked for an election count.");
    expect(await vendorBalance(owner)).toBe(0);
    expect(await stack.db.auditLogs.countDocuments({ action: "hall_booking.cancel" })).toBe(1);
  });

  it("releases the venue's share once the event ends, and lists it on the statement", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const booking = await bookPaid(await person(), s.hallId, evening(s, 60));
    const before = (await call("GET", "/vendor/payments", owner.token)).json().data;
    expect(before.balance).toMatchObject({ available: 0, pending: 1_350_000 });
    expect(before.upcoming).toMatchObject([{ orderId: booking.id, amount: 1_350_000 }]);
    await startsIn(booking.id, -DAY);
    const after = (await call("GET", "/vendor/payments", owner.token)).json().data;
    expect(after.balance).toMatchObject({ available: 1_350_000, pending: 0 });
    const kept = await stack.db.ledgerEntries.findOne({ txnId: `release:${booking.id}`, accountId: "ruxstar", bucket: "withdrawable" });
    expect(kept).toMatchObject({ signedPaise: 150_500, commission: 150_000 });
    expect((await call("POST", `/halls/desk/orders/${booking.id}/cancel`, owner.token, { reason: "Changing my mind." })).json().error.code).toBe("ORDER_STATE");
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement.map((l: { kind: string }) => l.kind)).toEqual(["available", "paid"]);
    expect(statement[0]).toMatchObject({ module: "halls", order: { orderNo: booking.orderNo, label: expect.stringMatching(/^Lotus Convention, Grand Hall: /) } });
    expect((await sweep()).json().hallReleases).toBe(0);
  });

  it("blocks and unblocks a date and session with a note, both halves of a full day or neither", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const block = (date: string, session: string, note?: string) => call("POST", "/halls/desk/block", owner.token, { hallId: s.hallId, date, session, ...(note ? { note } : {}) });
    const unblock = (date: string, session: string) => call("POST", "/halls/desk/unblock", owner.token, { hallId: s.hallId, date, session });

    expect((await block(day(30), "full_day", "Owner's family function")).json().data.done).toBe(2);
    expect(await freeOn(s.hallId, day(30))).toEqual({ morning: false, evening: false, full_day: false });
    expect((await book(await person(), s.hallId, { date: day(30), session: "morning", packageId: s.hallOnly })).json().error.code).toBe("CONFLICT");
    expect((await block(day(30), "evening")).json().error.message).toContain("is blocked already");
    const desk = (await call("GET", `/halls/desk/venues/${s.venueId}/calendar?month=${day(30).slice(0, 7)}`, owner.token)).json().data;
    expect(desk.halls[0].days.find((d: { date: string }) => d.date === day(30))).toMatchObject({
      am: { state: "blocked", session: "full_day", note: "Owner's family function", by: "Asha Rao" },
      pm: { state: "blocked" },
    });

    expect((await unblock(day(30), "evening")).json().data.done).toBe(1);
    expect(await freeOn(s.hallId, day(30))).toEqual({ morning: false, evening: true, full_day: false });
    expect((await unblock(day(30), "full_day")).json().data.done).toBe(1);
    expect((await freeOn(s.hallId, day(30))).full_day).toBe(true);

    await bookPaid(await person(), s.hallId, { date: day(31), session: "morning", packageId: s.hallOnly });
    const clash = await block(day(31), "full_day", "Maintenance");
    expect(clash.json().error).toMatchObject({ code: "CONFLICT" });
    expect(clash.json().error.message).toContain("is booked");
    expect(await stack.db.hallSlots.countDocuments({ status: "blocked" })).toBe(0);
    expect((await block(day(31), "evening", "Booked offline")).json().data.done).toBe(1);
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["hall_date.block", "hall_date.unblock"] } })).toBe(4);
  });

  it("checks team permissions and verification at the desk", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const viewer = await teamMember(owner, s.bizId, ["halls.bookings"]);
    const blocker = await teamMember(owner, s.bizId, ["halls.block"]);
    const visits = await teamMember(owner, s.bizId, ["halls.visits"]);
    const unverified = await teamMember(owner, s.bizId, ["halls.bookings"], false);
    const outsider = await person({ verified: true });
    const booking = await bookPaid(await person(), s.hallId, evening(s, 60));
    const block = { hallId: s.hallId, date: day(61), session: "full_day" };

    expect((await call("GET", "/halls/desk/venues", viewer.token)).json().data).toMatchObject([{ id: s.venueId, owner: false, permissions: ["halls.bookings"], halls: 1 }]);
    expect((await call("GET", "/halls/desk/venues", owner.token)).json().data).toMatchObject([{ id: s.venueId, owner: true }]);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/calendar`, viewer.token)).statusCode).toBe(200);
    expect((await call("GET", `/halls/desk/orders/${booking.id}`, viewer.token)).json().data.customer.phone).toEqual(expect.any(String));
    expect((await call("POST", "/halls/desk/block", viewer.token, block)).statusCode).toBe(403);
    expect((await call("POST", `/halls/desk/orders/${booking.id}/cancel`, viewer.token, { reason: "Not allowed here." })).statusCode).toBe(403);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/visits`, viewer.token)).statusCode).toBe(403);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/calendar`, visits.token)).statusCode).toBe(403);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/visits`, visits.token)).statusCode).toBe(200);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/calendar`, unverified.token)).json().error.code).toBe("KYC_REQUIRED");
    expect((await call("GET", "/halls/desk/venues", unverified.token)).json().data).toEqual([]);
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/calendar`, outsider.token)).statusCode).toBe(404);
    expect((await call("PATCH", `/vendor/halls/halls/${s.hallId}`, viewer.token, { name: "Mine" })).statusCode).toBe(403);
    expect((await call("POST", "/halls/desk/block", blocker.token, block)).json().data.done).toBe(2);
  });

  it("keeps bookings when prices change, and won't drop a session or a hall with bookings to come", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    await bookPaid(await person(), s.hallId, { date: day(20), session: "morning", packageId: s.catering, guests: 250 });
    const refused = await call("PATCH", `/vendor/halls/halls/${s.hallId}`, owner.token, { sessions: SESSIONS.slice(1) });
    expect(refused.json().error).toMatchObject({ code: "CONFLICT" });
    expect(refused.json().error.message).toContain("needs the morning session");
    expect((await call("DELETE", `/vendor/halls/halls/${s.hallId}`, owner.token)).json().error.message).toContain("needs the hall");

    const priced = SESSIONS.map((x) => (x.session === "morning" ? { ...x, price: 4_500_000 } : x));
    const updated = await call("PATCH", `/vendor/halls/halls/${s.hallId}`, owner.token, { name: "Grand Ballroom", sessions: priced });
    expect(updated.json().data).toMatchObject({ priceFrom: 4_500_000, hallList: [{ name: "Grand Ballroom" }] });
    const plates = await call("PATCH", `/vendor/halls/packages/${s.catering}`, owner.token, { platePrice: 70_000 });
    expect(plates.json().data.packages[1]).toMatchObject({ platePrice: 70_000 });
    const saved = (await stack.db.hallBookings.findOne({}))!;
    expect(saved).toMatchObject({ hallName: "Grand Ballroom", price: { hall: 4_000_000, catering: 15_000_000 }, package: { platePrice: 60_000, plates: 250 } });
    expect((await call("DELETE", `/vendor/halls/packages/${s.catering}`, owner.token)).json().data.packages).toHaveLength(1);
    expect((await stack.db.hallBookings.findOne({}))!.package!.name).toBe("Veg feast");
  });

  it("handles site visits: one open request per venue, accepted at another time, declined, or cancelled", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const visitor = await teamMember(owner, s.bizId, ["halls.visits"]);
    const customer = await person();
    const ask = { date: day(5), from: "11:00", to: "12:00", message: "Wedding in March, about 400 guests." };
    expect((await call("POST", `/halls/${s.venueId}/visits`, customer.token, { ...ask, to: "10:00" })).json().error.details[0].path).toBe("body/to");
    expect((await call("POST", `/halls/${s.venueId}/visits`, owner.token, ask)).json().error.message).toBe("This is your own venue.");

    const made = await call("POST", `/halls/${s.venueId}/visits`, customer.token, ask);
    expect(made.statusCode, made.body).toBe(201);
    const visit = made.json().data;
    expect(visit).toMatchObject({ status: "requested", date: day(5), from: "11:00", to: "12:00", canCancel: true, customer: { name: "Kiran Das", phone: expect.any(String) } });
    expect((await call("POST", `/halls/${s.venueId}/visits`, customer.token, { ...ask, date: day(6) })).json().error.code).toBe("CONFLICT");
    expect((await notesFor(visitor.userId)).at(-1)).toMatchObject({ type: "hall.visit", title: "Site visit request: Lotus Convention", link: { screen: "vendor_halls", id: s.venueId } });
    expect((await call("GET", `/halls/desk/venues/${s.venueId}/visits`, owner.token)).json().data).toMatchObject([{ id: visit.id }]);

    const accepted = await call("POST", `/halls/desk/visits/${visit.id}/accept`, visitor.token, { from: "12:00", to: "13:00", note: "Ask for Ramesh at the gate." });
    expect(accepted.json().data).toMatchObject({ status: "accepted", from: "12:00", to: "13:00", asked: { from: "11:00", to: "12:00" }, note: "Ask for Ramesh at the gate." });
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ type: "hall.visit", title: "Site visit accepted: Lotus Convention" });
    expect((await notesFor(customer.userId)).at(-1)!.body).toContain("another time");
    expect((await call("POST", `/halls/${s.venueId}/visits`, customer.token, { ...ask, date: day(6) })).json().error.code).toBe("CONFLICT");
    expect((await call("POST", `/halls/visits/${visit.id}/cancel`, customer.token)).json().data).toMatchObject({ status: "cancelled", canCancel: false });
    expect((await notesFor(visitor.userId)).at(-1)!.title).toBe("Site visit cancelled: Lotus Convention");

    const again = (await call("POST", `/halls/${s.venueId}/visits`, customer.token, { ...ask, date: day(6) })).json().data;
    expect((await call("GET", "/halls/visits", customer.token)).json().data.map((v: { id: string }) => v.id)).toEqual([again.id]);
    expect((await call("GET", "/halls/visits?view=past", customer.token)).json().data.map((v: { id: string }) => v.id)).toEqual([visit.id]);
    expect((await call("POST", `/halls/desk/visits/${again.id}/decline`, owner.token, { note: "No" })).statusCode).toBe(400);
    const declined = await call("POST", `/halls/desk/visits/${again.id}/decline`, owner.token, { note: "We're closed for renovation that week." });
    expect(declined.json().data).toMatchObject({ status: "declined", note: "We're closed for renovation that week.", canCancel: false });
    expect((await notesFor(customer.userId)).at(-1)!.body).toContain("closed for renovation");
    expect((await call("GET", "/halls/visits", customer.token)).json().data).toEqual([]);
    expect((await call("GET", "/halls/visits?view=past", customer.token)).json().data.map((v: { status: string }) => v.status)).toEqual(["declined", "cancelled"]);
    expect((await call("POST", `/halls/visits/${again.id}/cancel`, customer.token)).json().error.code).toBe("ORDER_STATE");
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["hall_visit.accept", "hall_visit.decline"] } })).toBe(2);
  });

  it("opens reviews once the event is over, and shows them on the venue signed out", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const customer = await person();
    const booking = await bookPaid(customer, s.hallId, evening(s, 60));
    expect((await call("PUT", `/halls/orders/${booking.id}/review`, customer.token, { rating: 5 })).statusCode).toBe(409);
    await startsIn(booking.id, -DAY);
    expect((await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data).toMatchObject({ canReview: true, reviewUntil: expect.any(String) });
    expect((await call("PUT", `/halls/orders/${booking.id}/review`, customer.token, { rating: 5, text: "Spotless hall and great food." })).statusCode).toBe(200);
    expect((await anon(`/halls/${s.venueId}/reviews`)).json().data).toMatchObject([{ rating: 5, text: "Spotless hall and great food." }]);
    expect((await call("PUT", `/halls/orders/${booking.id}/review`, (await person()).token, { rating: 1 })).statusCode).toBe(404);
  });

  it("takes a vendor's coupon on a hall booking", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const made = await call("POST", "/vendor/coupons", owner.token, { code: "LOTUS100", kind: "flat", value: 10_000, businessIds: [s.bizId] });
    expect(made.statusCode, made.body).toBe(201);
    expect((await stack.db.coupons.findOne({ code: "LOTUS100" }))!.modules).toEqual(["halls"]);
    const customer = await person();
    const offers = (await call("POST", `/halls/halls/${s.hallId}/offers`, customer.token, { ...evening(s, 40), code: "lotus100" })).json().data;
    expect(offers).toMatchObject({ offers: [{ code: "LOTUS100", discount: 10_000 }], checked: { code: "LOTUS100", discount: 10_000, problem: null } });
    const res = await book(customer, s.hallId, { ...evening(s, 40), coupon: "LOTUS100" });
    expect(res.json().data.booking).toMatchObject({
      price: { items: 6_000_000, discount: 10_000, total: 5_990_500 },
      coupon: { code: "LOTUS100", fundedBy: "vendor" },
      payment: { advance: 1_498_000, balance: 4_492_500 },
    });
    await pay(res.json().data.checkoutUrl);
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(1);
    expect((await stack.db.hallBookings.findOne({}))!.price.commission).toBe(599_000);
  });

  it("lets the console list venues, take one down refunding bookings to come, and set the module's rules, audited", async () => {
    const owner = await vendor();
    const s = await setup(owner);
    const customer = await person();
    const booking = await bookPaid(customer, s.hallId, evening(s, 60));
    const visit = (await call("POST", `/halls/${s.venueId}/visits`, customer.token, { date: day(5), from: "11:00", to: "12:00" })).json().data;
    const viewer = await staffer(["businesses.view"]);
    const manager = await staffer(["businesses.view", "businesses.manage", "modules.view", "modules.manage"]);

    expect((await call("GET", "/ruxstar/halls/venues?status=live", viewer.token)).json().data).toMatchObject([{ id: s.venueId, status: "live", vendorId: owner.userId.toHexString() }]);
    expect((await call("GET", "/ruxstar/halls/venues?status=draft", viewer.token)).json().data).toEqual([]);
    expect((await call("GET", `/ruxstar/halls/venues/${s.venueId}`, viewer.token)).json().data.bookings).toEqual({ upcoming: 1, total: 1, cancelled: 0 });
    expect((await call("POST", `/ruxstar/halls/venues/${s.venueId}/take-down`, viewer.token, { reason: "Unlicensed venue." })).statusCode).toBe(403);
    const down = await call("POST", `/ruxstar/halls/venues/${s.venueId}/take-down`, manager.token, { reason: "The fire licence could not be verified." });
    expect(down.json().data).toMatchObject({ refunded: 1, venue: { status: "removed", removal: { reason: "The fire licence could not be verified." } } });
    expect((await call("GET", `/halls/orders/${booking.id}`, customer.token)).json().data).toMatchObject({
      status: "cancelled",
      cancelledBy: "ruxstar",
      refund: { percent: 100, amount: 1_500_500 },
      venue: { removed: true },
    });
    expect((await stack.db.hallVisits.findOne({ _id: new ObjectId(visit.id) }))!.status).toBe("cancelled");
    expect((await notesFor(owner.userId)).at(-1)!.title).toBe("Ruxstar took down Lotus Convention");
    expect((await anon("/halls")).json().data).toEqual([]);
    expect((await anon(`/halls/${s.venueId}`)).statusCode).toBe(404);
    expect((await call("GET", `/halls/${s.venueId}`, customer.token)).json().data).toMatchObject({ status: "removed", canBook: false, whyNot: "Ruxstar took this venue down." });
    expect(await stack.db.auditLogs.countDocuments({ action: "hall_venue.take_down" })).toBe(1);
    expect(await vendorBalance(owner)).toBe(0);

    const settings = await call("PATCH", "/ruxstar/modules/halls", manager.token, { hallsRules: { advancePercent: 30, holdMinutes: 20 } });
    expect(settings.json().data).toMatchObject({ hallsRules: { advancePercent: 30, holdMinutes: 20, balanceDueDays: 7, refundFullDays: 30 } });
    expect((await call("PATCH", "/ruxstar/modules/halls", manager.token, { hallsRules: { refundHalfDays: 40 } })).json().error.details[0].path).toBe("body/hallsRules/refundHalfDays");
    expect((await call("PATCH", "/ruxstar/modules/halls", manager.token, { hallsRules: { advancePercent: 5 } })).json().error.details[0].path).toBe("body/hallsRules/advancePercent");
    expect((await call("PATCH", "/ruxstar/modules/salon", manager.token, { hallsRules: { holdMinutes: 10 } })).statusCode).toBe(400);
    const modules = (await call("GET", "/ruxstar/modules", manager.token)).json().data as { module: string; hallsRules: object | null }[];
    expect(modules.find((m) => m.module === "salon")!.hallsRules).toBeNull();
    expect(await stack.db.auditLogs.countDocuments({ action: "module_settings.update" })).toBe(1);
    expect((await anon("/halls/rules")).json().data).toMatchObject({ advancePercent: 30, holdMinutes: 20 });
  });

  it("keeps an order paid for after its hold ran out, when what it held is still free", async () => {
    const s = await setup(await vendor());
    const held = (await book(await person(), s.hallId, evening(s, 45))).json().data.booking;
    expect(await paysLate(stack, "halls", held.id)).toEqual({ expired: "cancelled", status: "confirmed", refunds: 0, txns: 1 });
  });
});
