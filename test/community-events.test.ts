import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JOB_TOKEN, signIn, startStack, web, type Stack } from "./helpers.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { monthOf } from "../src/modules/social/institution-shares.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const BACK = "https://ruxstar.com/tickets";
const VENUE = { name: "Main Auditorium", address: "Madhapur, near Hitech City", city: "Hyderabad" };

describe("communities' events", () => {
  let stack: Stack;
  let admin: User;

  beforeAll(async () => {
    stack = await startStack();
    admin = await signIn(stack, { admin: true });
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    const db = stack.db;
    await Promise.all([
      db.communities.deleteMany({}),
      db.communityMembers.deleteMany({}),
      db.institutions.deleteMany({}),
      db.institutionReps.deleteMany({}),
      db.institutionStudents.deleteMany({}),
      db.institutionShares.deleteMany({}),
      db.institutionStatements.deleteMany({}),
      db.events.deleteMany({}),
      db.eventOrders.deleteMany({}),
      db.eventTickets.deleteMany({}),
      db.ledgerEntries.deleteMany({}),
      db.invoices.deleteMany({}),
      db.notifications.deleteMany({}),
      db.platformSettings.deleteMany({ key: "institutions.shares.scannedTo" }),
    ]);
    await db.moduleSettings.updateOne({ module: "events" }, { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 }, $unset: { eventRules: "" } });
    forgetModuleState();
  });

  /** Writes carry an Idempotency-Key, as the apps send them. */
  const call = (base: string) => (method: Method, url: string, token?: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `${base}${url}`,
      headers: { ...web(token), ...(method === "GET" || method === "DELETE" ? {} : { "idempotency-key": randomUUID() }) },
      ...(payload ? { payload } : {}),
    });
  const social = call("/v1/social");
  const api = call("/v1");
  const rux = call("/v1/ruxstar");
  const job = (name: string) => stack.app.inject({ method: "POST", url: `/jobs/${name}`, headers: { authorization: `Bearer ${JOB_TOKEN}` } });

  let n = 0;
  const person = async (name = "Kiran Das") => {
    const user = await signIn(stack);
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name, username: `member${Date.now() % 1e6}${n++}` } });
    return user;
  };

  /** A general community, with a poster and a member besides its admin. */
  async function general(visibility?: "public" | "members") {
    const [owner, poster, member] = [await person("Asha Rao"), await person("Ravi Poster"), await person("Meena Member")];
    const made = await social("POST", "/communities", owner.token, { name: `Photo Walks ${n++}` });
    expect(made.statusCode).toBe(201);
    const id = made.json().data.id as string;
    for (const who of [poster, member]) expect((await social("POST", `/communities/${id}/join`, who.token)).statusCode).toBe(200);
    expect((await social("PUT", `/communities/${id}/members/${poster.userId}/role`, owner.token, { role: "poster" })).statusCode).toBe(200);
    return { id, owner, poster, member, visibility };
  }

  /** A verified college with one verified representative, its college community, a linked student and, unless left out, its bank account. */
  async function college({ bank = true } = {}) {
    const rep = await person("Principal Rao");
    const asked = await social("POST", "/institutions", rep.token, {
      name: `Sri Chaitanya College ${n++}`,
      type: "college",
      city: "Hyderabad",
      address: "Madhapur, Hyderabad 500081",
      designation: "Principal",
      officialEmail: "principal@srichaitanya.example",
      proof: "Staff ID SCJC-0042, signed letter attached",
    });
    expect(asked.statusCode).toBe(201);
    const institutionId = asked.json().data.id as string;
    expect((await rux("POST", `/institutions/${institutionId}/verify`, admin.token)).statusCode).toBe(200);
    const repDoc = await stack.db.institutionReps.findOne({ institutionId: new ObjectId(institutionId), userId: rep.userId });
    expect((await rux("POST", `/institution-reps/${repDoc!._id.toHexString()}/verify`, admin.token)).statusCode).toBe(200);
    if (bank) {
      const set = await social("PUT", `/institutions/${institutionId}/bank`, rep.token, { holderName: "Sri Chaitanya College", accountNumber: "123456789012", ifsc: "HDFC0001234" });
      expect(set.statusCode).toBe(200);
    }
    const student = await person("Sita Student");
    const join = await social("POST", `/institutions/${institutionId}/join`, student.token, { rollNo: "21B81A0501", course: "MPC", year: 2 });
    expect(join.statusCode).toBe(201);
    expect((await social("POST", `/institutions/${institutionId}/requests/${join.json().data.id}/approve`, rep.token)).statusCode).toBe(200);
    const institution = await stack.db.institutions.findOne({ _id: new ObjectId(institutionId) });
    return { institutionId, communityId: institution!.communityId!.toHexString(), rep, student };
  }

  const eventBody = (extra: object = {}) => ({
    title: "Freshers Night",
    description: "Music and food on the lawns.",
    kind: "show",
    venue: VENUE,
    online: null,
    startsAt: new Date(Date.now() + 3 * DAY).toISOString(),
    endsAt: new Date(Date.now() + 3 * DAY + 4 * HOUR).toISOString(),
    team: null,
    tiers: [{ name: "Entry", price: 0, capacity: 100 }],
    questions: [],
    refunds: "standard",
    ...extra,
  });

  async function liveEvent(communityId: string, who: User, extra: object = {}) {
    const made = await social("POST", `/communities/${communityId}/events`, who.token, eventBody(extra));
    expect(made.statusCode).toBe(201);
    const id = made.json().data.id as string;
    const published = await social("POST", `/communities/${communityId}/events/${id}/publish`, who.token);
    expect(published.statusCode).toBe(200);
    return published.json().data as { id: string; tiers: { id: string }[]; host: object; status: string };
  }

  let phones = 0;
  const holder = (tierId: string, name = "Ravi Kumar") => ({ tierId, name, phone: `98765${String(10_000 + phones++).slice(-5)}` });
  const book = (who: User, eventId: string, tickets: object[]) => api("POST", `/events/${eventId}/tickets`, who.token, { tickets, returnTo: BACK });

  /** Opens the checkout link the way a browser does and presses the test button. */
  async function pay(checkoutUrl: string) {
    const url = new URL(checkoutUrl);
    expect((await stack.app.inject({ method: "GET", url: url.pathname + url.search })).statusCode).toBe(200);
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status: "confirmed" });
  }

  const earnings = async (institutionId: string, rep: User) => (await social("GET", `/institutions/${institutionId}/earnings`, rep.token)).json().data.balance;

  it("lets a post link its community's own open event, and says when it can't be booked any more", async () => {
    const c = await general();
    const other = await general();
    const stranger = await person();
    const event = await liveEvent(c.id, c.poster);
    const foreign = await liveEvent(other.id, other.poster);
    const post = (body: object) => social("POST", "/posts", c.poster.token, { text: "Come along", ...body });
    expect((await post({ communityId: c.id, eventId: foreign.id })).statusCode).toBe(400);
    expect((await post({ eventId: event.id })).statusCode).toBe(400);
    const made = await post({ communityId: c.id, eventId: event.id });
    expect(made.statusCode).toBe(201);
    const id = made.json().data.id as string;
    const linked = async (token?: string) => (await social("GET", `/posts/${id}`, token)).json().data.event;
    expect(await linked()).toMatchObject({ id: event.id, title: "Freshers Night", status: "open" });

    const _id = new ObjectId(event.id);
    await stack.db.events.updateOne({ _id }, { $set: { "tiers.0.left": 0 } });
    expect((await linked()).status).toBe("sold_out");
    await stack.db.events.updateOne({ _id }, { $set: { visibility: "members" } });
    expect(await linked(stranger.token)).toBeNull();
    expect(await linked(c.member.token)).toMatchObject({ id: event.id });
    await stack.db.events.updateOne({ _id }, { $set: { visibility: "public", endsAt: new Date(Date.now() - HOUR) } });
    expect((await linked()).status).toBe("ended");
    expect((await post({ communityId: c.id, eventId: event.id })).statusCode).toBe(400);
    await stack.db.events.updateOne({ _id }, { $set: { status: "cancelled" } });
    expect((await linked()).status).toBe("cancelled");
  });

  it("lets a poster run a free event in a general community that members book and admins check in", async () => {
    const c = await general();
    const stranger = await person();
    const denied = await social("POST", `/communities/${c.id}/events`, c.member.token, eventBody());
    expect(denied.json().error.code).toBe("FORBIDDEN");

    const draft = await social("POST", `/communities/${c.id}/events`, c.poster.token, eventBody());
    expect(draft.statusCode).toBe(201);
    expect(draft.json().data).toMatchObject({ status: "draft", visibility: "public", business: null, host: { kind: "community", business: null, community: { id: c.id, kind: "general", institutionId: null } } });
    const draftId = draft.json().data.id;
    expect((await social("GET", `/communities/${c.id}/events`, c.member.token)).json().data).toEqual([]);
    expect((await social("GET", `/communities/${c.id}/events`, c.owner.token)).json().data).toMatchObject([{ id: draftId, status: "draft" }]);
    expect((await api("GET", `/events/${draftId}`, stranger.token)).statusCode).toBe(404);
    expect((await api("GET", `/events/${draftId}`, c.poster.token)).statusCode).toBe(200);

    const renamed = await social("PATCH", `/communities/${c.id}/events/${draftId}`, c.owner.token, { title: "Sunday Photo Walk" });
    expect(renamed.json().data).toMatchObject({ title: "Sunday Photo Walk" });
    const published = await social("POST", `/communities/${c.id}/events/${draftId}/publish`, c.poster.token);
    expect(published.json().data).toMatchObject({ status: "live" });
    const tierId = published.json().data.tiers[0].id;

    const listed = (await api("GET", "/events?city=hyderabad", stranger.token)).json().data;
    expect(listed).toMatchObject([{ id: draftId, business: null, host: { kind: "community", community: { id: c.id } }, free: true }]);
    expect((await social("GET", `/communities/${c.id}/events`)).json().data).toMatchObject([{ id: draftId, status: "live" }]);

    const booked = await book(c.member, draftId, [holder(tierId, "Meena Member")]);
    expect(booked.statusCode).toBe(201);
    const order = booked.json().data.order;
    expect(order).toMatchObject({ status: "confirmed", business: null, host: { kind: "community", community: { id: c.id } } });
    const mine = (await api("GET", "/events/orders", c.member.token)).json().data;
    expect(mine).toMatchObject([{ id: order.id, host: { kind: "community" } }]);

    const attendees = (await social("GET", `/communities/${c.id}/events/${draftId}/attendees`, c.owner.token)).json().data;
    expect(attendees).toMatchObject([{ id: order.id, status: "confirmed", tickets: [{ name: "Meena Member" }] }]);
    expect((await social("GET", `/communities/${c.id}/events/${draftId}/attendees`, c.member.token)).statusCode).toBe(403);

    await stack.db.events.updateOne({ _id: new ObjectId(draftId) }, { $set: { startsAt: new Date(Date.now() - HOUR), endsAt: new Date(Date.now() + 2 * HOUR) } });
    const qr = order.tickets[0].qr as string;
    expect((await social("POST", `/communities/${c.id}/events/${draftId}/checkin`, c.member.token, { qr })).statusCode).toBe(403);
    const scanned = await social("POST", `/communities/${c.id}/events/${draftId}/checkin`, c.owner.token, { qr });
    expect(scanned.json().data).toMatchObject({ result: "ok", counts: { tickets: 1, inToday: 1 } });
    const again = await social("POST", `/communities/${c.id}/events/${draftId}/checkin`, c.poster.token, { code: order.tickets[0].code });
    expect(again.json().data.result).toBe("inside");
    // The events desk works for the community's admins and posters too.
    expect((await api("GET", "/events/desk", c.poster.token)).json().data).toMatchObject([{ id: draftId, role: "owner", host: { kind: "community" } }]);
    expect((await api("GET", `/events/desk/${draftId}`, c.member.token)).statusCode).toBe(404);
  });

  it("allows paid ticket types only for a verified college with a bank account", async () => {
    const c = await general();
    const paid = { tiers: [{ name: "Entry", price: 20_000, capacity: 50 }] };
    const inGeneral = await social("POST", `/communities/${c.id}/events`, c.owner.token, eventBody(paid));
    expect(inGeneral.json().error).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "body/tiers" }] });
    const free = (await social("POST", `/communities/${c.id}/events`, c.owner.token, eventBody())).json().data;
    expect((await social("PATCH", `/communities/${c.id}/events/${free.id}`, c.owner.token, paid)).json().error.code).toBe("VALIDATION_FAILED");

    const noBank = await college({ bank: false });
    const refused = await social("POST", `/communities/${noBank.communityId}/events`, noBank.rep.token, eventBody(paid));
    expect(refused.json().error).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(refused.json().error.message).toContain("bank account");
    expect((await social("POST", `/communities/${noBank.communityId}/events`, noBank.rep.token, eventBody())).statusCode).toBe(201);
    // Students are members, not posters.
    expect((await social("POST", `/communities/${noBank.communityId}/events`, noBank.student.token, eventBody())).statusCode).toBe(403);
  });

  it("sends a paid college event's ticket money to the institution, released when it ends, with no share on top", async () => {
    const c = await college();
    const ev = await liveEvent(c.communityId, c.rep, { tiers: [{ name: "Entry", price: 50_000, capacity: 50 }] });
    expect(ev.host).toMatchObject({ kind: "community", community: { id: c.communityId, kind: "college", institutionId: c.institutionId } });

    // Booked by the institution's own linked student: still no 20% share.
    const { order, checkoutUrl } = (await book(c.student, ev.id, [holder(ev.tiers[0]!.id), holder(ev.tiers[0]!.id)])).json().data;
    await pay(checkoutUrl);
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 90_000, available: 0 });

    const doc = await stack.db.eventOrders.findOne({ _id: new ObjectId(order.id) });
    expect(doc).toMatchObject({ businessId: null, vendorId: null, community: { institutionId: new ObjectId(c.institutionId) } });
    const supply = await stack.db.invoices.findOne({ "source.id": doc!._id, role: "supply" });
    expect(supply).toMatchObject({ kind: "bill_of_supply", vendorId: null, seller: { gstin: null }, totals: { tax: 0 } });
    expect(supply!.seller.legalName).toMatch(/^Sri Chaitanya College/);

    // A refund before the release takes its share back out of pending.
    const other = await person();
    const second = (await book(other, ev.id, [holder(ev.tiers[0]!.id)])).json().data;
    await pay(second.checkoutUrl);
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 135_000 });
    expect((await api("POST", `/events/orders/${second.order.id}/cancel`, other.token)).json().data).toMatchObject({ status: "cancelled", refund: { amount: 50_500 } });
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 90_000, available: 0 });

    await stack.db.eventOrders.updateOne({ _id: doc!._id }, { $set: { releaseAt: new Date(Date.now() - 1000) } });
    expect((await job("orders")).json()).toMatchObject({ eventReleases: 1 });
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 0, available: 90_000 });
    expect((await job("institutions")).statusCode).toBe(200);
    expect(await stack.db.institutionShares.countDocuments({ kind: "share" })).toBe(0);
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 0, available: 90_000 });

    const month = monthOf(new Date());
    const months = (await social("GET", `/institutions/${c.institutionId}/statements`, c.rep.token)).json().data;
    expect(months).toMatchObject([{ month, totals: { shares: 0, clawbacks: 0, tickets: 90_000, net: 90_000, count: 1 } }]);
    const statement = (await social("GET", `/institutions/${c.institutionId}/statements/${month}`, c.rep.token)).json().data;
    expect(statement.entries).toMatchObject([
      { kind: "tickets", module: "events", amount: 90_000, commission: 10_000, percent: 0, student: null, event: { id: ev.id, title: "Freshers Night", community: { id: c.communityId } } },
    ]);

    // The console pays it out like any institution balance.
    const paid = await rux("POST", `/institutions/${c.institutionId}/payouts`, admin.token, { amount: 90_000, utr: "HDFC26122300001" });
    expect(paid.statusCode).toBe(201);
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ available: 0, paidOut: 90_000 });
  });

  it("hides members-only events from everyone else, who can't book them", async () => {
    const c = await general();
    const outsider = await person();
    const ev = await liveEvent(c.id, c.owner, { visibility: "members" });
    expect((await api("GET", "/events", outsider.token)).json().data).toEqual([]);
    expect((await api("GET", "/events")).json().data).toEqual([]);
    expect((await api("GET", `/events/${ev.id}`, outsider.token)).statusCode).toBe(404);
    expect((await social("GET", `/communities/${c.id}/events`, outsider.token)).json().data).toEqual([]);
    expect((await book(outsider, ev.id, [holder(ev.tiers[0]!.id)])).json().error.code).toBe("FORBIDDEN");
    expect((await api("POST", `/events/${ev.id}/waitlist`, outsider.token, { tierId: ev.tiers[0]!.id, quantity: 1 })).json().error.code).toBe("FORBIDDEN");

    expect((await social("GET", `/communities/${c.id}/events`, c.member.token)).json().data).toMatchObject([{ id: ev.id, visibility: "members" }]);
    expect((await api("GET", `/events/${ev.id}`, c.member.token)).json().data).toMatchObject({ canBuy: true, visibility: "members" });
    expect((await book(c.member, ev.id, [holder(ev.tiers[0]!.id)])).statusCode).toBe(201);
  });

  it("refunds everyone and tells them when the community cancels", async () => {
    const c = await college();
    const ev = await liveEvent(c.communityId, c.rep, { tiers: [{ name: "Entry", price: 30_000, capacity: 50 }] });
    const buyers = [c.student, await person()];
    for (const who of buyers) await pay((await book(who, ev.id, [holder(ev.tiers[0]!.id)])).json().data.checkoutUrl);
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 54_000 });

    const cancelled = await social("POST", `/communities/${c.communityId}/events/${ev.id}/cancel`, c.rep.token, { reason: "The auditorium is closed for repairs." });
    expect(cancelled.json().data).toMatchObject({ status: "cancelled", cancellation: { by: "vendor", reason: "The auditorium is closed for repairs." } });
    const orders = await stack.db.eventOrders.find({ eventId: new ObjectId(ev.id) }).toArray();
    expect(orders.map((o) => [o.status, o.refund?.amount])).toEqual([
      ["cancelled", 30_500],
      ["cancelled", 30_500],
    ]);
    expect(await earnings(c.institutionId, c.rep)).toMatchObject({ pending: 0, available: 0 });
    for (const who of buyers) {
      expect(await stack.db.notifications.countDocuments({ userId: who.userId, title: "Cancelled: Freshers Night" })).toBe(1);
    }
  });

  it("stops a college on hold from publishing and selling paid tickets, while its live events keep their tickets", async () => {
    const c = await college();
    const ev = await liveEvent(c.communityId, c.rep, { tiers: [{ name: "Free", price: 0, capacity: 50 }, { name: "VIP", price: 40_000, capacity: 10 }] });
    const draft = (await social("POST", `/communities/${c.communityId}/events`, c.rep.token, eventBody())).json().data;
    const free = (await book(c.student, ev.id, [holder(ev.tiers[0]!.id)])).json().data.order;
    await stack.db.institutions.updateOne({ _id: new ObjectId(c.institutionId) }, { $set: { status: "suspended" } });

    const blocked = await social("POST", `/communities/${c.communityId}/events/${draft.id}/publish`, c.rep.token);
    expect(blocked.json().error.code).toBe("BUSINESS_INCOMPLETE");
    expect((await book(await person(), ev.id, [holder(ev.tiers[1]!.id)])).json().error.code).toBe("CONFLICT");
    expect((await book(await person(), ev.id, [holder(ev.tiers[0]!.id)])).statusCode).toBe(201);
    expect((await api("GET", `/events/orders/${free.id}`, c.student.token)).json().data.tickets[0].status).toBe("valid");
  });
});
