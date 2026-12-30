import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>> & { username: string };
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe("event staff, gates, single refunds, sharing and alerts", () => {
  let stack: Stack;
  let owner: User;
  let biz: string;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    for (const name of ["businesses", "events", "eventOrders", "eventTickets", "eventStaff", "eventScans", "eventAlerts", "ledgerEntries", "notifications", "auditLogs"] as const) {
      await (stack.db[name] as unknown as { deleteMany(f: object): Promise<unknown> }).deleteMany({});
    }
    await stack.db.moduleSettings.updateOne({ module: "events" }, { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 } });
    forgetModuleState();
    owner = await person({ vendor: true, verified: true, name: "Asha Rao" });
    biz = await business(owner);
  });

  const call = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" || method === "DELETE" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });

  let n = 0;
  async function person(opts: { verified?: boolean; vendor?: boolean; name?: string } = {}): Promise<User> {
    const user = await signIn(stack, opts.vendor ? { vendor: true } : {});
    const username = `crew${Date.now() % 1e6}${n++}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: opts.name ?? "Kiran Das", username, ...(opts.verified ? { "kyc.base": "approved" } : {}) } });
    return { ...user, username };
  }
  async function business(who: User) {
    const _id = new ObjectId();
    await stack.db.businesses.insertOne({
      _id, ownerId: who.userId, module: "events", type: "concert", name: "Live Arena", description: null, phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
      pod: null, gstin: null, photos: [], status: "live", open: true, publishedAt: new Date(), ...stamp(),
    } as never);
    return _id.toHexString();
  }
  async function event(price = 0) {
    const created = await call("POST", `/vendor/businesses/${biz}/events`, owner.token, {
      title: "Sunburn Nights", description: "Live music.", kind: "show", venue: { name: "Vedika", address: "Madhapur, near Hitech City", city: "Hyderabad" }, online: null,
      startsAt: new Date(Date.now() + 3 * DAY).toISOString(), endsAt: new Date(Date.now() + 3 * DAY + 4 * HOUR).toISOString(),
      team: null, tiers: [{ name: "General", price, capacity: 50 }], questions: [], refunds: "standard",
    });
    const id = created.json().data.id as string;
    const live = await call("POST", `/vendor/events/${id}/publish`, owner.token);
    expect(live.statusCode).toBe(200);
    return live.json().data as { id: string; tiers: { id: string }[] };
  }
  let phones = 0;
  const holder = (tierId: string, name: string) => ({ tierId, name, phone: `98764${String(10_000 + phones++).slice(-5)}` });
  async function book(ev: { id: string; tiers: { id: string }[] }, names: string[], customer?: User) {
    const who = customer ?? (await person());
    const res = await call("POST", `/events/${ev.id}/tickets`, who.token, { tickets: names.map((name) => holder(ev.tiers[0]!.id, name)), returnTo: "https://ruxstar.com/tickets" });
    expect(res.statusCode).toBeLessThan(300);
    const { order, checkoutUrl } = res.json().data;
    if (checkoutUrl) {
      const url = new URL(checkoutUrl);
      expect((await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` })).json()).toEqual({ status: "confirmed" });
    }
    return { customer: who, order: (await call("GET", `/events/orders/${order.id}`, who.token)).json().data };
  }
  const now = (id: string, start = -HOUR, end = 2 * HOUR) =>
    stack.db.events.updateOne({ _id: new ObjectId(id) }, { $set: { startsAt: new Date(Date.now() + start), endsAt: new Date(Date.now() + end) } });
  const desk = (id: string) => `/events/desk/${id}`;
  async function crew(evId: string, body: object, opts: { verified?: boolean; name?: string } = {}) {
    const who = await person(opts);
    const added = await call("POST", `${desk(evId)}/staff`, owner.token, { username: who.username, ...body });
    expect(added.statusCode).toBe(201);
    expect((await call("GET", "/events/desk/invites", who.token)).json().data).toMatchObject([{ event: { id: evId } }]);
    expect((await call("POST", `/events/desk/invites/${added.json().data.id}/accept`, who.token)).statusCode).toBe(200);
    return { ...who, staffId: added.json().data.id as string };
  }
  const gates = (id: string, extra: object = {}) =>
    call("PUT", `${desk(id)}/gate`, owner.token, { gates: [{ name: "North" }, { name: "South" }], exits: true, reentry: true, ...extra });

  it("gives access only once accepted, only to that event, and only to what was ticked", async () => {
    const ev = await event();
    const other = await event();
    const { order } = await book(ev, ["Ravi"]);
    await now(ev.id);
    const who = await person();
    const added = (await call("POST", `${desk(ev.id)}/staff`, owner.token, { username: who.username, permissions: ["scan.entry"] })).json().data;
    expect(added).toMatchObject({ status: "invited", permissions: ["scan.entry"] });
    const scan = () => call("POST", `${desk(ev.id)}/scan`, who.token, { qr: order.tickets[0].qr });
    expect((await scan()).statusCode).toBe(404);
    expect((await call("POST", `${desk(ev.id)}/staff`, owner.token, { username: who.username, permissions: ["counts"] })).statusCode).toBe(409);

    await call("POST", `/events/desk/invites/${added.id}/accept`, who.token);
    expect((await call("GET", "/events/desk", who.token)).json().data).toMatchObject([{ id: ev.id, role: "team", can: ["scan.entry"], mine: { gateId: null } }]);
    expect((await scan()).json().data).toMatchObject({ result: "ok", admit: true });
    for (const path of ["live", "guests", "sales", "bookings", "staff"]) expect((await call("GET", `${desk(ev.id)}/${path}`, who.token)).statusCode).toBe(403);
    expect((await call("PUT", `${desk(ev.id)}/gate`, who.token, { gates: [], exits: false, reentry: false })).statusCode).toBe(403);
    expect((await call("GET", desk(other.id), who.token)).statusCode).toBe(404);

    expect((await call("DELETE", `${desk(ev.id)}/staff/${added.id}`, owner.token)).statusCode).toBe(200);
    expect((await scan()).statusCode).toBe(404);
    const history = (await call("GET", `${desk(ev.id)}/staff/history`, owner.token)).json().data;
    expect(history.map((h: { what: string }) => h.what)).toEqual(["Removed", "Accepted", "Added with Scan entry"]);
  });

  it("keeps people to their gate and their times", async () => {
    const ev = await event();
    const { order } = await book(ev, ["Ravi", "Meena"]);
    await now(ev.id);
    const setup = (await gates(ev.id)).json().data;
    const [north, south] = setup.gates;
    const g = await crew(ev.id, { permissions: ["scan.entry"], gateId: north.id });
    expect((await call("POST", `${desk(ev.id)}/scan`, g.token, { qr: order.tickets[0].qr, gateId: south.id })).statusCode).toBe(403);
    expect((await call("POST", `${desk(ev.id)}/scan`, g.token, { qr: order.tickets[0].qr })).json().data.result).toBe("ok");
    expect((await stack.db.eventScans.findOne({ kind: "entry" }))!.gateId).toBe(north.id);
    expect((await call("PUT", `${desk(ev.id)}/gate`, owner.token, { gates: [south], exits: true, reentry: true })).statusCode).toBe(409);

    const patch = (body: object) => call("PATCH", `${desk(ev.id)}/staff/${g.staffId}`, owner.token, body);
    expect((await patch({ from: new Date(Date.now() + HOUR).toISOString() })).statusCode).toBe(200);
    const early = await call("POST", `${desk(ev.id)}/scan`, g.token, { qr: order.tickets[1].qr });
    expect(early.statusCode).toBe(403);
    expect(early.json().error.message).toMatch(/^Your shift starts/);
    expect((await call("GET", desk(ev.id), g.token)).statusCode).toBe(200);
    await patch({ from: null, until: new Date(Date.now() - HOUR).toISOString() });
    expect((await call("POST", `${desk(ev.id)}/scan`, g.token, { qr: order.tickets[1].qr })).statusCode).toBe(403);
    expect((await call("GET", "/events/desk", g.token)).json().data).toEqual([]);
  });

  it("lets staff managers give only what they have", async () => {
    const ev = await event();
    const boss = await crew(ev.id, { permissions: ["scan.entry", "staff"] });
    const refunder = await crew(ev.id, { permissions: ["refunds"] });
    const newbie = await person();
    const add = (permissions: string[]) => call("POST", `${desk(ev.id)}/staff`, boss.token, { username: newbie.username, permissions });
    expect((await add(["scan.entry", "refunds"])).statusCode).toBe(403);
    expect((await add(["scan.entry"])).statusCode).toBe(201);
    expect((await call("PATCH", `${desk(ev.id)}/staff/${refunder.staffId}`, boss.token, { permissions: ["scan.entry"] })).statusCode).toBe(403);
    expect((await call("PATCH", `${desk(ev.id)}/staff/${boss.staffId}`, boss.token, { permissions: ["scan.entry"] })).statusCode).toBe(403);
    expect((await call("DELETE", `${desk(ev.id)}/staff/${refunder.staffId}`, boss.token)).statusCode).toBe(403);
  });

  it("counts entries, exits, re-entries and who is inside; refused scans change nothing", async () => {
    const ev = await event();
    const { order } = await book(ev, ["Ravi", "Meena", "Sita"]);
    await now(ev.id);
    const [north, south] = (await gates(ev.id)).json().data.gates;
    const [ravi, meena] = order.tickets;
    const scan = async (qr: string, gateId = north.id) => (await call("POST", `${desk(ev.id)}/scan`, owner.token, { qr, gateId })).json().data;
    const out = async (qr: string, gateId = south.id) => (await call("POST", `${desk(ev.id)}/scan-out`, owner.token, { qr, gateId })).json().data;
    expect((await out(ravi.qr)).result).toBe("not_inside");
    expect((await scan(ravi.qr)).result).toBe("ok");
    expect(await scan(ravi.qr, south.id)).toMatchObject({ result: "inside", admit: false });
    expect((await scan(meena.qr)).result).toBe("ok");
    expect((await out(ravi.qr)).result).toBe("ok");
    expect((await out(ravi.qr)).result).toBe("not_inside");
    const live = async () => (await call("GET", `${desk(ev.id)}/live`, owner.token)).json().data;
    expect((await live()).totals).toMatchObject({ first: 2, exits: 1, reentries: 0, duplicates: 1, refused: 2, inside: 1, tickets: 3 });
    expect(await scan(ravi.qr, south.id)).toMatchObject({ result: "ok", message: "Welcome back, Ravi." });
    const after = await live();
    expect(after.totals).toMatchObject({ first: 2, reentries: 1, exits: 1, inside: 2 });
    expect(after.gates.map((g: { name: string; first: number; exits: number }) => [g.name, g.first, g.exits])).toEqual([["North", 2, 0], ["South", 0, 1]]);

    await gates(ev.id, { gates: [north, south], reentry: false });
    await out(ravi.qr);
    expect(await scan(ravi.qr)).toMatchObject({ result: "inside", admit: false });
    const scans = (await call("GET", `${desk(ev.id)}/scans?kind=duplicate`, owner.token)).json().data;
    expect(scans).toHaveLength(2);
    expect(scans[0]).toMatchObject({ name: "Ravi", gate: "North", by: "Asha Rao" });
  });

  it("lets only one of two gates admit the same ticket at once", async () => {
    const ev = await event();
    const { order } = await book(ev, ["Ravi"]);
    await now(ev.id);
    await gates(ev.id);
    const both = await Promise.all([1, 2, 3].map(() => call("POST", `${desk(ev.id)}/scan`, owner.token, { qr: order.tickets[0].qr })));
    expect(both.map((r) => r.json().data.result).sort()).toEqual(["inside", "inside", "ok"]);
    expect(await stack.db.eventScans.countDocuments({ kind: "entry" })).toBe(1);
  });

  it("still lets people back in the same day when exits aren't scanned", async () => {
    const ev = await event();
    const { order } = await book(ev, ["Ravi"]);
    await now(ev.id);
    const scan = async () => (await call("POST", `${desk(ev.id)}/scan`, owner.token, { qr: order.tickets[0].qr })).json().data;
    expect((await scan()).result).toBe("ok");
    expect(await scan()).toMatchObject({ result: "inside", admit: true });
    expect((await call("POST", `${desk(ev.id)}/scan-out`, owner.token, { qr: order.tickets[0].qr })).statusCode).toBe(409);
  });

  it("saves offline exits and re-entries once, and flags doubles for review", async () => {
    const ev = await event();
    const { order } = await book(ev, ["Ravi"]);
    await now(ev.id);
    await gates(ev.id);
    const g = await crew(ev.id, { permissions: ["scan.entry", "scan.exit"] });
    const t = order.tickets[0].id;
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const scans = [
      { ticketId: t, at: ago(30), manual: false, fresh: true, kind: "entry" },
      { ticketId: t, at: ago(20), manual: false, fresh: false, kind: "exit" },
      { ticketId: t, at: ago(10), manual: false, fresh: false, kind: "entry" },
    ];
    const sync = (token: string, list: object[]) => call("POST", `${desk(ev.id)}/sync`, token, { scans: list });
    expect((await sync(g.token, scans)).json().data).toMatchObject({ saved: 3, clashes: [] });
    expect((await sync(g.token, scans)).json().data).toMatchObject({ saved: 0, clashes: [] });
    const live = async () => (await call("GET", `${desk(ev.id)}/live`, owner.token)).json().data;
    expect(await live()).toMatchObject({ totals: { first: 1, reentries: 1, exits: 1, inside: 1 }, doubles: 0, estimate: false });
    expect((await sync(owner.token, [{ ticketId: t, at: ago(25), manual: false, fresh: true }])).json().data.clashes).toHaveLength(1);
    expect(await live()).toMatchObject({ totals: { first: 1, inside: 1 }, doubles: 1, estimate: true });
    expect((await call("GET", `${desk(ev.id)}/guests?view=doubles`, owner.token)).json().data).toHaveLength(1);
  });

  it("shows who is signed in and on duty", async () => {
    const ev = await event();
    await now(ev.id);
    const [north] = (await gates(ev.id)).json().data.gates;
    const g = await crew(ev.id, { permissions: ["scan.entry"], gateId: north.id });
    await call("GET", desk(ev.id), g.token);
    await call("POST", `${desk(ev.id)}/duty`, g.token, { on: true });
    const row = async () => (await call("GET", `${desk(ev.id)}/live`, owner.token)).json().data.gates[0];
    expect(await row()).toMatchObject({ staff: { assigned: 1, signedIn: 1, onDuty: 1 }, delayed: false });
    await stack.db.eventStaff.updateOne({ userId: g.userId }, { $set: { seenAt: new Date(Date.now() - 11 * 60_000) } });
    expect(await row()).toMatchObject({ staff: { signedIn: 0, onDuty: 1 }, delayed: true });
  });

  it("refunds one booking in full, once, and not after the event ends", async () => {
    const ev = await event(50_000);
    const first = await book(ev, ["Ravi"]);
    const second = await book(ev, ["Meena"]);
    const unverified = await crew(ev.id, { permissions: ["refunds"] });
    const refund = (id: string, token: string) => call("POST", `${desk(ev.id)}/bookings/${id}/refund`, token, { reason: "Asked at the gate" });
    expect((await refund(first.order.id, unverified.token)).statusCode).toBe(403);
    await stack.db.users.updateOne({ _id: unverified.userId }, { $set: { "kyc.base": "approved" } });
    const g = await crew(ev.id, { permissions: ["refunds", "sales"] }, { verified: true, name: "Gopal" });
    const sales = async () => (await call("GET", `${desk(ev.id)}/sales`, g.token)).json().data;
    expect(await sales()).toMatchObject({ bookings: 2, collected: 101_000, refunded: 0, share: 90_000 });

    const tries = await Promise.all([refund(first.order.id, g.token), refund(first.order.id, owner.token)]);
    expect(tries.some((r) => r.statusCode === 200)).toBe(true);
    expect((await refund(first.order.id, g.token)).statusCode).toBe(409);
    const entries = await stack.db.ledgerEntries.find({ kind: "refund" }).toArray();
    expect(new Set(entries.map((e) => e.txnId)).size).toBe(1);
    expect(entries.reduce((sum, e) => sum + e.signedPaise, 0)).toBe(0);
    expect(await sales()).toMatchObject({ bookings: 1, collected: 50_500, refunded: 50_500, share: 45_000 });
    expect((await call("GET", `/events/orders/${first.order.id}`, first.customer.token)).json().data).toMatchObject({ status: "cancelled", refund: { amount: 50_500 } });
    expect((await stack.db.events.findOne({ _id: new ObjectId(ev.id) }))!.tiers[0]!.left).toBe(49);

    expect((await call("GET", `${desk(ev.id)}/bookings?q=${second.order.orderNo}`, g.token)).json().data).toMatchObject([{ id: second.order.id, canRefund: true }]);
    await now(ev.id, -5 * HOUR, -HOUR);
    expect((await refund(second.order.id, owner.token)).statusCode).toBe(409);
  });

  it("shares tickets by username: they see only theirs, and only the buyer can cancel", async () => {
    const ev = await event(50_000);
    const buyer = await person({ name: "Ravi" });
    const friend = await person({ name: "Meena" });
    const later = await person({ name: "Sita" });
    const tickets = [holder(ev.tiers[0]!.id, "Ravi"), { ...holder(ev.tiers[0]!.id, "Meena"), username: `@${friend.username}` }, holder(ev.tiers[0]!.id, "Sita")];
    const send = (list: object[]) => call("POST", `/events/${ev.id}/tickets`, buyer.token, { tickets: list, returnTo: "https://ruxstar.com/tickets" });
    expect((await send([{ ...tickets[0], username: "nobody_here_1" }])).json().error.details[0].path).toBe("body/tickets/0/username");
    expect((await send([{ ...tickets[0], username: buyer.username }])).statusCode).toBeGreaterThanOrEqual(400);
    const placed = (await send(tickets)).json().data;
    expect(await stack.db.notifications.countDocuments({ userId: friend.userId })).toBe(0);
    expect((await call("GET", `/events/orders/${placed.order.id}`, friend.token)).statusCode).toBe(404);
    const url = new URL(placed.checkoutUrl);
    await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });

    expect(await stack.db.notifications.findOne({ userId: friend.userId })).toMatchObject({ title: "You got a ticket for Sunburn Nights", link: { screen: "event_order" } });
    const theirs = (await call("GET", "/events/orders", friend.token)).json().data;
    expect(theirs).toMatchObject([{ id: placed.order.id, sharedBy: "Ravi", canCancel: false, price: { total: 0 }, tickets: [{ name: "Meena" }], lines: [{ quantity: 1 }], invoices: [] }]);
    expect(theirs[0].tickets).toHaveLength(1);
    expect(theirs[0].tickets[0].qr).toMatch(/^RX1/);
    expect((await call("POST", `/events/orders/${placed.order.id}/cancel`, friend.token)).statusCode).toBe(404);
    expect((await call("GET", `/events/${ev.id}`, friend.token)).json().data.myOrders).toMatchObject([{ id: placed.order.id, tickets: 1 }]);

    const mine = (await call("GET", `/events/orders/${placed.order.id}`, buyer.token)).json().data;
    expect(mine).toMatchObject({ sharedBy: null, canCancel: true, tickets: [{ sharedWith: null }, { sharedWith: { name: "Meena" } }, { sharedWith: null }] });
    const path = `/events/orders/${placed.order.id}/tickets/${mine.tickets[2].id}/share`;
    expect((await call("POST", path, friend.token, { username: later.username })).statusCode).toBe(404);
    for (let i = 0; i < 2; i++) expect((await call("POST", path, buyer.token, { username: later.username })).statusCode).toBe(200);
    expect(await stack.db.notifications.countDocuments({ userId: later.userId })).toBe(1);
    expect((await call("DELETE", path, buyer.token)).json().data.tickets[2].sharedWith).toBeNull();
    expect((await call("GET", "/events/orders", later.token)).json().data).toEqual([]);

    expect((await call("POST", `/events/orders/${placed.order.id}/cancel`, buyer.token)).statusCode).toBe(200);
    expect(await stack.db.notifications.findOne({ userId: friend.userId, title: /^Ticket cancelled/ })).toBeTruthy();
  });

  it("tells people about new events in their city once, until they turn it off", async () => {
    const fan = await person();
    const elsewhere = await person();
    const alert = (await call("POST", "/events/alerts", fan.token, { city: "hyderabad " })).json().data;
    expect((await call("POST", "/events/alerts", fan.token, { city: "Hyderabad" })).json().data.id).toBe(alert.id);
    await call("POST", "/events/alerts", elsewhere.token, { city: "Pune" });
    await event();
    await expect.poll(() => stack.db.notifications.countDocuments({ userId: fan.userId })).toBe(1);
    expect(await stack.db.notifications.countDocuments({ userId: elsewhere.userId })).toBe(0);
    expect((await call("DELETE", `/events/alerts/${alert.id}`, elsewhere.token)).statusCode).toBe(200);
    expect((await call("GET", "/events/alerts", fan.token)).json().data).toHaveLength(1);
    await call("DELETE", `/events/alerts/${alert.id}`, fan.token);
    await event();
    await new Promise((r) => setTimeout(r, 300));
    expect(await stack.db.notifications.countDocuments({ userId: fan.userId })).toBe(1);
  });

  it("filters by college, day and price", async () => {
    const free = await event();
    const paid = await event(20_000);
    const college = new ObjectId();
    await stack.db.institutions.insertOne({ _id: college, name: "Osmania College", city: "Hyderabad", status: "verified", ...stamp() } as never);
    const club = new ObjectId();
    await stack.db.communities.insertOne({ _id: club, name: "OU", slug: `ou${n}`, status: "live", ...stamp() } as never);
    await stack.db.events.updateOne({ _id: new ObjectId(free.id) }, { $set: { community: { id: club, institutionId: college, kind: "college", name: "OU", slug: "ou" } }, $unset: { businessId: "" } });
    const ids = async (q: string) => (await call("GET", `/events?${q}`, owner.token)).json().data.map((e: { id: string }) => e.id);
    expect(await ids(`institutionId=${college.toHexString()}`)).toEqual([free.id]);
    expect(await ids("price=free")).toEqual([free.id]);
    expect(await ids("price=paid")).toEqual([paid.id]);
    const day = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + offset * DAY));
    expect(await ids(`from=${day(3)}&to=${day(3)}`)).toHaveLength(2);
    expect(await ids(`to=${day(1)}`)).toEqual([]);
    expect(await ids(`from=${day(6)}`)).toEqual([]);
    expect((await call("GET", "/events/colleges", owner.token)).json().data).toEqual([{ id: college.toHexString(), name: "Osmania College", city: "Hyderabad" }]);
  });
});
