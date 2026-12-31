import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import jsqr from "jsqr";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// The app first: the modules' order files import each other through it.
import { signIn, startStack, web, type Stack } from "./helpers.js";
import { stamp, type BusinessDoc, type NotificationType, type ShopOrderDoc } from "../src/platform/db.js";
import { releaseShopShares } from "../src/modules/shop/orders.js";
import { shopLedger } from "../src/modules/shop/rules.js";
import { syncCollege } from "../src/modules/social/college-sync.js";
import { monthOf, runInstitutionShares } from "../src/modules/social/institution-shares.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

describe("colleges", () => {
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
      db.institutions.deleteMany({}),
      db.institutionReps.deleteMany({}),
      db.institutionStudents.deleteMany({}),
      db.institutionShares.deleteMany({}),
      db.institutionStatements.deleteMany({}),
      db.institutionShareRules.deleteMany({}),
      db.ambassadors.deleteMany({}),
      db.welcomeKits.deleteMany({}),
      db.certificateIssuers.deleteMany({}),
      db.certificates.deleteMany({}),
      db.ledgerEntries.deleteMany({}),
      db.shopOrders.deleteMany({}),
      db.businesses.deleteMany({}),
      db.communities.deleteMany({}),
      db.communityMembers.deleteMany({}),
      db.clubMoney.deleteMany({}),
      db.posts.deleteMany({}),
      db.postMedia.deleteMany({}),
      db.platformSettings.deleteMany({ key: "institutions.shares.scannedTo" }),
    ]);
  });

  /** Writes carry an Idempotency-Key, as the apps send them. */
  const call = (base: string) => (method: Method, url: string, token?: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `${base}${url}`,
      headers: { ...web(token), ...(method === "GET" ? {} : { "idempotency-key": randomUUID() }) },
      payload,
    });
  const social = call("/v1/social");
  const rux = call("/v1/ruxstar");
  /** Their public profile; profiles need a username. */
  const profile = async (user: User) => {
    if (!(await stack.db.users.findOne({ _id: user.userId }))?.username) {
      await stack.db.users.updateOne({ _id: user.userId }, { $set: { username: `u${user.userId.toHexString().slice(-12)}` } });
    }
    const res = await call("/v1/account")("GET", `/profiles/${user.userId.toHexString()}`);
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
  const notes = (userId: ObjectId, type: NotificationType) => stack.db.notifications.find({ userId, type }).toArray();

  let names = 0;
  /** A verified institution with one verified representative. */
  const verified = async () => {
    const rep = await signIn(stack);
    const asked = await social("POST", "/institutions", rep.token, {
      name: `Sri Chaitanya Junior College ${++names}`,
      type: "college",
      city: "Hyderabad",
      address: "Madhapur, Hyderabad 500081",
      designation: "Principal",
      officialEmail: "principal@srichaitanya.example",
      proof: "Staff ID SCJC-0042, signed letter attached",
    });
    expect(asked.statusCode).toBe(201);
    const id: string = asked.json().data.id;
    expect((await rux("POST", `/institutions/${id}/verify`, admin.token)).statusCode).toBe(200);
    const repId = (await stack.db.institutionReps.findOne({ institutionId: new ObjectId(id), userId: rep.userId }))!._id.toHexString();
    expect((await rux("POST", `/institution-reps/${repId}/verify`, admin.token)).statusCode).toBe(200);
    const communityId = (await stack.db.institutions.findOne({ _id: new ObjectId(id) }))!.communityId!.toHexString();
    return { id, rep, communityId };
  };

  const link = async (institutionId: string, rep: User) => {
    const who = await signIn(stack);
    const asked = await social("POST", `/institutions/${institutionId}/join`, who.token, { rollNo: "21B81A0501", course: "MPC", year: 2 });
    expect(asked.statusCode).toBe(201);
    expect((await social("POST", `/institutions/${institutionId}/requests/${asked.json().data.id}/approve`, rep.token)).statusCode).toBe(200);
    return who;
  };

  /** A photo `user` uploaded with POST /social/media and hasn't used yet. */
  const upload = async (user: User) => {
    const _id = new ObjectId();
    const key = `posts/${_id.toHexString()}.webp`;
    await stack.db.postMedia.insertOne({ _id, userId: user.userId, postId: null, key, url: `https://media.test/${key}`, width: 800, height: 600, createdAt: new Date() });
    return _id.toHexString();
  };

  const roleIn = async (communityId: string, user: User) =>
    stack.db.communityMembers.findOne({ communityId: new ObjectId(communityId), userId: user.userId });

  describe("share rules", () => {
    let orderNo = 0;

    const business = async (location: { state: string; city: string; pincode: string | null }) => {
      const _id = new ObjectId();
      await stack.db.businesses.insertOne({
        _id,
        ownerId: new ObjectId(),
        module: "shop",
        type: "shop",
        name: `Shop ${_id.toHexString().slice(-4)}`,
        location: { doorNo: null, building: null, street: null, area: null, point: null, ...location },
        ...stamp(),
      } as unknown as BusinessDoc);
      return _id;
    };

    /** A delivered shop order from `businessId` with ₹100 commission, its share now due. */
    const shopOrder = async (customerId: ObjectId, businessId: ObjectId) => {
      const paidAt = new Date();
      const o = {
        _id: new ObjectId(),
        orderNo: ++orderNo,
        customerId,
        businessId,
        vendorId: new ObjectId(),
        status: "delivered",
        method: "pickup",
        lines: [],
        refunds: [],
        delivery: null,
        return: null,
        price: { items: 100_000, delivery: 0, discount: 0, coupon: null, commission: 10_000, platformFee: 500, total: 100_500 },
        payment: { gatewayOrderId: randomUUID(), paidAt },
        releaseAt: new Date(Date.now() - 1000),
        releasedAt: null,
        ...stamp(paidAt),
      } as unknown as ShopOrderDoc;
      await stack.db.shopOrders.insertOne(o);
      for (const entry of shopLedger("payment", o, paidAt)) await stack.db.ledgerEntries.insertOne(entry);
      expect(await releaseShopShares(stack.app, stack.db, { _id: o._id })).toBe(1);
      return o._id;
    };

    /** A refund out of commission Ruxstar had already released. */
    const lateRefund = async (orderId: ObjectId, commission: number) => {
      const txnId = `refund:${orderId.toHexString()}:${randomUUID()}`;
      const source = { type: "shop_order" as const, id: orderId };
      const at = new Date();
      await stack.db.ledgerEntries.insertOne({ txnId, kind: "refund", accountId: "ruxstar", bucket: "withdrawable", signedPaise: -commission, commission: -commission, source, at });
      await stack.db.ledgerEntries.insertOne({ txnId, kind: "refund", accountId: "gateway", bucket: "withdrawable", signedPaise: commission, source, at });
    };

    const run = () => runInstitutionShares(stack.app, stack.db, new Date());
    const shareOf = async (orderId: ObjectId) => stack.db.institutionShares.findOne({ kind: "share", "source.id": orderId });
    const rule = async (body: object) => {
      const res = await rux("POST", "/institution-share-rules", admin.token, body);
      expect(res.statusCode).toBe(201);
      return res.json().data as { id: string; version: number };
    };

    it("takes the most specific rule for the selling business, keeps every version, and books the rule with each share", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const madhapur = await business({ state: "Telangana", city: "Hyderabad", pincode: "500081" });
      const kondapur = await business({ state: "Telangana", city: "Hyderabad", pincode: "500084" });
      const warangal = await business({ state: "Telangana", city: "Warangal", pincode: null });
      const bengaluru = await business({ state: "Karnataka", city: "Bengaluru", pincode: "560001" });
      const pune = await business({ state: "Maharashtra", city: "Pune", pincode: "411001" });

      const stranger = await signIn(stack);
      expect((await rux("POST", "/institution-share-rules", stranger.token, { scope: "module", value: "shop", percent: 15 })).statusCode).toBe(403);
      const badPin = await rux("POST", "/institution-share-rules", admin.token, { scope: "pincode", value: "05008", percent: 15 });
      expect(badPin.statusCode).toBe(400);
      const noBusiness = await rux("POST", "/institution-share-rules", admin.token, { scope: "business", value: new ObjectId().toHexString(), percent: 15 });
      expect(noBusiness.statusCode).toBe(400);

      const shop = await rule({ scope: "module", value: "shop", percent: 15 });
      await rule({ scope: "state", value: "Karnataka", percent: 12 });
      await rule({ scope: "city", value: " hyderabad ", percent: 11 });
      const pin = await rule({ scope: "pincode", value: "500081", percent: 9 });
      const one = await rule({ scope: "business", value: madhapur.toHexString(), percent: 5, note: "Launch partner" });
      const twice = await rux("POST", "/institution-share-rules", admin.token, { scope: "city", value: "Hyderabad", percent: 30 });
      expect(twice.statusCode).toBe(409);

      const orders = {
        madhapur: await shopOrder(student.userId, madhapur),
        kondapur: await shopOrder(student.userId, kondapur),
        warangal: await shopOrder(student.userId, warangal),
        bengaluru: await shopOrder(student.userId, bengaluru),
        pune: await shopOrder(student.userId, pune),
      };
      expect((await run()).shares).toBe(5);
      const booked = async (orderId: ObjectId) => {
        const s = (await shareOf(orderId))!;
        return [s.percent, s.amount, s.rule ? [s.rule.scope, s.rule.value, s.rule.version] : null];
      };
      expect(await booked(orders.madhapur)).toEqual([5, 500, ["business", madhapur.toHexString(), 1]]);
      expect(await booked(orders.kondapur)).toEqual([11, 1_100, ["city", "hyderabad", 1]]);
      expect(await booked(orders.warangal)).toEqual([15, 1_500, ["module", "shop", 1]]);
      expect(await booked(orders.bengaluru)).toEqual([12, 1_200, ["state", "karnataka", 1]]);
      expect(await booked(orders.pune)).toEqual([15, 1_500, ["module", "shop", 1]]);

      const changed = await rux("PATCH", `/institution-share-rules/${one.id}`, admin.token, { percent: 6 });
      expect(changed.json().data).toMatchObject({ id: one.id, version: 2, percent: 6, note: "Launch partner", business: { id: madhapur.toHexString(), module: "shop" } });
      const later = await shopOrder(student.userId, madhapur);
      await run();
      expect(await booked(later)).toEqual([6, 600, ["business", madhapur.toHexString(), 2]]);
      expect(await booked(orders.madhapur)).toEqual([5, 500, ["business", madhapur.toHexString(), 1]]);

      const detail = (await rux("GET", `/institution-share-rules/${one.id}`, admin.token)).json().data;
      expect(detail.versions.map((v: { version: number; percent: number; endedAt: string | null }) => [v.version, v.percent, v.endedAt === null])).toEqual([
        [2, 6, true],
        [1, 5, false],
      ]);
      expect(await stack.db.auditLogs.countDocuments({ "target.id": new ObjectId(one.id), action: { $regex: "^institution_share_rule\\." } })).toBe(2);

      expect((await rux("DELETE", `/institution-share-rules/${one.id}`, admin.token)).statusCode).toBe(200);
      const after = await shopOrder(student.userId, madhapur);
      await run();
      expect(await booked(after)).toEqual([9, 900, ["pincode", "500081", 1]]);
      const current = (await rux("GET", "/institution-share-rules", admin.token)).json().data;
      expect(current.map((r: { scope: string }) => r.scope).sort()).toEqual(["city", "module", "pincode", "state"]);
      expect((await rux("GET", "/institution-share-rules?removed=true", admin.token)).json().data).toMatchObject([{ id: one.id, version: 2, removed: true }]);
      expect((await rux("GET", "/institution-share-rules", admin.token)).json().data.find((r: { id: string }) => r.id === shop.id)).toMatchObject({ version: 1 });

      const month = (await social("GET", `/institutions/${id}/statements/${monthOf(new Date())}`, rep.token)).json().data;
      expect(month.entries.find((e: { amount: number }) => e.amount === 900).rule).toEqual({ id: pin.id, scope: "pincode", value: "500081", version: 1 });
    });

    it("leaves purchases out under a 0% rule, ignores paused rules, and claws back at the percent the share was booked at", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const shop = await business({ state: "Telangana", city: "Hyderabad", pincode: "500081" });
      const rate = await rule({ scope: "module", value: "shop", percent: 30 });

      const first = await shopOrder(student.userId, shop);
      expect((await run()).shares).toBe(1);
      expect(await shareOf(first)).toMatchObject({ percent: 30, amount: 3_000, rule: { version: 1, scope: "module" } });

      await rux("PATCH", `/institution-share-rules/${rate.id}`, admin.token, { percent: 0 });
      const excluded = await shopOrder(student.userId, shop);
      expect((await run()).shares).toBe(0);
      expect(await shareOf(excluded)).toBeNull();

      await rux("PATCH", `/institution-share-rules/${rate.id}`, admin.token, { active: false });
      const fallback = await shopOrder(student.userId, shop);
      expect((await run()).shares).toBe(1);
      expect(await shareOf(fallback)).toMatchObject({ percent: 20, amount: 2_000, rule: null });

      await lateRefund(first, 5_000);
      await lateRefund(excluded, 5_000);
      expect(await run()).toMatchObject({ shares: 0, clawbacks: 1 });
      const back = await stack.db.institutionShares.findOne({ kind: "clawback" });
      expect(back).toMatchObject({ percent: 30, commission: -5_000, amount: -1_500, rule: { version: 1, scope: "module" } });
    });

    it("applies a rule only inside its effective dates and claws back at the percent booked at release", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const shop = await business({ state: "Telangana", city: "Hyderabad", pincode: "500081" });
      const yesterday = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      const tomorrow = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      await rule({ scope: "business", value: shop.toHexString(), percent: 50, effectiveFrom: tomorrow });
      await rule({ scope: "pincode", value: "500081", percent: 40, effectiveTo: yesterday });
      const current = await rule({ scope: "module", value: "shop", percent: 15, effectiveFrom: yesterday, effectiveTo: tomorrow });
      const inverted = await rux("POST", "/institution-share-rules", admin.token, {
        scope: "city",
        value: "Hyderabad",
        percent: 10,
        effectiveFrom: tomorrow,
        effectiveTo: yesterday,
      });
      expect(inverted.statusCode).toBe(400);

      const first = await shopOrder(student.userId, shop);
      expect((await run()).shares).toBe(1);
      expect(await shareOf(first)).toMatchObject({ percent: 15, amount: 1_500, rule: { version: 1, scope: "module", value: "shop" } });

      const changed = await rux("PATCH", `/institution-share-rules/${current.id}`, admin.token, { percent: 8, effectiveTo: null });
      expect(changed.json().data).toMatchObject({ version: 2, percent: 8, effectiveTo: null });
      const second = await shopOrder(student.userId, shop);
      expect((await run()).shares).toBe(1);
      expect(await shareOf(second)).toMatchObject({ percent: 8, amount: 800, rule: { version: 2 } });
      expect(await shareOf(first)).toMatchObject({ percent: 15, amount: 1_500, rule: { version: 1 } });

      const detail = (await rux("GET", `/institution-share-rules/${current.id}`, admin.token)).json().data;
      expect(detail.versions.map((v: { version: number; percent: number; effectiveTo: string | null }) => [v.version, v.percent, v.effectiveTo === null])).toEqual([
        [2, 8, true],
        [1, 15, false],
      ]);

      await lateRefund(first, 5_000);
      expect((await run()).clawbacks).toBe(1);
      expect(await stack.db.institutionShares.findOne({ kind: "clawback", "source.id": first })).toMatchObject({ percent: 15, amount: -750, rule: { version: 1 } });
    });
  });

  describe("campus ambassadors", () => {
    const pitch = "I run the coding club and know everyone on campus.";
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const until = inDays(365);
    /** Decides an application as the college's representative. */
    const answer = (id: string, applicationId: string, action: string, by: User, body: object) =>
      social("POST", `/institutions/${id}/ambassador-applications/${applicationId}/${action}`, by.token, body);

    it("apply as linked students, are endorsed by representatives, and are approved by the college for a term, one per position", async () => {
      const { id, rep, communityId } = await verified();
      const lead = await link(id, rep);
      const rival = await link(id, rep);
      const outsider = await signIn(stack);

      expect((await social("POST", `/institutions/${id}/ambassadors/apply`, outsider.token, { position: "event_lead", pitch })).statusCode).toBe(403);
      const applied = await social("POST", `/institutions/${id}/ambassadors/apply`, lead.token, { position: "event_lead", pitch });
      expect(applied.statusCode).toBe(201);
      const application = applied.json().data;
      expect(application).toMatchObject({ position: "event_lead", status: "applied", user: { id: lead.userId.toHexString() } });
      expect((await social("POST", `/institutions/${id}/ambassadors/apply`, lead.token, { position: "campus_lead", pitch })).statusCode).toBe(409);
      expect(await notes(rep.userId, "institution.ambassador_applied")).toMatchObject([{ link: { screen: "institution_ambassadors", id } }]);
      const second = (await social("POST", `/institutions/${id}/ambassadors/apply`, rival.token, { position: "event_lead", pitch })).json().data;

      expect((await social("GET", `/institutions/${id}/ambassador-applications`, lead.token)).statusCode).toBe(403);
      expect((await social("GET", `/institutions/${id}/ambassador-applications`, rep.token)).json().data).toHaveLength(2);
      await social("POST", `/institutions/${id}/ambassador-applications/${application.id}/endorse`, rep.token);
      const endorsed = await social("POST", `/institutions/${id}/ambassador-applications/${application.id}/endorse`, rep.token);
      expect(endorsed.json().data.endorsements).toMatchObject([{ user: { id: rep.userId.toHexString() } }]);

      expect((await rux("POST", `/ambassadors/${application.id}/approve`, (await signIn(stack)).token)).statusCode).toBe(403);
      expect((await rux("POST", `/ambassadors/${application.id}/approve`, admin.token)).statusCode).toBe(409);
      expect((await rux("POST", `/ambassadors/${application.id}/reject`, admin.token, { reason: "Not for us." })).statusCode).toBe(409);
      expect((await answer(id, application.id, "approve", lead, { until })).statusCode).toBe(403);
      const elsewhere = await verified();
      expect((await answer(id, application.id, "approve", elsewhere.rep, { until })).statusCode).toBe(403);
      expect((await answer(elsewhere.id, application.id, "approve", elsewhere.rep, { until })).statusCode).toBe(404);
      for (const wrong of [inDays(-1), inDays(4 * 365), "2027-02-30"]) expect((await answer(id, application.id, "approve", rep, { until: wrong })).statusCode).toBe(400);
      const approved = await answer(id, application.id, "approve", rep, { until });
      expect(approved.json().data).toMatchObject({ status: "approved", termEndsAt: new Date(`${until}T23:59:59.999+05:30`).toISOString() });
      expect((await answer(id, application.id, "approve", rep, { until })).statusCode).toBe(409);
      expect(await notes(lead.userId, "institution.ambassador_approved")).toHaveLength(1);
      expect(await roleIn(communityId, lead)).toMatchObject({ role: "poster", ambassador: true });

      const taken = await answer(id, second.id, "approve", rep, { until });
      expect(taken.statusCode).toBe(409);
      expect(taken.json().error.message).toBe("Someone is already its event lead. Remove them first.");
      expect((await social("POST", `/institutions/${id}/ambassadors/apply`, (await link(id, rep)).token, { position: "event_lead", pitch })).statusCode).toBe(409);

      const rejected = await answer(id, second.id, "reject", rep, { reason: "We picked someone else." });
      expect(rejected.json().data).toMatchObject({ status: "rejected", reason: "We picked someone else." });
      expect(await notes(rival.userId, "institution.ambassador_rejected")).toMatchObject([{ body: "We picked someone else." }]);
      const again = (await social("POST", `/institutions/${id}/ambassadors/apply`, rival.token, { position: "campus_lead", pitch })).json().data;
      expect((await answer(id, again.id, "approve", rep, { until })).statusCode).toBe(200);
      expect(await roleIn(communityId, rival)).toMatchObject({ role: "member" });

      const community = (await social("GET", `/communities/${communityId}`, outsider.token)).json().data;
      expect(community.ambassadors.map((a: { position: string; user: { id: string } }) => [a.position, a.user.id])).toEqual([
        ["campus_lead", rival.userId.toHexString()],
        ["event_lead", lead.userId.toHexString()],
      ]);
      expect((await social("GET", `/institutions/${id}/ambassadors`)).json().data).toHaveLength(2);
      const name = (await stack.db.institutions.findOne({ _id: new ObjectId(id) }))!.name;
      expect((await profile(lead)).ambassador).toEqual({ position: "event_lead", college: { id, name, communityId } });
      expect((await call("/v1/account")("GET", "/me", lead.token)).json().data.ambassador).toEqual({ position: "event_lead", college: { id, name, communityId } });
      expect((await profile(outsider)).ambassador).toBeNull();
      expect((await rux("POST", `/ambassadors/${second.id}/remove`, admin.token, { reason: "Nope" })).statusCode).toBe(400);
      expect((await rux("GET", `/ambassadors?status=approved&institutionId=${id}`, admin.token)).json().data).toHaveLength(2);
    });

    it("are picked by a representative without applying, and end with their term", async () => {
      const { id, rep, communityId } = await verified();
      const student = await link(id, rep);
      const next = await link(id, rep);
      const pick = (who: User, position: string, by = rep) => social("POST", `/institutions/${id}/ambassadors`, by.token, { userId: who.userId.toHexString(), position, until });
      expect((await pick(next, "event_lead", student)).statusCode).toBe(403);
      expect((await pick(await signIn(stack), "event_lead")).statusCode).toBe(409);
      const waiting = (await social("POST", `/institutions/${id}/ambassadors/apply`, student.token, { position: "campus_lead", pitch })).json().data;
      const picked = await pick(student, "event_lead");
      expect(picked.statusCode).toBe(201);
      expect(picked.json().data).toMatchObject({ position: "event_lead", status: "approved", user: { id: student.userId.toHexString() } });
      expect(await stack.db.ambassadors.findOne({ _id: new ObjectId(waiting.id as string) })).toMatchObject({ status: "withdrawn" });
      expect(await notes(student.userId, "institution.ambassador_approved")).toHaveLength(1);
      expect((await pick(next, "event_lead")).statusCode).toBe(409);
      expect((await pick(student, "business_lead")).statusCode).toBe(409);

      const later = inDays(500);
      const extended = await social("PUT", `/institutions/${id}/ambassador-applications/${picked.json().data.id}/term`, rep.token, { until: later });
      expect(extended.json().data.termEndsAt).toBe(new Date(`${later}T23:59:59.999+05:30`).toISOString());

      await stack.db.ambassadors.updateOne({ userId: student.userId, status: "approved" }, { $set: { termEndsAt: new Date(Date.now() - 1000) } });
      expect((await social("GET", `/communities/${communityId}`)).json().data.ambassadors).toEqual([]);
      expect(await roleIn(communityId, student)).toMatchObject({ role: "poster" });
      await runInstitutionShares(stack.app, stack.db);
      expect(await stack.db.ambassadors.findOne({ userId: student.userId, position: "event_lead" })).toMatchObject({ status: "ended" });
      expect(await roleIn(communityId, student)).toMatchObject({ role: "member" });
      expect((await pick(next, "event_lead")).statusCode).toBe(201);

      const removed = await answer(id, (await stack.db.ambassadors.findOne({ userId: next.userId }))!._id.toHexString(), "remove", rep, { reason: "Asked to step down." });
      expect(removed.json().data).toMatchObject({ status: "removed", reason: "Asked to step down." });
    });

    it("hand over to another student in one step, only inside their own college", async () => {
      const { id, rep, communityId } = await verified();
      const other = await verified();
      const [old, next] = [await link(id, rep), await link(id, rep)];
      const pick = (who: User, by: User, college = id, replaces?: string, position = "event_lead") =>
        social("POST", `/institutions/${college}/ambassadors`, by.token, { userId: who.userId.toHexString(), position, until, ...(replaces ? { replaces } : {}) });
      const held = (await pick(old, rep)).json().data.id as string;

      expect((await pick(next, other.rep, id, held)).statusCode).toBe(403);
      expect((await pick(await link(other.id, other.rep), other.rep, other.id, held)).statusCode).toBe(404);
      expect((await pick(await link(other.id, other.rep), rep, id, held)).statusCode).toBe(409);
      expect((await pick(next, rep, id, held, "campus_lead")).statusCode).toBe(409);
      expect((await pick(old, rep, id, held)).statusCode).toBe(409);
      expect(await stack.db.ambassadors.findOne({ _id: new ObjectId(held) })).toMatchObject({ status: "approved" });

      const both = await Promise.all([pick(next, rep, id, held), pick(next, rep, id, held)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(await stack.db.ambassadors.findOne({ _id: new ObjectId(held) })).toMatchObject({ status: "ended", endedAt: expect.any(Date) });
      expect(await stack.db.ambassadors.countDocuments({ institutionId: new ObjectId(id), status: "approved" })).toBe(1);
      expect(await roleIn(communityId, old)).toMatchObject({ role: "member" });
      expect(await roleIn(communityId, next)).toMatchObject({ role: "poster", ambassador: true });
      expect(await notes(old.userId, "institution.ambassador_removed")).toHaveLength(1);
      expect(await notes(next.userId, "institution.ambassador_approved")).toHaveLength(1);
    });

    it("lose the poster role when removed or when their link ends, never touching admins or posters the admins made", async () => {
      const { id, rep, communityId } = await verified();
      const creator = await link(id, rep);
      const leaver = await link(id, rep);
      const chosen = await link(id, rep);
      const approve = async (user: User, position: string) => {
        const applied = (await social("POST", `/institutions/${id}/ambassadors/apply`, user.token, { position, pitch })).json().data;
        expect((await answer(id, applied.id, "approve", rep, { until })).statusCode).toBe(200);
        return applied.id as string;
      };
      const creatorId = await approve(creator, "content_creator");
      await approve(leaver, "event_lead");
      expect(await roleIn(communityId, leaver)).toMatchObject({ role: "poster", ambassador: true });

      expect((await social("PUT", `/communities/${communityId}/members/${chosen.userId.toHexString()}/role`, rep.token, { role: "poster" })).statusCode).toBe(200);
      await syncCollege(stack.db, (await stack.db.communities.findOne({ _id: new ObjectId(communityId) }))!, new ObjectId(id));
      expect((await roleIn(communityId, chosen))?.role).toBe("poster");
      expect((await roleIn(communityId, rep))?.role).toBe("admin");

      const removed = await rux("POST", `/ambassadors/${creatorId}/remove`, admin.token, { reason: "Stopped posting for the college." });
      expect(removed.json().data).toMatchObject({ status: "removed", reason: "Stopped posting for the college." });
      expect(await roleIn(communityId, creator)).toMatchObject({ role: "member" });
      expect((await roleIn(communityId, creator))?.ambassador).toBeUndefined();
      expect(await notes(creator.userId, "institution.ambassador_removed")).toHaveLength(1);

      expect((await social("POST", `/institutions/${id}/leave`, leaver.token)).statusCode).toBe(200);
      expect(await stack.db.ambassadors.findOne({ userId: leaver.userId })).toMatchObject({ status: "ended" });
      expect((await social("GET", `/communities/${communityId}`, rep.token)).json().data.ambassadors).toEqual([]);
      expect((await profile(leaver)).ambassador).toBeNull();
      expect((await roleIn(communityId, chosen))?.role).toBe("poster");
    });
  });

  describe("club budgets", () => {
    it("are given by the college and spent by its heads, and nobody from another college sees them", async () => {
      const { id, rep } = await verified();
      const other = await verified();
      const [head, member] = [await link(id, rep), await link(id, rep)];
      const club = (await social("POST", `/institutions/${id}/clubs`, rep.token, { name: "Robotics Club 202" })).json().data.id as string;
      expect((await social("PUT", `/communities/${club}/heads`, rep.token, { userIds: [head.userId.toHexString()] })).statusCode).toBe(200);
      const budget = (by: User) => social("GET", `/communities/${club}/budget`, by.token);
      const add = (by: User, kind: string, amount: number, note = "Motors and wheels") => social("POST", `/communities/${club}/budget/entries`, by.token, { kind, amount, note });

      const theirStudent = await link(other.id, other.rep);
      for (const stranger of [other.rep, theirStudent, member, await signIn(stack)]) {
        expect((await budget(stranger)).statusCode).toBe(403);
        expect((await social("GET", `/communities/${club}/budget/entries`, stranger.token)).statusCode).toBe(403);
        expect((await add(stranger, "spent", 1_000)).statusCode).toBe(403);
      }
      expect((await add(head, "budget", 5_000_00)).statusCode).toBe(403);
      expect((await add(rep, "budget", 5_000_00, "First term")).json().data).toEqual({ budget: 500_000, spent: 0, left: 500_000, canGive: true });
      expect((await add(head, "spent", 5_200_00)).json().data).toEqual({ budget: 500_000, spent: 520_000, left: -20_000, canGive: false });
      expect((await add(head, "spent", 50)).statusCode).toBe(400);

      const lines = (await social("GET", `/communities/${club}/budget/entries`, head.token)).json().data;
      expect(lines.map((l: { kind: string; canRemove: boolean }) => [l.kind, l.canRemove])).toEqual([["spent", true], ["budget", false]]);
      const off = (by: User, line: string) => social("DELETE", `/communities/${club}/budget/entries/${line}`, by.token);
      expect((await off(head, lines[1].id)).statusCode).toBe(403);
      expect((await off(other.rep, lines[0].id)).statusCode).toBe(403);
      expect((await off(head, lines[0].id)).json().data).toMatchObject({ spent: 0, left: 500_000 });
      expect((await off(head, lines[0].id)).json().data).toMatchObject({ spent: 0, left: 500_000 });
      expect(await stack.db.auditLogs.countDocuments({ action: "club_budget.remove", "target.id": new ObjectId(club) })).toBe(1);

      expect((await social("POST", `/institutions/${id}/leave`, head.token)).statusCode).toBe(200);
      expect((await budget(head)).statusCode).toBe(403);
    });
  });

  describe("welcome kit", () => {
    it("is drafted with a QR code when Ruxstar verifies the college, and approving it posts the announcement", async () => {
      const { id, rep, communityId } = await verified();
      const student = await link(id, rep);
      const kit = (await stack.db.welcomeKits.findOne({ institutionId: new ObjectId(id) }))!;
      expect(kit).toMatchObject({ status: "draft", link: `${stack.app.config.siteUrl}/communities/${communityId}` });
      const png = stack.media.get(kit.qr.key)!;
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: kit.qr.width, height: kit.qr.width });
      const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      // jsqr is CommonJS: its function is the module and its `default`.
      expect(jsqr.default(new Uint8ClampedArray(data), info.width, info.height)?.data).toBe(kit.link);

      expect((await social("GET", `/institutions/${id}/welcome-kit`, rep.token)).statusCode).toBe(404);
      const draft = (await rux("GET", `/institutions/${id}/welcome-kit`, admin.token)).json().data;
      expect(draft.qr.url).toBe(`https://media.test/${kit.qr.key}`);
      expect(draft.announcement).toContain(draft.link);

      const announcement = "Welcome to our college community on Ruxstar. Scan the QR code on the notice board to join.";
      expect((await rux("PUT", `/institutions/${id}/welcome-kit`, admin.token, { announcement })).json().data.announcement).toBe(announcement);
      const photoId = await upload(admin);
      const withPoster = (await rux("POST", `/institutions/${id}/welcome-kit/poster`, admin.token, { photoId })).json().data;
      expect(withPoster.poster).toMatchObject({ url: `https://media.test/posts/${photoId}.webp` });
      expect((await stack.db.postMedia.findOne({ _id: new ObjectId(photoId) }))!.postId).toEqual(kit._id);
      const reel = await rux("POST", `/institutions/${id}/welcome-kit/reel`, admin.token, { url: "https://instagram.com/reel/abc" });
      expect(reel.json().data.reelUrl).toBe("https://instagram.com/reel/abc");

      expect((await rux("POST", `/institutions/${id}/welcome-kit/send`, admin.token)).json().data.status).toBe("ready");
      expect(await notes(rep.userId, "institution.welcome_kit_ready")).toMatchObject([{ link: { screen: "institution_welcome_kit", id } }]);
      const changes = await social("POST", `/institutions/${id}/welcome-kit/request-changes`, rep.token, { note: "Use our logo colours." });
      expect(changes.json().data).toMatchObject({ status: "changes", note: "Use our logo colours." });
      expect(await notes(admin.userId, "institution.welcome_kit_changes")).toMatchObject([{ link: { screen: "console_institution", id } }]);
      expect((await social("POST", `/institutions/${id}/welcome-kit/approve`, rep.token)).statusCode).toBe(409);

      await rux("POST", `/institutions/${id}/welcome-kit/send`, admin.token);
      const approved = (await social("POST", `/institutions/${id}/welcome-kit/approve`, rep.token)).json().data;
      expect(approved).toMatchObject({ status: "approved", decidedBy: { id: rep.userId.toHexString() } });
      const post = (await stack.db.posts.findOne({ _id: new ObjectId(approved.postId) }))!;
      expect(post).toMatchObject({ communityId: new ObjectId(communityId), authorId: rep.userId, text: announcement, status: "live", visibility: "public", announcement: true });
      expect(post.media.map((m) => m.key)).toEqual([withPoster.poster.url.replace("https://media.test/", "")]);
      await vi.waitFor(async () => expect(await notes(student.userId, "community.announcement")).toMatchObject([{ link: { screen: "post", id: approved.postId } }]));
      expect(await notes(rep.userId, "community.announcement")).toEqual([]);
      const listed = (await social("GET", `/communities/${communityId}/announcements`, student.token)).json().data;
      expect(listed.map((p: { id: string; announcement: boolean }) => [p.id, p.announcement])).toEqual([[approved.postId, true]]);
      expect((await rux("PUT", `/institutions/${id}/welcome-kit`, admin.token, { announcement })).statusCode).toBe(409);
      expect((await social("POST", `/institutions/${id}/welcome-kit/approve`, rep.token)).statusCode).toBe(409);

      const posterKey = post.media[0]!.key;
      stack.media.set(posterKey, Buffer.from("poster"));
      expect((await social("DELETE", `/posts/${approved.postId}`, rep.token)).statusCode).toBe(200);
      expect(stack.media.has(posterKey)).toBe(true);
    });

  });

  describe("certificates", () => {
    it("are issued to the college's students, now or before, shown when they choose, verified by anyone and revoked", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const former = await link(id, rep);
      await social("POST", `/institutions/${id}/leave`, former.token);
      const outsider = await signIn(stack);

      const issuer = await social("POST", `/institutions/${id}/certificate-issuers`, rep.token, { name: "Department of CSE", logoId: await upload(rep) });
      expect(issuer.statusCode).toBe(201);
      const issuerId = issuer.json().data.id;
      expect((await social("POST", `/institutions/${id}/certificate-issuers`, rep.token, { name: "department of cse" })).statusCode).toBe(409);
      expect((await social("POST", `/institutions/${id}/certificate-issuers`, student.token, { name: "Coding Club" })).statusCode).toBe(403);

      const issue = (user: User, overrides: object = {}) =>
        social("POST", `/institutions/${id}/certificates`, rep.token, {
          issuerId,
          userId: user.userId.toHexString(),
          title: "Hackathon winner",
          description: "First place at CodeFest 2026.",
          issuedOn: "2026-03-14",
          ...overrides,
        });
      expect((await issue(outsider)).statusCode).toBe(400);
      expect((await issue(student, { issuedOn: "2099-01-01" })).statusCode).toBe(400);
      expect((await issue(student, { issuedOn: "2026-02-30" })).statusCode).toBe(400);
      expect((await issue(former)).statusCode).toBe(201);
      const made = await issue(student, { fileId: await upload(rep) });
      expect(made.statusCode).toBe(201);
      const certificate = made.json().data;
      expect(certificate).toMatchObject({ status: "valid", shown: false, issuer: { id: issuerId, name: "Department of CSE" }, college: { id } });
      expect(certificate.credentialId).toMatch(/^RX-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(certificate.file).not.toBeNull();
      expect(await notes(student.userId, "institution.certificate_issued")).toMatchObject([{ link: { screen: "certificates", id: certificate.id } }]);

      const mine = (await social("GET", "/me/certificates", student.token)).json().data;
      expect(mine).toMatchObject([{ id: certificate.id, shown: false }]);
      expect((await profile(student)).certificates).toEqual([]);
      expect((await social("PATCH", `/me/certificates/${certificate.id}`, former.token, { shown: true })).statusCode).toBe(404);
      expect((await social("PATCH", `/me/certificates/${certificate.id}`, student.token, { shown: true })).json().data.shown).toBe(true);
      expect((await profile(student)).certificates).toMatchObject([{ credentialId: certificate.credentialId, title: "Hackathon winner" }]);
      const me = (await call("/v1/account")("GET", "/me", student.token)).json().data;
      expect(me).toMatchObject({ id: student.userId.toHexString(), ambassador: null });
      expect(me.certificates).toEqual((await profile(student)).certificates);
      expect((await call("/v1/account")("GET", "/me", former.token)).json().data.certificates).toEqual([]);

      const check = await social("GET", `/certificates/verify/${certificate.credentialId.toLowerCase()}`);
      expect(check.statusCode).toBe(200);
      expect(check.json().data).toMatchObject({ status: "valid", title: "Hackathon winner", college: { id }, issuer: { name: "Department of CSE" }, issuedOn: "2026-03-14", revokedAt: null });
      expect((await social("GET", "/certificates/verify/RX-0000-0000-0000")).statusCode).toBe(404);

      expect((await social("POST", `/institutions/${id}/certificates/${certificate.id}/revoke`, student.token, { reason: "Issued by mistake." })).statusCode).toBe(403);
      expect((await social("POST", `/institutions/${id}/certificates/${certificate.id}/revoke`, rep.token, { reason: "Oops" })).statusCode).toBe(400);
      const revoked = await social("POST", `/institutions/${id}/certificates/${certificate.id}/revoke`, rep.token, { reason: "Issued by mistake." });
      expect(revoked.json().data).toMatchObject({ status: "revoked", revokeReason: "Issued by mistake." });
      expect((await social("POST", `/institutions/${id}/certificates/${certificate.id}/revoke`, rep.token, { reason: "Again." })).statusCode).toBe(409);
      expect((await social("GET", `/certificates/verify/${certificate.credentialId}`)).json().data).toMatchObject({ status: "revoked", revokedAt: expect.any(String) });
      expect((await social("GET", "/me/certificates", student.token)).json().data).toEqual([]);
      expect((await profile(student)).certificates).toEqual([]);
      expect((await social("GET", `/institutions/${id}/certificates?status=revoked`, rep.token)).json().data).toHaveLength(1);
      expect((await social("GET", `/institutions/${id}/certificates?userId=${former.userId.toHexString()}`, rep.token)).json().data).toHaveLength(1);
    });
  });
});
