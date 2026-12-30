import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDays, atTime, dayOf } from "../src/modules/coaching/rules.js";
import { changeOf, refundPercent, refundText } from "../src/modules/appointments/rules.js";
import { runsOf, startsIn as startTimes, windowOf } from "../src/modules/appointments/times.js";
import type { ApptModule } from "../src/platform/db.js";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack, paysLate } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>> & { username: string };
const BACK = "https://ruxstar.com/salon";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TELANGANA_GSTIN = "36AABCU9603R1ZM";
const ALL_DAY = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: "00:00", close: "24:00" }));

const day = (n: number) => addDays(dayOf(new Date()), n);
const at = (n: number, clock: string) => atTime(day(n), clock).toISOString();

describe("appointment times and refunds", () => {
  it("works only where the place's and the person's hours overlap, every quarter hour", () => {
    const monday = "2026-11-16";
    const place = [{ day: 1, open: "09:00", close: "20:00" }];
    expect(windowOf(place, [{ day: 1, open: "11:00", close: "22:00" }], monday)).toEqual({ open: 660, close: 1200 });
    expect(windowOf(place, [{ day: 2, open: "11:00", close: "22:00" }], monday)).toBeNull();
    expect(windowOf(place, [{ day: 1, open: "20:00", close: "22:00" }], monday)).toBeNull();
    const starts = startTimes(monday, { open: 1080, close: 1200 }, 45);
    expect(starts.map((s) => s.toISOString())).toEqual(["18:00", "18:15", "18:30", "18:45", "19:00", "19:15"].map((c) => atTime(monday, c).toISOString()));
    const q = (c: string) => ({ startAt: atTime(monday, c), endAt: new Date(atTime(monday, c).getTime() + 15 * MINUTE), note: "Lunch" });
    expect(runsOf([q("13:15"), q("13:00"), q("15:00")], (a, b) => a.note === b.note).map((r) => r.endAt.getTime() - r.startAt.getTime())).toEqual([30 * MINUTE, 15 * MINUTE]);
  });

  it("refunds by the tiers, and says so in a sentence", () => {
    const rule = { fullHours: 4, halfHours: 1, halfPercent: 50 };
    const now = new Date("2026-11-15T10:00:00Z");
    const start = (ms: number) => new Date(now.getTime() + ms);
    expect(refundPercent(rule, start(4 * HOUR), now)).toBe(100);
    expect(refundPercent(rule, start(4 * HOUR - MINUTE), now)).toBe(50);
    expect(refundPercent(rule, start(HOUR - MINUTE), now)).toBe(0);
    expect(refundText(rule, "salon")).toBe("Full refund 4 hours or more before the appointment. 50% back until 1 hour before. No refund after that. If the salon cancels, you get everything back.");
    expect(refundText({ fullHours: 0, halfHours: 0, halfPercent: 50 }, "clinic")).toBe("Full refund until the appointment starts. If the clinic cancels, you get everything back.");
  });
});

describe("salons and clinics", () => {
  let stack: Stack;
  let photo: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#7d2f6a" } }).jpeg().toBuffer();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.apptPlaces.deleteMany({}),
      stack.db.apptServices.deleteMany({}),
      stack.db.apptStaff.deleteMany({}),
      stack.db.apptSlots.deleteMany({}),
      stack.db.apptBookings.deleteMany({}),
      stack.db.apptQueues.deleteMany({}),
      stack.db.apptTokens.deleteMany({}),
      stack.db.coupons.deleteMany({}),
      stack.db.couponRedemptions.deleteMany({}),
      stack.db.employments.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.invoices.deleteMany({}),
      stack.db.reviews.deleteMany({}),
      stack.db.notifications.deleteMany({}),
      stack.db.auditLogs.deleteMany({}),
    ]);
    for (const module of ["salon", "clinic"] as const) {
      await stack.db.moduleSettings.updateOne(
        { module },
        { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 }, $unset: { salonRules: "", clinicRules: "" } },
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

  async function business(owner: User, module: ApptModule, gstin = false) {
    const _id = new ObjectId();
    await stack.db.businesses.insertOne({
      _id,
      ownerId: owner.userId,
      module,
      type: module,
      name: module === "salon" ? "Glow Studio" : "Sunrise Care",
      description: null,
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "2-9", street: "Road 2", area: "Madhapur", pincode: "500081" },
      pod: null,
      gstin: gstin ? { number: TELANGANA_GSTIN, legalName: "Glow Studio LLP", status: "Active" } : null,
      photos: [],
      status: "live",
      open: true,
      publishedAt: new Date(),
      ...stamp(),
    } as never);
    return _id.toHexString();
  }

  const placeBody = (module: ApptModule, extra: object = {}) => ({
    name: module === "salon" ? "Glow Unisex Salon" : "Sunrise Family Clinic",
    description: "Near the metro.",
    venue: { address: "Road 2, Madhapur", city: "Hyderabad", pincode: "500081" },
    amenities: ["parking", "air_conditioning"],
    hours: ALL_DAY,
    ...(module === "salon" ? { audience: "unisex" } : { registration: "TS/HYD/2024/1234" }),
    ...extra,
  });

  interface Setup {
    bizId: string;
    placeId: string;
    staff: { id: string; name: string }[];
    services: { id: string; name: string }[];
  }
  async function setup(owner: User, module: ApptModule = "salon", { gstin = false, staffCount = 1, buffer = 0 } = {}): Promise<Setup> {
    const bizId = await business(owner, module, gstin);
    const created = await call("POST", `/vendor/${module}/businesses/${bizId}/places`, owner.token, placeBody(module, { bufferMinutes: buffer }));
    expect(created.statusCode).toBe(201);
    const placeId = created.json().data.id as string;
    const uploaded = await stack.app.inject({
      method: "POST",
      url: `/v1/vendor/${module}/places/${placeId}/photos`,
      headers: web(owner.token, { "content-type": "image/jpeg" }),
      payload: photo,
    });
    expect(uploaded.statusCode).toBe(200);
    const names = module === "salon" ? ["Meena", "Ravi", "Sana"] : ["Dr. Rao", "Dr. Iyer"];
    for (const name of names.slice(0, staffCount)) {
      expect((await call("POST", `/vendor/${module}/places/${placeId}/staff`, owner.token, { name, title: module === "salon" ? "Senior stylist" : "MBBS, MD", hours: ALL_DAY })).statusCode).toBe(201);
    }
    const services =
      module === "salon"
        ? [
            { name: "Haircut", category: "hair", minutes: 30, price: 50_000 },
            { name: "Beard trim", category: "grooming", minutes: 15, price: 20_000 },
          ]
        : [{ name: "General consultation", category: "general", minutes: 15, price: 40_000 }];
    for (const s of services) expect((await call("POST", `/vendor/${module}/places/${placeId}/services`, owner.token, s)).statusCode).toBe(201);
    const published = await call("POST", `/vendor/${module}/places/${placeId}/publish`, owner.token);
    expect(published.statusCode).toBe(200);
    const view = published.json().data;
    return { bizId, placeId, staff: view.staffList, services: view.serviceList };
  }

  const book = (customer: User, module: ApptModule, placeId: string, body: object) => call("POST", `/${module}/${placeId}/book`, customer.token, { returnTo: BACK, ...body });

  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    const page = await stack.app.inject({ method: "GET", url: url.pathname + url.search });
    expect(page.statusCode).toBe(200);
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status: "confirmed" });
  }
  async function bookPaid(customer: User, module: ApptModule, placeId: string, body: object) {
    const res = await book(customer, module, placeId, body);
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl);
    return res.json().data.booking as { id: string; orderNo: number; staff: { id: string } };
  }

  /** Moves an appointment and its held time so it starts `ms` from now (negative: that long ago). */
  async function startsIn(bookingId: string, ms: number) {
    const _id = new ObjectId(bookingId);
    const b = (await stack.db.apptBookings.findOne({ _id }))!;
    const by = b.startAt.getTime() - (Date.now() + ms);
    const back = (d: Date) => new Date(d.getTime() - by);
    await stack.db.apptBookings.updateOne(
      { _id },
      { $set: { startAt: back(b.startAt), endAt: back(b.endAt), heldUntil: back(b.heldUntil), releaseAt: b.releaseAt ? back(b.releaseAt) : null } },
    );
    for (const s of await stack.db.apptSlots.find({ bookingId: _id }).toArray()) {
      await stack.db.apptSlots.updateOne({ _id: s._id }, { $set: { startAt: back(s.startAt), endAt: back(s.endAt) } });
    }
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
  const times = async (module: ApptModule, placeId: string, services: string[], date: string, extra = "") =>
    (await anon(`/${module}/${placeId}/times?date=${date}&services=${services.join(",")}${extra}`)).json().data;
  const timeAt = async (module: ApptModule, placeId: string, services: string[], date: string, start: string) =>
    (await times(module, placeId, services, date)).times.find((t: { start: string }) => t.start === start);

  it("sets up a salon with stylists and services, says what publishing needs, and lists it signed out", async () => {
    const owner = await vendor();
    const bizId = await business(owner, "salon");
    expect((await call("POST", `/vendor/clinic/businesses/${bizId}/places`, owner.token, placeBody("clinic"))).statusCode).toBe(409);
    expect((await call("POST", `/vendor/salon/businesses/${bizId}/places`, owner.token, placeBody("salon", { registration: "X-123" }))).json().error.details[0].path).toBe("body/registration");
    const created = await call("POST", `/vendor/salon/businesses/${bizId}/places`, owner.token, placeBody("salon"));
    expect(created.json().data).toMatchObject({
      status: "draft",
      module: "salon",
      refunds: { fullHours: 4, halfHours: 1, halfPercent: 50 },
      missing: ["Add at least one photo", "Add a stylist who's taking bookings", "Add a service that's taking bookings"],
    });
    const placeId = created.json().data.id as string;
    expect((await call("POST", `/vendor/salon/places/${placeId}/publish`, owner.token)).json().error.code).toBe("BUSINESS_INCOMPLETE");
    const twice = [...ALL_DAY, { day: 1, open: "10:00", close: "12:00" }];
    expect((await call("PATCH", `/vendor/salon/places/${placeId}`, owner.token, { hours: twice })).json().error.details[0].path).toBe("body/hours");
    expect((await call("PATCH", `/vendor/salon/places/${placeId}`, owner.token, { bufferMinutes: 90 })).json().error.details[0].path).toBe("body/bufferMinutes");
    expect((await call("POST", `/vendor/salon/places/${placeId}/services`, owner.token, { name: "X-ray", category: "dental", minutes: 30, price: 50_000 })).json().error.details[0].path).toBe("body/category");
    expect((await call("POST", `/vendor/salon/places/${placeId}/services`, owner.token, { name: "Odd", category: "hair", minutes: 20, price: 50_000 })).statusCode).toBe(400);
    expect((await anon(`/salon/${placeId}`)).statusCode).toBe(404);
    expect((await call("DELETE", `/vendor/salon/places/${placeId}`, owner.token)).json().data).toEqual({ done: true });

    const { placeId: liveId, services, staff } = await setup(owner, "salon", { staffCount: 2 });
    const list = await anon("/salon?city=hyderabad&category=grooming&audience=women");
    expect(list.headers["cache-control"]).toBe("public, max-age=60");
    expect(list.json().data).toMatchObject([{ id: liveId, module: "salon", priceFrom: 20_000, services: 2, staff: 2, categories: [{ key: "hair" }, { key: "grooming" }], photo: { url: expect.any(String) } }]);
    expect((await anon("/salon?city=pune")).json().data).toEqual([]);
    expect((await anon("/clinic")).json().data).toEqual([]);
    expect((await anon("/salon/categories")).json().data).toContainEqual({ key: "spa", name: "Spa & massage" });
    expect((await anon("/salon/rules")).json().data).toMatchObject({ refundFullHours: 4, holdMinutes: 15, platformFee: 500, commissionBps: 1000 });
    const detail = (await anon(`/salon/${liveId}`)).json().data;
    expect(detail).toMatchObject({ canBook: true, whyNot: null, audience: "unisex", serviceList: [{ name: "Haircut" }, { name: "Beard trim" }], staffList: [{ name: "Meena" }, { name: "Ravi" }] });
    expect(detail.refundRule).toContain("4 hours");

    const both = [services[0]!.id, services[1]!.id];
    const day2 = await times("salon", liveId, both, day(2));
    expect(day2).toMatchObject({ minutes: 45, items: 70_000, open: true, bookable: true, staff: [{ name: "Meena" }, { name: "Ravi" }] });
    expect(day2.times.find((t: { start: string }) => t.start === "10:15")).toMatchObject({ end: "11:00", free: true, staffIds: [staff[0]!.id, staff[1]!.id] });
    expect(day2.times.at(-1)).toMatchObject({ start: "23:15", end: "24:00" });
    expect((await times("salon", liveId, both, day(40))).bookable).toBe(false);
    expect((await anon(`/salon/${liveId}/times?services=nope`)).statusCode).toBe(400);

    await stack.db.moduleSettings.updateOne({ module: "salon" }, { $set: { live: false } });
    forgetModuleState();
    expect((await anon("/salon")).json().data).toEqual([]);
  });

  it("books services back to back with whoever is free, holds the time, issues GST documents and shows it on the board", async () => {
    const owner = await vendor();
    const { placeId, services, staff } = await setup(owner, "salon", { gstin: true, staffCount: 2, buffer: 15 });
    const customer = await person();
    const ids = [services[0]!.id, services[1]!.id];

    expect((await book(customer, "salon", placeId, { serviceIds: ids, startAt: at(2, "10:10") })).json().error.details[0].path).toBe("body/startAt");
    expect((await book(owner, "salon", placeId, { serviceIds: ids, startAt: at(2, "10:00") })).json().error.message).toContain("own salon");
    expect((await book(customer, "salon", placeId, { serviceIds: ids, startAt: at(2, "10:00"), patient: { name: "Kiran", age: 30, gender: "male", forSelf: true } })).json().error.details[0].path).toBe("body/patient");

    const placed = await book(customer, "salon", placeId, { serviceIds: ids, startAt: at(2, "10:00"), note: "Short on the sides" });
    expect(placed.statusCode).toBe(201);
    const { booking, checkoutUrl } = placed.json().data;
    expect(booking).toMatchObject({
      status: "awaiting_payment",
      module: "salon",
      anyStaff: true,
      staff: { id: staff[0]!.id, name: "Meena" },
      minutes: 45,
      startAt: at(2, "10:00"),
      endAt: at(2, "10:45"),
      price: { items: 70_000, platformFee: 500, total: 70_500 },
      payBy: expect.any(String),
    });
    expect(await stack.db.apptSlots.countDocuments({ bookingId: new ObjectId(booking.id), status: "held" })).toBe(4);
    expect((await timeAt("salon", placeId, ids, day(2), "10:00")).staffIds).toEqual([staff[1]!.id]);

    const other = await person({ name: "Ravi Kumar" });
    const second = await book(other, "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "10:30") });
    expect(second.json().data.booking.staff.name).toBe("Ravi");
    const full = await book(await person(), "salon", placeId, { serviceIds: [services[1]!.id], startAt: at(2, "10:45") });
    expect(full.json().error).toMatchObject({ code: "CONFLICT" });
    expect(full.json().error.message).toContain("Everyone is booked");

    await pay(checkoutUrl);
    const view = (await call("GET", `/salon/orders/${booking.id}`, customer.token)).json().data;
    expect(view).toMatchObject({ status: "confirmed", canCancel: true, canReview: false, refundIfCancelled: { percent: 100, amount: 70_500 }, note: "Short on the sides" });
    expect(view.invoices).toHaveLength(2);
    const [sale, fee] = await invoicesOf(booking.id);
    expect(sale).toMatchObject({ kind: "tax_invoice", module: "salon", source: { type: "salon_booking" }, totals: { total: 70_000 } });
    expect(sale!.lines.map((l) => l.code)).toEqual(["999721", "999721"]);
    expect(fee).toMatchObject({ role: "fee", totals: { total: 500 } });
    const ledger = await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray();
    expect(ledger).toMatchObject([{ kind: "payment", bucket: "pending", signedPaise: 63_000, source: { type: "salon_booking" } }]);
    expect((await notesFor(owner.userId)).some((x) => x.title === `New appointment #${booking.orderNo}` && x.type === "appointment.booked")).toBe(true);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ title: "Booked: Glow Unisex Salon", link: { screen: "salon_order", id: booking.id } });

    const board = (await call("GET", `/salon/desk/places/${placeId}/board?date=${day(2)}`, owner.token)).json().data;
    expect(board.staff[0]).toMatchObject({ name: "Meena", window: { open: "00:00", close: "24:00" }, bookings: [{ orderNo: booking.orderNo, customerName: "Kiran Das", customerPhone: expect.any(String), services: ["Haircut", "Beard trim"], heldUntil: at(2, "11:00") }] });
    expect(board.staff[0].bookings[0].payBy).toBeNull();
    expect(board.staff[1].bookings).toMatchObject([{ status: "awaiting_payment", customerPhone: null, payBy: second.json().data.booking.payBy }]);
    expect(board.totals).toMatchObject({ booked: 1 });
    expect((await call("GET", "/salon/orders", customer.token)).json().data).toHaveLength(1);
    expect((await call("GET", "/clinic/orders", customer.token)).json().data).toHaveLength(0);
    expect((await call("GET", `/salon/desk/places/${placeId}/bookings`, owner.token)).json().data).toMatchObject([{ id: booking.id, customer: { name: "Kiran Das" }, vendorShare: 63_000 }]);
  });

  it("never gives one person's time to two appointments at once", async () => {
    const owner = await vendor();
    const { placeId, services, staff } = await setup(owner, "salon", { staffCount: 2 });
    const customers = await Promise.all([1, 2, 3, 4, 5, 6].map(() => person()));
    const one = await Promise.all(customers.map((c) => book(c, "salon", placeId, { serviceIds: [services[0]!.id], staffId: staff[0]!.id, startAt: at(3, "19:00") })));
    expect(one.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409, 409]);
    const anyone = await Promise.all(customers.map((c) => book(c, "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(3, "17:00") })));
    expect(anyone.map((r) => r.statusCode).sort()).toEqual([201, 201, 409, 409, 409, 409]);
    expect(await stack.db.apptBookings.countDocuments({})).toBe(3);
  });

  it("sees as many customers at once as the person has seats, and blocks or takes away seats safely", async () => {
    const owner = await vendor();
    const { placeId, services, staff } = await setup(owner);
    const meena = staff[0]!.id;
    const ids = [services[0]!.id];
    const seats = (n: number) => call("PATCH", `/vendor/salon/staff/${meena}`, owner.token, { seats: n });
    expect((await call("POST", "/salon/desk/time/block", owner.token, { staffId: meena, startAt: at(3, "08:00"), endAt: at(3, "08:30") })).json().data.done).toBe(2);
    expect((await seats(4)).json().data.staffList[0].seats).toBe(4);
    // Time blocked before the change stays blocked for every seat.
    expect((await timeAt("salon", placeId, ids, day(3), "08:00")).free).toBe(false);

    const customers = await Promise.all([1, 2, 3, 4, 5, 6].map(() => person()));
    const all = await Promise.all(customers.map((c) => book(c, "salon", placeId, { serviceIds: ids, startAt: at(3, "10:00") })));
    expect(all.map((r) => r.statusCode).sort()).toEqual([201, 201, 201, 201, 409, 409]);
    expect((await timeAt("salon", placeId, ids, day(3), "10:15")).free).toBe(false);
    expect((await timeAt("salon", placeId, ids, day(3), "10:30")).free).toBe(true);
    const board = (await call("GET", `/salon/desk/places/${placeId}/board?date=${day(3)}`, owner.token)).json().data;
    expect(board.staff[0].seats).toBe(4);
    expect(board.staff[0].bookings.map((b: { seat: number }) => b.seat).sort()).toEqual([1, 2, 3, 4]);
    expect(board.totals.blockedMinutes).toBe(30);

    expect((await call("POST", "/salon/desk/time/block", owner.token, { staffId: meena, startAt: at(3, "10:00"), endAt: at(3, "11:00") })).json().error.code).toBe("CONFLICT");
    expect((await seats(2)).json().error.message).toContain("more than 2 customers booked");
    expect((await stack.db.apptStaff.findOne({}))!.seats).toBe(4);
    expect((await call("POST", "/salon/desk/time/unblock", owner.token, { staffId: meena, startAt: at(3, "08:00"), endAt: at(3, "08:30") })).json().data.done).toBe(2);
    expect(await stack.db.apptSlots.countDocuments({ status: "blocked" })).toBe(0);
  });

  it("lets a customer change the time once, up to the place's cutoff, without moving money", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner);
    const customer = await person();
    const ids = [services[0]!.id];
    const move = (id: string, startAt: string) => call("POST", `/salon/orders/${id}/move`, customer.token, { startAt });
    const view = async (id: string) => (await call("GET", `/salon/orders/${id}`, customer.token)).json().data;

    const off = await bookPaid(customer, "salon", placeId, { serviceIds: ids, startAt: at(4, "07:00") });
    expect((await view(off.id)).change).toMatchObject({ allowed: false, note: "This salon doesn't allow time changes." });
    expect((await move(off.id, at(4, "09:00"))).statusCode).toBe(409);

    expect((await call("PATCH", `/vendor/salon/places/${placeId}`, owner.token, { changeHours: 12 })).json().data).toMatchObject({ changeHours: 12, changeRule: "You can change the time once, up to 12 hours before the appointment." });
    // The rule is the one it was booked under.
    expect((await view(off.id)).change.allowed).toBe(false);
    const mine = await bookPaid(customer, "salon", placeId, { serviceIds: ids, startAt: at(3, "10:00") });
    await bookPaid(await person(), "salon", placeId, { serviceIds: ids, startAt: at(3, "12:00") });
    const ledger = await stack.db.ledgerEntries.countDocuments({});

    const taken = await move(mine.id, at(3, "11:45"));
    expect(taken.json().error).toMatchObject({ code: "CONFLICT" });
    expect(await view(mine.id)).toMatchObject({ startAt: at(3, "10:00"), change: { allowed: true, used: false } });
    const open = (await call("GET", `/salon/orders/${mine.id}/times?date=${day(3)}`, customer.token)).json().data;
    const at1 = (start: string) => open.times.find((t: { start: string }) => t.start === start);
    // Its own time doesn't stand in its way.
    expect(at1("10:15").free).toBe(true);
    expect(at1("10:00")).toBeUndefined();
    expect(at1("11:45").free).toBe(false);

    const both = await Promise.all([move(mine.id, at(3, "10:15")), move(mine.id, at(3, "15:00"))]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const after = await view(mine.id);
    expect(after).toMatchObject({ status: "confirmed", movedFrom: at(3, "10:00"), change: { allowed: false, used: true }, price: { total: 50_500 } });
    expect((await stack.db.apptSlots.find({ bookingId: new ObjectId(mine.id) }).sort({ startAt: 1 }).toArray()).map((s) => s.startAt.toISOString())[0]).toBe(after.startAt);
    expect(await stack.db.apptSlots.countDocuments({ bookingId: new ObjectId(mine.id), status: "booked" })).toBe(2);
    expect((await stack.db.apptBookings.findOne({ _id: new ObjectId(mine.id) }))!.releaseAt!.toISOString()).toBe(after.endAt);
    expect((await move(mine.id, at(5, "10:00"))).json().error.message).toBe("You've used your one time change.");
    expect(await stack.db.ledgerEntries.countDocuments({})).toBe(ledger);
    expect((await notesFor(owner.userId)).at(-1)!.title).toContain("time changed");

    const late = await bookPaid(customer, "salon", placeId, { serviceIds: ids, startAt: at(4, "18:00") });
    await startsIn(late.id, 12 * HOUR - MINUTE);
    expect((await move(late.id, at(5, "10:00"))).json().error.message).toBe("Changes closed 12 hours before the appointment.");
    const base = { module: "salon" as const, status: "confirmed" as const, startAt: new Date(24 * HOUR) };
    for (const hours of [12, 24] as const) {
      const cutoff = 24 * HOUR - hours * HOUR;
      expect(changeOf({ ...base, changeHours: hours }, new Date(cutoff)).allowed).toBe(true);
      expect(changeOf({ ...base, changeHours: hours }, new Date(cutoff + MINUTE)).allowed).toBe(false);
    }
  });

  it("gives held time back once the hold runs out, on the next booking or the sweep", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner);
    const ids = [services[0]!.id];
    const held = (await book(await person(), "salon", placeId, { serviceIds: ids, startAt: at(2, "09:00") })).json().data.booking;
    const expire = async (id: string) => {
      const past = new Date(Date.now() - MINUTE);
      await stack.db.apptBookings.updateOne({ _id: new ObjectId(id) }, { $set: { holdUntil: past } });
      await stack.db.apptSlots.updateMany({ bookingId: new ObjectId(id) }, { $set: { holdUntil: past } });
    };
    await expire(held.id);
    expect((await timeAt("salon", placeId, ids, day(2), "09:00")).free).toBe(true);
    expect((await book(await person(), "salon", placeId, { serviceIds: ids, startAt: at(2, "09:00") })).statusCode).toBe(201);
    expect((await stack.db.apptBookings.findOne({ _id: new ObjectId(held.id) }))!.status).toBe("cancelled");

    const another = (await book(await person(), "salon", placeId, { serviceIds: ids, startAt: at(2, "15:00") })).json().data.booking;
    await expire(another.id);
    expect((await sweep()).json().apptHolds).toBe(1);
    expect(await stack.db.apptSlots.countDocuments({ bookingId: new ObjectId(another.id) })).toBe(0);
  });

  it("refunds a customer by the tiers: in full from 4 hours, half from 1 hour, nothing after", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner);
    const customer = await person();
    const body = (clock: string) => ({ serviceIds: [services[0]!.id], startAt: at(2, clock) });
    const early = await bookPaid(customer, "salon", placeId, body("10:00"));
    const middle = await bookPaid(customer, "salon", placeId, body("11:00"));
    const late = await bookPaid(customer, "salon", placeId, body("12:00"));
    await startsIn(early.id, 5 * HOUR);
    await startsIn(middle.id, 2 * HOUR);
    await startsIn(late.id, 30 * MINUTE);

    expect((await call("GET", `/salon/orders/${middle.id}`, customer.token)).json().data.refundIfCancelled).toEqual({ percent: 50, amount: 25_250 });
    const all = (await call("POST", `/salon/orders/${early.id}/cancel`, customer.token, {})).json().data;
    expect(all).toMatchObject({ status: "cancelled", refund: { percent: 100, amount: 50_500 }, refunds: [{ amount: 50_500 }], cancelledBy: "customer" });
    const half = (await call("POST", `/salon/orders/${middle.id}/cancel`, customer.token, {})).json().data;
    expect(half).toMatchObject({ refund: { percent: 50, amount: 25_250 }, refunds: [{ amount: 25_250 }] });
    const none = (await call("POST", `/salon/orders/${late.id}/cancel`, customer.token, {})).json().data;
    expect(none).toMatchObject({ refund: { percent: 0, amount: 0 }, refunds: [] });
    expect(await stack.db.apptSlots.countDocuments({})).toBe(0);
    const balance = (await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray()).reduce((s, e) => s + e.signedPaise, 0);
    expect(balance).toBe(45_000 / 2 + 45_000);

    const started = await bookPaid(customer, "salon", placeId, body("13:00"));
    await startsIn(started.id, -MINUTE);
    expect((await call("GET", `/salon/orders/${started.id}`, customer.token)).json().data).toMatchObject({ canCancel: false, refundIfCancelled: null });
    expect((await call("POST", `/salon/orders/${started.id}/cancel`, customer.token, {})).json().error.code).toBe("ORDER_STATE");
  });

  it("lets the place cancel with a full refund, fee included, issuing credit notes", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner, "salon", { gstin: true });
    const customer = await person();
    const booking = await bookPaid(customer, "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "18:00") });
    await startsIn(booking.id, 30 * MINUTE);
    expect((await call("POST", `/salon/desk/orders/${booking.id}/cancel`, owner.token, { reason: "x" })).statusCode).toBe(400);
    const done = await call("POST", `/salon/desk/orders/${booking.id}/cancel`, owner.token, { reason: "The stylist is unwell today." });
    expect(done.json().data).toMatchObject({ status: "cancelled", refund: { percent: 100, amount: 50_500 }, cancelledBy: "place" });
    expect((await invoicesOf(booking.id)).filter((d) => d.kind === "credit_note").map((x) => x.totals.total)).toEqual([50_000, 500]);
    expect((await notesFor(customer.userId)).at(-1)).toMatchObject({ type: "appointment.updated" });
    expect((await notesFor(customer.userId)).at(-1)!.body).toContain("The stylist is unwell today.");
    const ledger = await stack.db.ledgerEntries.find({ accountId: `vendor:${owner.userId.toHexString()}` }).toArray();
    expect(ledger.reduce((s, e) => s + e.signedPaise, 0)).toBe(0);
    expect(await stack.db.auditLogs.countDocuments({ action: "appt_booking.cancel" })).toBe(1);
  });

  it("blocks and unblocks someone's time with a note, all or none", async () => {
    const owner = await vendor();
    const { placeId, services, staff } = await setup(owner);
    const meena = staff[0]!.id;
    const ids = [services[0]!.id];
    await bookPaid(await person(), "salon", placeId, { serviceIds: ids, startAt: at(2, "13:00") });
    const clash = await call("POST", "/salon/desk/time/block", owner.token, { staffId: meena, startAt: at(2, "12:00"), endAt: at(2, "14:00"), note: "Lunch" });
    expect(clash.json().error).toMatchObject({ code: "CONFLICT" });
    expect(clash.json().error.message).toContain("is booked");
    expect(await stack.db.apptSlots.countDocuments({ status: "blocked" })).toBe(0);
    expect((await call("POST", "/salon/desk/time/block", owner.token, { staffId: meena, startAt: at(2, "12:05"), endAt: at(2, "13:00") })).statusCode).toBe(422);

    expect((await call("POST", "/salon/desk/time/block", owner.token, { staffId: meena, startAt: at(2, "12:00"), endAt: at(2, "13:00"), note: "Lunch" })).json().data.done).toBe(4);
    expect((await timeAt("salon", placeId, ids, day(2), "12:00")).free).toBe(false);
    expect((await book(await person(), "salon", placeId, { serviceIds: ids, startAt: at(2, "12:30") })).json().error.code).toBe("CONFLICT");
    const board = (await call("GET", `/salon/desk/places/${placeId}/board?date=${day(2)}`, owner.token)).json().data;
    expect(board.staff[0].blocks).toEqual([{ startAt: at(2, "12:00"), endAt: at(2, "13:00"), note: "Lunch", by: "Asha Rao" }]);
    expect(board.totals).toMatchObject({ booked: 1, blockedMinutes: 60 });

    expect((await call("POST", "/salon/desk/time/unblock", owner.token, { staffId: meena, startAt: at(2, "12:30"), endAt: at(2, "13:30") })).json().data.done).toBe(2);
    expect((await timeAt("salon", placeId, ids, day(2), "12:30")).free).toBe(true);
    expect(await stack.db.auditLogs.countDocuments({ action: { $in: ["appt_time.block", "appt_time.unblock"] } })).toBe(2);
  });

  it("marks arrivals and no-shows only around the appointment", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner);
    const customer = await person();
    const booking = await bookPaid(customer, "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "06:00") });
    const arrive = (status: string) => call("POST", `/salon/desk/orders/${booking.id}/arrival`, owner.token, { status });
    expect((await arrive("arrived")).json().error.message).toBe("Mark arrivals from 30 minutes before the appointment.");
    await startsIn(booking.id, 20 * MINUTE);
    expect((await arrive("no_show")).json().error.message).toBe("Mark a no-show once the appointment has started.");
    expect((await arrive("arrived")).json().data.arrival).toBe("arrived");
    await startsIn(booking.id, -10 * MINUTE);
    expect((await arrive("no_show")).json().data.arrival).toBe("no_show");
    expect((await call("GET", `/salon/orders/${booking.id}`, customer.token)).json().data).toMatchObject({ arrival: "no_show", canReview: false });
    await startsIn(booking.id, -26 * HOUR);
    expect((await arrive("arrived")).json().error.message).toBe("Arrivals can be marked until a day after the appointment.");
  });

  it("releases the place's share once the appointment ends, and lists it on the statement", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner);
    const booking = await bookPaid(await person(), "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "08:00") });
    const before = (await call("GET", "/vendor/payments", owner.token)).json().data;
    expect(before.balance).toMatchObject({ available: 0, pending: 45_000 });
    expect(before.upcoming).toMatchObject([{ orderId: booking.id, amount: 45_000 }]);
    await startsIn(booking.id, -2 * HOUR);
    const after = (await call("GET", "/vendor/payments", owner.token)).json().data;
    expect(after.balance).toMatchObject({ available: 45_000, pending: 0 });
    expect((await call("POST", `/salon/desk/orders/${booking.id}/cancel`, owner.token, { reason: "Changing my mind." })).json().error.code).toBe("ORDER_STATE");
    const statement = (await call("GET", "/vendor/payments/statement", owner.token)).json().data;
    expect(statement.map((l: { kind: string }) => l.kind)).toEqual(["available", "paid"]);
    expect(statement[0]).toMatchObject({ module: "salon", order: { orderNo: booking.orderNo, label: "Glow Unisex Salon: Haircut with Meena" } });
    expect((await sweep()).json().apptReleases).toBe(0);
  });

  it("runs a same-day token queue: one number each, walk-ins, urgent first, turn alerts, and names only at the desk", async () => {
    const owner = await vendor();
    const { bizId, placeId, staff } = await setup(owner, "clinic");
    const staffId = staff[0]!.id;
    const [a, b, c] = [await person({ name: "Anil Kumar" }), await person({ name: "Bina Shah" }), await person({ name: "Chitra Sen" })];
    const take = (who: User) => call("POST", `/clinic/${placeId}/tokens`, who.token, { staffId });
    const next = (current: string | null, who = owner) => call("POST", "/clinic/desk/queue/next", who.token, { staffId, current });
    const act = (id: string, action: string) => call("POST", `/clinic/desk/tokens/${id}`, owner.token, { action });

    expect((await take(a)).json().error.message).toBe("Tokens are given at the desk.");
    const rules = await call("PUT", `/clinic/desk/places/${placeId}/queue`, owner.token, { online: true, perDay: 3, minutes: 10 });
    expect(rules.statusCode, rules.body).toBe(200);
    expect((await take(owner)).statusCode).toBe(403);

    const results = await Promise.all([take(a), take(b), take(a)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 409]);
    const mine = async (who: User) => (await call("GET", "/clinic/tokens", who.token)).json().data[0];
    expect([(await mine(a)).number, (await mine(b)).number].sort()).toEqual([1, 2]);
    const [first, second] = (await mine(a)).number === 1 ? [a, b] : [b, a];

    const walkIn = await call("POST", "/clinic/desk/queue/walk-in", owner.token, { staffId, name: "Dev Walker", phone: "9876500001" });
    expect(walkIn.json().data).toMatchObject({ number: 3, online: false, status: "waiting" });
    expect((await take(c)).json().data).toMatchObject({ number: 4, ahead: 3, waitMinutes: 30 });
    expect((await take(await person())).json().error.message).toContain("online tokens are finished");

    const seen = await anon(`/clinic/${placeId}/queue`);
    expect(seen.json().data.queues[0]).toMatchObject({ current: null, waiting: 4, waitMinutes: 40, canTake: false });
    for (const secret of ["Anil", "Dev", "9876500001"]) expect(seen.body).not.toContain(secret);

    // Two people press Next together: the queue moves once.
    const pressed = await Promise.all([next(null), next(null)]);
    expect(pressed.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await mine(first)).toMatchObject({ status: "called", ahead: 0 });
    expect(await mine(second)).toMatchObject({ status: "waiting", ahead: 1 });
    expect((await notesFor(first.userId)).map((n) => n.title)).toContain("Token 1: it's your turn");
    expect((await notesFor(second.userId)).filter((n) => n.title === "Token 2: your turn is near")).toHaveLength(1);
    expect((await call("POST", `/clinic/tokens/${(await mine(first)).id}/cancel`, first.token)).statusCode).toBe(409);

    // An urgent walk-in goes first; a skipped token comes back in its place.
    await call("POST", "/clinic/desk/queue/walk-in", owner.token, { staffId, name: "Esha Urgent", urgent: true });
    const skipped = (await mine(second)).id;
    expect((await act(skipped, "skip")).statusCode).toBe(200);
    const after = (await next((await mine(first)).id)).json().data.queues[0];
    expect(after.current).toBe(5);
    expect(after.tokens.map((t: { number: number }) => t.number)).toEqual([5, 3, 4, 2, 1]);
    expect(await mine(first)).toBeUndefined();
    const back = (await act(skipped, "recall")).json().data.queues[0];
    expect(back.tokens.map((t: { number: number }) => t.number)).toEqual([5, 2, 3, 4, 1]);
    expect((await act(skipped, "done")).statusCode).toBe(409);

    const paused = await call("PUT", "/clinic/desk/queue/pause", owner.token, { staffId, paused: "Back at 5 pm" });
    expect(paused.json().data.queues[0].paused).toBe("Back at 5 pm");
    expect(await mine(c)).toMatchObject({ paused: "Back at 5 pm" });
    expect((await call("POST", `/clinic/tokens/${(await mine(c)).id}/cancel`, c.token)).json().data.status).toBe("cancelled");

    const viewer = await teamMember(owner, bizId, ["clinic.bookings"]);
    expect((await call("GET", `/clinic/desk/places/${placeId}/queue`, viewer.token)).statusCode).toBe(200);
    expect((await next(null, viewer)).statusCode).toBe(403);
    expect((await call("GET", `/clinic/desk/places/${placeId}/queue`, c.token)).statusCode).toBe(404);
    expect(await stack.db.ledgerEntries.countDocuments({})).toBe(0);
  });

  it("checks team permissions and verification at the desk", async () => {
    const owner = await vendor();
    const { bizId, placeId, services, staff } = await setup(owner);
    const viewer = await teamMember(owner, bizId, ["salon.bookings"]);
    const blocker = await teamMember(owner, bizId, ["salon.block"]);
    const unverified = await teamMember(owner, bizId, ["salon.bookings"], false);
    const outsider = await person({ verified: true });
    const booking = await bookPaid(await person(), "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "17:00") });
    const block = { staffId: staff[0]!.id, startAt: at(2, "16:00"), endAt: at(2, "16:30") };

    expect((await call("GET", "/salon/desk/places", viewer.token)).json().data).toMatchObject([{ id: placeId, owner: false, permissions: ["salon.bookings"], staff: 1 }]);
    expect((await call("GET", "/salon/desk/places", owner.token)).json().data).toMatchObject([{ id: placeId, owner: true }]);
    expect((await call("GET", "/clinic/desk/places", owner.token)).json().data).toEqual([]);
    expect((await call("GET", `/salon/desk/places/${placeId}/board`, viewer.token)).statusCode).toBe(200);
    expect((await call("GET", `/salon/desk/orders/${booking.id}`, viewer.token)).json().data.customer.phone).toEqual(expect.any(String));
    expect((await call("POST", "/salon/desk/time/block", viewer.token, block)).statusCode).toBe(403);
    expect((await call("POST", `/salon/desk/orders/${booking.id}/cancel`, viewer.token, { reason: "Not allowed here." })).statusCode).toBe(403);
    expect((await call("GET", `/salon/desk/places/${placeId}/board`, unverified.token)).json().error.code).toBe("KYC_REQUIRED");
    expect((await call("GET", "/salon/desk/places", unverified.token)).json().data).toEqual([]);
    expect((await call("GET", `/salon/desk/places/${placeId}/board`, outsider.token)).statusCode).toBe(404);
    expect((await call("GET", `/clinic/desk/places/${placeId}/board`, owner.token)).statusCode).toBe(404);
    expect((await call("PATCH", `/vendor/salon/staff/${staff[0]!.id}`, viewer.token, { name: "Mine" })).statusCode).toBe(403);
    expect((await call("POST", "/salon/desk/time/block", blocker.token, block)).json().data.done).toBe(2);
  });

  it("keeps appointments when hours change, and won't remove someone with appointments to come", async () => {
    const owner = await vendor();
    const { placeId, services, staff } = await setup(owner);
    const meena = staff[0]!.id;
    await bookPaid(await person(), "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "05:00") });
    const later = ALL_DAY.map((h) => ({ ...h, open: "09:00" }));
    const refused = await call("PATCH", `/vendor/salon/staff/${meena}`, owner.token, { hours: later });
    expect(refused.json().error).toMatchObject({ code: "CONFLICT" });
    expect(refused.json().error.message).toContain("wouldn't fit the new hours");
    expect((await call("PATCH", `/vendor/salon/places/${placeId}`, owner.token, { hours: later })).json().error.code).toBe("CONFLICT");
    expect((await call("PATCH", `/vendor/salon/staff/${meena}`, owner.token, { name: "Meena K", status: "paused" })).json().data.staffList[0]).toMatchObject({ name: "Meena K", status: "paused" });
    expect((await stack.db.apptBookings.findOne({}))!.staffName).toBe("Meena K");
    expect((await book(await person(), "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "09:00") })).json().error.message).toContain("No one stylist");
    expect((await call("DELETE", `/vendor/salon/staff/${meena}`, owner.token)).json().error.message).toBe("Meena K has an appointment still to come. Cancel it first.");

    const updated = await call("PATCH", `/vendor/salon/services/${services[0]!.id}`, owner.token, { price: 60_000 });
    expect(updated.json().data).toMatchObject({ priceFrom: 20_000 });
    expect(updated.json().data.serviceList[0].price).toBe(60_000);
    expect((await stack.db.apptBookings.findOne({}))!.services[0]!.price).toBe(50_000);
    expect((await call("DELETE", `/vendor/salon/services/${services[1]!.id}`, owner.token)).json().data).toMatchObject({ priceFrom: 60_000, categories: [{ key: "hair" }] });
  });

  it("opens reviews once the appointment is over, and shows them on the place signed out", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner);
    const customer = await person();
    const booking = await bookPaid(customer, "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "07:00") });
    expect((await call("PUT", `/salon/orders/${booking.id}/review`, customer.token, { rating: 5 })).statusCode).toBe(409);
    await startsIn(booking.id, -2 * HOUR);
    expect((await call("GET", `/salon/orders/${booking.id}`, customer.token)).json().data).toMatchObject({ canReview: true, reviewUntil: expect.any(String) });
    expect((await call("PUT", `/salon/orders/${booking.id}/review`, customer.token, { rating: 5, text: "Lovely haircut, on time." })).statusCode).toBe(200);
    const reviews = await anon(`/salon/${placeId}/reviews`);
    expect(reviews.json().data).toMatchObject([{ rating: 5, text: "Lovely haircut, on time." }]);
    expect((await call("PUT", `/salon/orders/${booking.id}/review`, (await person()).token, { rating: 1 })).statusCode).toBe(404);
    expect((await call("PUT", `/clinic/orders/${booking.id}/review`, customer.token, { rating: 1 })).statusCode).toBe(404);
  });

  it("takes a vendor's coupon on a salon", async () => {
    const owner = await vendor();
    const { bizId, placeId, services } = await setup(owner);
    const made = await call("POST", "/vendor/coupons", owner.token, { code: "GLOW100", kind: "flat", value: 10_000, businessIds: [bizId] });
    expect(made.statusCode).toBe(201);
    expect((await stack.db.coupons.findOne({ code: "GLOW100" }))!.modules).toEqual(["salon"]);
    const customer = await person();
    const ids = [services[0]!.id];
    const offers = (await call("POST", `/salon/${placeId}/offers`, customer.token, { serviceIds: ids, code: "glow100" })).json().data;
    expect(offers).toMatchObject({ offers: [{ code: "GLOW100", discount: 10_000 }], checked: { code: "GLOW100", discount: 10_000, problem: null } });
    const res = await book(customer, "salon", placeId, { serviceIds: ids, startAt: at(2, "10:00"), coupon: "GLOW100" });
    expect(res.json().data.booking).toMatchObject({ price: { items: 50_000, discount: 10_000, total: 40_500 }, coupon: { code: "GLOW100", fundedBy: "vendor" } });
    await pay(res.json().data.checkoutUrl);
    expect(await stack.db.couponRedemptions.countDocuments({})).toBe(1);
    expect((await stack.db.apptBookings.findOne({}))!.price.commission).toBe(4_000);
  });

  it("books a clinic consultation for a patient, without GST, and keeps patient details to the clinic", async () => {
    const owner = await vendor();
    const bizId = await business(owner, "clinic");
    const draft = (await call("POST", `/vendor/clinic/businesses/${bizId}/places`, owner.token, placeBody("clinic", { registration: null }))).json().data;
    expect(draft.missing).toContain("Add the clinic's registration number");
    expect((await call("POST", `/vendor/clinic/businesses/${bizId}/places`, owner.token, placeBody("clinic", { audience: "women" }))).json().error.details[0].path).toBe("body/audience");

    const { placeId, services, staff } = await setup(owner, "clinic", { gstin: true, staffCount: 2 });
    expect((await anon("/clinic?category=general")).json().data).toMatchObject([{ id: placeId, module: "clinic", staff: 2, audience: null }]);
    expect((await anon("/clinic/rules")).json().data).toMatchObject({ refundFullHours: 2, refundHalfHours: 0, maxServicesPerBooking: 2 });
    const customer = await person();
    const ids = [services[0]!.id];
    expect((await book(customer, "clinic", placeId, { serviceIds: ids, startAt: at(2, "10:00") })).json().error.details[0].path).toBe("body/patient");
    const patient = { name: "Lakshmi Das", age: 62, gender: "female", forSelf: false, reason: "Knee pain for two weeks" };
    const res = await book(customer, "clinic", placeId, { serviceIds: ids, staffId: staff[1]!.id, startAt: at(2, "10:00"), patient });
    expect(res.json().data.booking).toMatchObject({ module: "clinic", anyStaff: false, staff: { name: "Dr. Iyer", title: "MBBS, MD" }, patient, price: { total: 40_500 } });
    expect(res.json().data.booking.orderNo).toBeGreaterThanOrEqual(30_000_000);
    await pay(res.json().data.checkoutUrl);
    const id = res.json().data.booking.id as string;
    const [sale] = await invoicesOf(id);
    expect(sale).toMatchObject({ kind: "bill_of_supply", module: "clinic", source: { type: "clinic_booking" }, totals: { total: 40_000 } });
    expect((await notesFor(owner.userId)).at(-1)).toMatchObject({ body: expect.stringContaining("Kiran Das for Lakshmi Das"), link: { screen: "vendor_clinic", id: placeId } });
    const board = (await call("GET", `/clinic/desk/places/${placeId}/board?date=${day(2)}`, owner.token)).json().data;
    expect(board.staff[1].bookings[0].patient).toEqual({ name: "Lakshmi Das", age: 62, gender: "female" });
    expect((await call("GET", `/salon/orders/${id}`, customer.token)).statusCode).toBe(404);
  });

  it("lists hospitals apart from every other clinic, and both when nothing is asked", async () => {
    const clinic = await setup(await vendor(), "clinic");
    const lab = await setup(await vendor(), "clinic");
    const hospital = await setup(await vendor(), "clinic");
    await stack.db.businesses.updateOne({ _id: new ObjectId(lab.bizId) }, { $set: { type: "diagnostic" } });
    await stack.db.businesses.updateOne({ _id: new ObjectId(hospital.bizId) }, { $set: { type: "hospital" } });
    const ids = async (query: string) => ((await anon(`/clinic${query}`)).json().data as { id: string }[]).map((p) => p.id).sort();
    expect(await ids("?kind=hospital")).toEqual([hospital.placeId]);
    expect(await ids("?kind=clinic")).toEqual([clinic.placeId, lab.placeId].sort());
    expect(await ids("")).toEqual([clinic.placeId, lab.placeId, hospital.placeId].sort());
    expect(await ids("?kind=hospital&city=pune")).toEqual([]);
    expect((await anon("/clinic?kind=spa")).statusCode).toBe(400);

    const salon = await setup(await vendor(), "salon");
    expect((await anon("/salon?kind=hospital")).json().data).toMatchObject([{ id: salon.placeId }]);
  });

  it("lets the console list places, take one down refunding appointments to come, and set each module's rules, audited", async () => {
    const owner = await vendor();
    const { placeId, services } = await setup(owner, "clinic");
    const customer = await person();
    const patient = { name: "Kiran Das", age: 30, gender: "male", forSelf: true };
    const booking = await bookPaid(customer, "clinic", placeId, { serviceIds: [services[0]!.id], startAt: at(2, "10:00"), patient });
    const viewer = await staffer(["businesses.view"]);
    const manager = await staffer(["businesses.view", "businesses.manage", "modules.view", "modules.manage"]);

    expect((await call("GET", "/ruxstar/clinic/places?status=live", viewer.token)).json().data).toMatchObject([{ id: placeId, status: "live", vendorId: owner.userId.toHexString() }]);
    expect((await call("GET", "/ruxstar/salon/places", viewer.token)).json().data).toEqual([]);
    expect((await call("GET", `/ruxstar/clinic/places/${placeId}`, viewer.token)).json().data.bookings).toEqual({ upcoming: 1, total: 1, cancelled: 0 });
    expect((await call("GET", `/ruxstar/salon/places/${placeId}`, viewer.token)).statusCode).toBe(404);
    expect((await call("POST", `/ruxstar/clinic/places/${placeId}/take-down`, viewer.token, { reason: "Unregistered clinic." })).statusCode).toBe(403);
    const down = await call("POST", `/ruxstar/clinic/places/${placeId}/take-down`, manager.token, { reason: "Registration could not be verified." });
    expect(down.json().data).toMatchObject({ refunded: 1, place: { status: "removed", removal: { reason: "Registration could not be verified." } } });
    expect((await call("GET", `/clinic/orders/${booking.id}`, customer.token)).json().data).toMatchObject({ status: "cancelled", cancelledBy: "ruxstar", refund: { percent: 100, amount: 40_500 } });
    expect((await notesFor(owner.userId)).at(-1)!.title).toBe("Ruxstar took down Sunrise Family Clinic");
    expect((await anon("/clinic")).json().data).toEqual([]);
    expect((await anon(`/clinic/${placeId}`)).statusCode).toBe(404);
    expect(await stack.db.auditLogs.countDocuments({ action: "appt_place.take_down" })).toBe(1);

    const settings = await call("PATCH", "/ruxstar/modules/salon", manager.token, { salonRules: { refundFullHours: 12, bookAheadDays: 60 } });
    expect(settings.json().data).toMatchObject({ salonRules: { refundFullHours: 12, refundHalfHours: 1, bookAheadDays: 60 }, clinicRules: null });
    expect((await call("PATCH", "/ruxstar/modules/salon", manager.token, { salonRules: { refundHalfHours: 20 } })).json().error.details[0].path).toBe("body/salonRules/refundHalfHours");
    expect((await call("PATCH", "/ruxstar/modules/clinic", manager.token, { salonRules: { holdMinutes: 10 } })).statusCode).toBe(400);
    expect((await call("PATCH", "/ruxstar/modules/clinic", manager.token, { clinicRules: { leadMinutes: 0 } })).json().data.clinicRules).toMatchObject({ leadMinutes: 0, refundFullHours: 2 });
    expect(await stack.db.auditLogs.countDocuments({ action: "module_settings.update" })).toBe(2);
    expect((await anon("/salon/rules")).json().data).toMatchObject({ refundFullHours: 12, bookAheadDays: 60 });
  });

  it("keeps an order paid for after its hold ran out, when what it held is still free", async () => {
    const { placeId, services } = await setup(await vendor());
    const held = (await book(await person(), "salon", placeId, { serviceIds: [services[0]!.id], startAt: at(3, "09:00") })).json().data.booking;
    expect(await paysLate(stack, "appointments", held.id)).toEqual({ expired: "cancelled", status: "confirmed", refunds: 0, txns: 1 });
  });
});
