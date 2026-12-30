import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The app first: the modules' order files import each other through it.
import { JOB_TOKEN, signIn, startStack, web, type Stack } from "./helpers.js";
import { stamp, type EventOrderDoc, type NotificationType, type ShopOrderDoc, type TurfBookingDoc } from "../src/platform/db.js";
import { forgetStats } from "../src/modules/ruxstar/stats.js";
import { releaseShopShares } from "../src/modules/shop/orders.js";
import { shopLedger } from "../src/modules/shop/rules.js";
import { migrateCommunities } from "../src/modules/social/communities.js";
import { monthOf, runInstitutionShares } from "../src/modules/social/institution-shares.js";
import { releaseTurfShares } from "../src/modules/turf/orders.js";
import { turfLedger } from "../src/modules/turf/rules.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const DAY_MS = 24 * 60 * 60_000;

describe("institutions", () => {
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
      db.institutionPayouts.deleteMany({}),
      db.ledgerEntries.deleteMany({}),
      db.shopOrders.deleteMany({}),
      db.turfBookings.deleteMany({}),
      db.eventOrders.deleteMany({}),
      db.communities.deleteMany({}),
      db.communityMembers.deleteMany({}),
      db.clubProposals.deleteMany({}),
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
  const notes = (userId: ObjectId, type: NotificationType) => stack.db.notifications.find({ userId, type }).toArray();

  const page = {
    name: "Sri Chaitanya Junior College",
    type: "college",
    city: "Hyderabad",
    address: "Madhapur, Hyderabad 500081",
    designation: "Principal",
    officialEmail: "principal@srichaitanya.example",
    proof: "Staff ID SCJC-0042, signed letter attached",
  };

  const ask = async (asker: User, overrides: object = {}) => {
    const res = await social("POST", "/institutions", asker.token, { ...page, ...overrides });
    expect(res.statusCode).toBe(201);
    return res.json().data as { id: string; status: string; me: { representative: string | null } };
  };
  /** A photo `user` uploaded with POST /social/media and hasn't used yet. */
  const upload = async (user: User) => {
    const _id = new ObjectId();
    const key = `posts/${_id.toHexString()}.webp`;
    await stack.db.postMedia.insertOne({ _id, userId: user.userId, postId: null, key, url: `https://media.test/${key}`, width: 800, height: 600, createdAt: new Date() });
    return _id.toHexString();
  };
  /** What a photo is used by, or null while it is free. */
  const usedBy = async (photoId: string) => (await stack.db.postMedia.findOne({ _id: new ObjectId(photoId) }))!.postId?.toHexString() ?? null;

  const repIdOf = async (institutionId: string, userId: ObjectId) =>
    (await stack.db.institutionReps.findOne({ institutionId: new ObjectId(institutionId), userId }))!._id.toHexString();

  /** A verified institution with one verified representative. */
  const verified = async (overrides: object = {}) => {
    const rep = await signIn(stack);
    const { id } = await ask(rep, overrides);
    expect((await rux("POST", `/institutions/${id}/verify`, admin.token)).statusCode).toBe(200);
    expect((await rux("POST", `/institution-reps/${await repIdOf(id, rep.userId)}/verify`, admin.token)).statusCode).toBe(200);
    return { id, rep };
  };

  const link = async (institutionId: string, rep: User, student?: User) => {
    const who = student ?? (await signIn(stack));
    const asked = await social("POST", `/institutions/${institutionId}/join`, who.token, { rollNo: "21B81A0501", course: "MPC", year: 2 });
    expect(asked.statusCode).toBe(201);
    const approved = await social("POST", `/institutions/${institutionId}/requests/${asked.json().data.id}/approve`, rep.token);
    expect(approved.statusCode).toBe(200);
    return who;
  };

  // Purchases, as the modules leave them in the ledger.

  let orderNo = 0;

  /** A delivered shop order its customer paid at `paidAt`, its share now due. Prices in paise. */
  const shopOrder = async (customerId: ObjectId, paidAt: Date, { commission = 10_000, platformFee = 500, ruxstarCoupon = 0 } = {}) => {
    const items = 100_000;
    const o = {
      _id: new ObjectId(),
      orderNo: ++orderNo,
      customerId,
      vendorId: new ObjectId(),
      status: "delivered",
      method: "pickup",
      lines: [],
      refunds: [],
      delivery: null,
      return: null,
      price: {
        items,
        delivery: 0,
        discount: ruxstarCoupon,
        coupon: ruxstarCoupon ? { code: "RUX10", fundedBy: "ruxstar" } : null,
        commission,
        platformFee,
        total: items + platformFee - ruxstarCoupon,
      },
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

  /** A turf booking of `dates` past slots, each ₹900 to the ground, ₹100 commission and a ₹10 platform fee. */
  const turfBooking = async (customerId: ObjectId, paidAt: Date, dates = 2) => {
    const ended = Date.now() - 60 * 60_000;
    const booking = {
      _id: new ObjectId(),
      orderNo: ++orderNo,
      customerId,
      vendorId: new ObjectId(),
      status: "confirmed",
      occurrences: Array.from({ length: dates }, (_, i) => ({
        n: i + 1,
        startAt: new Date(ended - (i + 1) * DAY_MS - 60 * 60_000),
        endAt: new Date(ended - (i + 1) * DAY_MS),
        status: "booked",
        vendorShare: 90_000,
        ruxstarShare: 11_000,
        platformFee: 1_000,
        cancellation: null,
        releasedAt: null,
      })),
      price: { total: dates * 101_000 },
      payment: { paidAt },
      releaseAt: new Date(ended - dates * DAY_MS),
      ...stamp(paidAt),
    } as unknown as TurfBookingDoc;
    await stack.db.turfBookings.insertOne(booking);
    for (const entry of turfLedger(booking, paidAt, { kind: "payment" })) await stack.db.ledgerEntries.insertOne(entry);
    expect(await releaseTurfShares(stack.app, stack.db, { _id: booking._id })).toBe(dates);
    return booking._id;
  };

  /** A refund out of commission Ruxstar had already released, as a later post-release refund would book it. */
  const lateRefund = async (orderId: ObjectId, commission: number) => {
    const txnId = `refund:${orderId.toHexString()}:${randomUUID()}`;
    const source = { type: "shop_order" as const, id: orderId };
    const at = new Date();
    await stack.db.ledgerEntries.insertOne({ txnId, kind: "refund", accountId: "ruxstar", bucket: "withdrawable", signedPaise: -commission, commission: -commission, source, at });
    await stack.db.ledgerEntries.insertOne({ txnId, kind: "refund", accountId: "gateway", bucket: "withdrawable", signedPaise: commission, source, at });
  };

  const run = (now = new Date()) => runInstitutionShares(stack.app, stack.db, now);
  const earnings = async (id: string, rep: User) => (await social("GET", `/institutions/${id}/earnings`, rep.token)).json().data;
  const ago = (ms: number) => new Date(Date.now() - ms);

  describe("pages", () => {
    it("keeps a page hidden until Ruxstar verifies it, and tells its asker either way", async () => {
      const asker = await signIn(stack);
      const stranger = await signIn(stack);
      const made = await ask(asker);
      expect(made).toMatchObject({ status: "pending", me: { representative: "pending" } });

      expect((await social("GET", `/institutions/${made.id}`, stranger.token)).statusCode).toBe(404);
      expect((await social("GET", `/institutions/${made.id}`, asker.token)).statusCode).toBe(200);
      expect((await social("GET", "/institutions?q=sri")).json().data).toEqual([]);
      expect((await social("POST", `/institutions/${made.id}/join`, stranger.token, {})).statusCode).toBe(404);

      expect((await rux("GET", "/institutions", stranger.token)).statusCode).toBe(403);
      const queue = (await rux("GET", "/institutions", admin.token)).json().data;
      expect(queue.map((i: { id: string }) => i.id)).toEqual([made.id]);
      const detail = (await rux("GET", `/institutions/${made.id}`, admin.token)).json().data;
      expect(detail.representatives).toMatchObject([{ designation: "Principal", proof: page.proof, status: "pending" }]);
      expect(detail).toMatchObject({ sharePercent: 20, windowDays: 730, balance: { pending: 0, available: 0, paidOut: 0 } });

      const rejected = await rux("POST", `/institutions/${made.id}/reject`, admin.token, { reason: "The registration number doesn't match." });
      expect(rejected.json().data).toMatchObject({ status: "rejected", reason: "The registration number doesn't match." });
      expect(await notes(asker.userId, "institution.rejected")).toHaveLength(1);
      expect((await rux("POST", `/institutions/${made.id}/verify`, admin.token)).statusCode).toBe(409);

      const fixed = await social("PATCH", `/institutions/${made.id}`, asker.token, { registrationNo: "TSBIE-1234" });
      expect(fixed.json().data).toMatchObject({ status: "pending", reason: null, registrationNo: "TSBIE-1234" });
      expect((await social("PATCH", `/institutions/${made.id}`, stranger.token, { about: "Hi" })).statusCode).toBe(403);

      const ok = await rux("POST", `/institutions/${made.id}/verify`, admin.token);
      expect(ok.json().data).toMatchObject({ status: "verified" });
      expect(await notes(asker.userId, "institution.verified")).toHaveLength(1);
      expect((await social("GET", `/institutions/${made.id}`, stranger.token)).json().data).toMatchObject({ status: "verified", me: { representative: null } });
      expect((await social("GET", "/institutions?q=sri&city=hyderabad")).json().data.map((i: { id: string }) => i.id)).toEqual([made.id]);
      expect((await social("GET", "/institutions?type=school")).json().data).toEqual([]);

      const audit = await stack.db.auditLogs.find({ "target.id": new ObjectId(made.id) }).toArray();
      expect(audit.map((a) => a.action).sort()).toEqual(["institution.reject", "institution.verify"]);
    });

    it("refuses a second page for an institution on Ruxstar by name and city or registration number, but not for one turned down", async () => {
      const first = await ask(await signIn(stack), { registrationNo: "TSBIE-1234" });
      const other = await signIn(stack);
      const twin = (overrides: object) => social("POST", "/institutions", other.token, { ...page, ...overrides });

      const sameName = await twin({ name: "  The Sri-Chaitanya junior   college. ", city: " HYDERABAD" });
      expect(sameName.statusCode).toBe(409);
      expect(sameName.json().error).toMatchObject({
        code: "CONFLICT",
        details: [{ path: "body/name", existing: { id: first.id, name: page.name, status: "pending", communityId: null } }],
      });
      const sameNumber = await twin({ name: "Chaitanya Degree College", city: "Guntur", registrationNo: "tsbie 1234" });
      expect(sameNumber.json().error.details).toMatchObject([{ path: "body/registrationNo", existing: { id: first.id } }]);

      expect((await rux("POST", `/institutions/${first.id}/verify`, admin.token)).statusCode).toBe(200);
      const verifiedOne = (await twin({})).json().error.details[0].existing;
      expect(verifiedOne).toMatchObject({ id: first.id, status: "verified", communityId: expect.stringMatching(/^[a-f0-9]{24}$/) });
      await rux("POST", `/institutions/${first.id}/suspend`, admin.token, { reason: "Checking complaints." });
      expect((await twin({})).json().error.details[0].existing.status).toBe("suspended");

      // Another city is another institution, until a change makes it the same one.
      const elsewhere = await ask(other, { city: "Vijayawada" });
      const moved = await social("PATCH", `/institutions/${elsewhere.id}`, other.token, { city: "hyderabad" });
      expect(moved.json().error.details).toMatchObject([{ path: "body/name", existing: { id: first.id } }]);
      expect((await social("PATCH", `/institutions/${elsewhere.id}`, other.token, { registrationNo: "TSBIE 1234" })).statusCode).toBe(409);
      expect((await social("PATCH", `/institutions/${elsewhere.id}`, other.token, { name: page.name, about: "Vijayawada campus." })).statusCode).toBe(200);

      // One Ruxstar turned down blocks no one, but can't come back while another is on Ruxstar.
      const firstAsker = await signIn(stack);
      const turnedDown = await ask(firstAsker, { name: "Narayana Junior College", registrationNo: "TSBIE-9999" });
      await rux("POST", `/institutions/${turnedDown.id}/reject`, admin.token, { reason: "No proof." });
      const fresh = await ask(await signIn(stack), { name: "Narayana Junior College", registrationNo: "TSBIE-9999" });
      const sentBack = await social("PATCH", `/institutions/${turnedDown.id}`, firstAsker.token, { about: "Here is the proof." });
      expect(sentBack.json().error.details).toMatchObject([{ path: "body/name", existing: { id: fresh.id, status: "pending" } }]);
    });

    it("lets Ruxstar put a verified institution on hold and lift it", async () => {
      const { id, rep } = await verified();
      const held = await rux("POST", `/institutions/${id}/suspend`, admin.token, { reason: "Complaints from students." });
      expect(held.json().data).toMatchObject({ status: "suspended" });
      expect((await social("GET", "/institutions")).json().data).toEqual([]);
      expect((await social("GET", `/institutions/${id}`, rep.token)).json().data.status).toBe("suspended");
      expect((await social("POST", `/institutions/${id}/clubs`, rep.token, { name: "Robotics Club" })).statusCode).toBe(409);
      expect(await notes(rep.userId, "institution.suspended")).toMatchObject([{ body: "Complaints from students.", link: { screen: "institution", id } }]);

      expect((await rux("POST", `/institutions/${id}/restore`, admin.token)).json().data.status).toBe("verified");
      expect(await notes(rep.userId, "institution.restored")).toMatchObject([{ link: { screen: "institution", id } }]);
      const doc = await stack.db.institutions.findOne({ _id: new ObjectId(id) });
      expect(doc!.verifiedSpans).toHaveLength(2);
      expect(doc!.verifiedSpans[0]!.to).toBeInstanceOf(Date);
      expect(doc!.verifiedSpans[1]!.to).toBeNull();
    });

    it("lets go of the photos when asking fails, so asking again with them works, and of photos a change replaces", async () => {
      const asker = await signIn(stack);
      const other = await signIn(stack);
      const [logo, cover, proof, notMine] = [await upload(asker), await upload(asker), await upload(asker), await upload(other)];

      const failed = await social("POST", "/institutions", asker.token, { ...page, logoId: logo, coverId: cover, proofPhotoIds: [proof, notMine] });
      expect(failed.statusCode).toBe(400);
      expect([await usedBy(logo), await usedBy(cover), await usedBy(proof)]).toEqual([null, null, null]);
      expect(await stack.db.institutions.countDocuments({})).toBe(0);

      const made = await ask(asker, { logoId: logo, coverId: cover, proofPhotoIds: [proof] });
      expect([await usedBy(logo), await usedBy(cover)]).toEqual([made.id, made.id]);
      expect(await usedBy(proof)).toBe(await repIdOf(made.id, asker.userId));

      const newLogo = await upload(asker);
      expect((await social("PATCH", `/institutions/${made.id}`, asker.token, { logoId: newLogo, coverId: null })).json().data).toMatchObject({ logo: { width: 800 }, cover: null });
      expect([await usedBy(newLogo), await usedBy(logo), await usedBy(cover)]).toEqual([made.id, null, null]);
      expect((await social("PATCH", `/institutions/${made.id}`, asker.token, { logoId: newLogo })).statusCode).toBe(200);
      expect(await usedBy(newLogo)).toBe(made.id);

      expect((await social("PATCH", `/institutions/${made.id}`, asker.token, { logoId: logo, coverId: notMine })).statusCode).toBe(400);
      expect([await usedBy(logo), await usedBy(newLogo)]).toEqual([null, made.id]);
    });

    it("counts waiting institutions and representatives on the console dashboard, and finds institutions by name and city", async () => {
      const a = await ask(await signIn(stack));
      const b = await ask(await signIn(stack), { name: "Narayana Junior College", city: "Vijayawada" });
      const c = await verified({ name: "Gitam University", city: "Visakhapatnam" });
      forgetStats();
      expect((await rux("GET", "/stats", admin.token)).json().data.queues).toMatchObject({ institutions: 2, institutionReps: 2 });

      const ids = async (query: string) => (await rux("GET", `/institutions${query}`, admin.token)).json().data.map((i: { id: string }) => i.id);
      expect(await ids("?q=NARA")).toEqual([b.id]);
      expect(await ids("?city=hyderabad")).toEqual([a.id]);
      expect(await ids("?q=sri&city=vijayawada")).toEqual([]);
      expect(await ids("?status=verified&q=gitam")).toEqual([c.id]);
    });
  });

  describe("representatives", () => {
    it("are each checked by Ruxstar before they can act, and can lose their access", async () => {
      const asker = await signIn(stack);
      const { id } = await ask(asker);
      await rux("POST", `/institutions/${id}/verify`, admin.token);
      expect((await social("POST", `/institutions/${id}/clubs`, asker.token, { name: "Robotics Club" })).statusCode).toBe(403);

      const queue = (await rux("GET", "/institution-reps", admin.token)).json().data;
      expect(queue).toMatchObject([{ user: { id: asker.userId.toHexString() }, institution: { id, status: "verified" }, proof: page.proof }]);
      const repId = queue[0].id;
      expect((await rux("POST", `/institution-reps/${repId}/verify`, admin.token)).json().data.status).toBe("verified");
      expect(await notes(asker.userId, "institution.rep_verified")).toHaveLength(1);
      expect((await social("GET", `/institutions/${id}`, asker.token)).json().data.me.representative).toBe("verified");

      const teacher = await signIn(stack);
      const added = await social("POST", `/institutions/${id}/representatives`, asker.token, {
        userId: teacher.userId.toHexString(),
        designation: "Placement officer",
        proof: "Staff ID SCJC-0108",
      });
      expect(added.statusCode).toBe(201);
      expect((await social("POST", `/institutions/${id}/representatives`, asker.token, { userId: teacher.userId.toHexString(), designation: "Teacher", proof: "Again please" })).statusCode).toBe(409);
      expect((await social("POST", `/institutions/${id}/representatives`, teacher.token, { userId: asker.userId.toHexString(), designation: "x1", proof: "nope nope" })).statusCode).toBe(403);

      const teacherRep = added.json().data.id;
      const turned = await rux("POST", `/institution-reps/${teacherRep}/reject`, admin.token, { reason: "Send a photo of the ID card." });
      expect(turned.json().data).toMatchObject({ status: "rejected", reason: "Send a photo of the ID card." });
      expect(await notes(teacher.userId, "institution.rep_rejected")).toHaveLength(1);

      const resent = await social("PUT", `/institutions/${id}/representatives/me`, teacher.token, { designation: "Placement officer", proof: "Staff ID SCJC-0108, card photo" });
      expect(resent.json().data).toMatchObject({ status: "pending", reason: null });
      expect((await rux("POST", `/institution-reps/${teacherRep}/verify`, admin.token)).statusCode).toBe(200);

      const student = await signIn(stack);
      const asked = (await social("POST", `/institutions/${id}/join`, student.token, {})).json().data;
      expect((await rux("POST", `/institution-reps/${teacherRep}/revoke`, admin.token, { reason: "Left the college." })).json().data.status).toBe("revoked");
      expect((await social("POST", `/institutions/${id}/requests/${asked.id}/approve`, teacher.token)).statusCode).toBe(403);
      expect((await social("POST", `/institutions/${id}/requests/${asked.id}/approve`, asker.token)).statusCode).toBe(200);
      expect((await rux("POST", `/institution-reps/${teacherRep}/revoke`, admin.token, { reason: "Again." })).statusCode).toBe(409);

      const reps = (await social("GET", `/institutions/${id}/representatives`, asker.token)).json().data;
      expect(reps.map((r: { status: string }) => r.status)).toEqual(["verified", "revoked"]);
      expect(await notes(teacher.userId, "institution.rep_revoked")).toMatchObject([{ body: "Left the college." }]);
      expect(await notes(teacher.userId, "institution.rep_rejected")).toHaveLength(1);
    });

    it("let go of proof photos when adding fails, see their own proof, and can be added again once turned down or revoked", async () => {
      const { id, rep } = await verified();
      const teacher = await signIn(stack);
      const [good, spare, notMine] = [await upload(rep), await upload(rep), await upload(teacher)];
      const add = (photos: string[], designation = "Placement officer") =>
        social("POST", `/institutions/${id}/representatives`, rep.token, { userId: teacher.userId.toHexString(), designation, proof: "Staff ID SCJC-0108", proofPhotoIds: photos });

      expect((await add([good, notMine])).statusCode).toBe(400);
      expect(await usedBy(good)).toBeNull();
      expect(await stack.db.institutionReps.countDocuments({ userId: teacher.userId })).toBe(0);
      const added = await add([good]);
      expect(added.statusCode).toBe(201);
      const teacherRep = added.json().data.id;
      expect(await usedBy(good)).toBe(teacherRep);
      expect((await add([spare])).statusCode).toBe(409);
      expect(await usedBy(spare)).toBeNull();

      const mine = (await social("GET", `/institutions/${id}/representatives/me`, teacher.token)).json().data;
      expect(mine).toMatchObject({ id: teacherRep, status: "pending", reason: null, proof: "Staff ID SCJC-0108", proofPhotos: [{ url: expect.stringContaining(good) }] });
      expect((await social("GET", `/institutions/${id}/representatives/me`, (await signIn(stack)).token)).statusCode).toBe(404);

      await rux("POST", `/institution-reps/${teacherRep}/reject`, admin.token, { reason: "Send a photo of the ID card." });
      expect((await social("GET", `/institutions/${id}/representatives/me`, teacher.token)).json().data).toMatchObject({ status: "rejected", reason: "Send a photo of the ID card." });

      const card = await upload(teacher);
      const resent = await social("PUT", `/institutions/${id}/representatives/me`, teacher.token, { designation: "Placement officer", proof: "Staff ID SCJC-0108, card", proofPhotoIds: [card] });
      expect(resent.json().data.status).toBe("pending");
      expect([await usedBy(card), await usedBy(good)]).toEqual([teacherRep, null]);

      await rux("POST", `/institution-reps/${teacherRep}/reject`, admin.token, { reason: "Still unclear." });
      const again = await add([spare], "Teacher");
      expect(again.statusCode).toBe(201);
      expect(again.json().data).toMatchObject({ id: teacherRep, designation: "Teacher", status: "pending", reason: null });
      expect([await usedBy(spare), await usedBy(card)]).toEqual([teacherRep, null]);

      expect((await rux("POST", `/institution-reps/${teacherRep}/verify`, admin.token)).statusCode).toBe(200);
      expect((await rux("POST", `/institution-reps/${teacherRep}/revoke`, admin.token, { reason: "Left the college." })).statusCode).toBe(200);
      const back = await add([]);
      expect(back.json().data).toMatchObject({ id: teacherRep, status: "pending" });
      expect(await usedBy(spare)).toBeNull();
      expect((await add([])).statusCode).toBe(409);
      expect(await stack.db.institutionReps.countDocuments({ userId: teacher.userId })).toBe(1);
      expect((await rux("GET", "/institution-reps", admin.token)).json().data).toMatchObject([{ id: teacherRep, designation: "Placement officer", proofPhotos: [] }]);
    });
  });

  describe("students", () => {
    it("ask to join, and representatives approve, turn down or remove them, keeping the history", async () => {
      const { id, rep } = await verified();
      const student = await signIn(stack);

      const asked = await social("POST", `/institutions/${id}/join`, student.token, { rollNo: "21B81A0501" });
      expect(asked.json().data).toMatchObject({ status: "requested", rollNo: "21B81A0501" });
      expect((await social("POST", `/institutions/${id}/join`, student.token, {})).statusCode).toBe(409);
      expect(await notes(rep.userId, "institution.student_request")).toHaveLength(1);
      expect((await social("GET", `/institutions/${id}/requests`, student.token)).statusCode).toBe(403);
      expect((await social("GET", `/institutions/${id}/requests`, rep.token)).json().data).toHaveLength(1);

      const no = await social("POST", `/institutions/${id}/requests/${asked.json().data.id}/reject`, rep.token, { reason: "Roll number not found." });
      expect(no.json().data).toMatchObject({ status: "rejected", reason: "Roll number not found." });
      expect(await notes(student.userId, "institution.student_rejected")).toHaveLength(1);

      const again = (await social("POST", `/institutions/${id}/join`, student.token, { rollNo: "21B81A0502" })).json().data;
      const yes = await social("POST", `/institutions/${id}/requests/${again.id}/approve`, rep.token);
      expect(yes.json().data).toMatchObject({ status: "active", rollNo: "21B81A0502", endAt: null });
      expect(await notes(student.userId, "institution.student_approved")).toHaveLength(1);
      expect((await social("GET", "/institutions/me", student.token)).json().data.student).toMatchObject({ institution: { id }, rollNo: "21B81A0502" });
      expect((await social("GET", `/institutions/${id}`, student.token)).json().data).toMatchObject({ studentCount: 1, me: { student: "active" } });
      expect((await social("POST", `/institutions/${id}/join`, student.token, {})).statusCode).toBe(409);

      expect((await social("DELETE", `/institutions/${id}/students/${student.userId.toHexString()}`, rep.token)).statusCode).toBe(200);
      expect((await social("GET", "/institutions/me", student.token)).json().data.student).toBeNull();
      const history = await stack.db.institutionStudents.find({ userId: student.userId }).sort({ requestedAt: 1 }).toArray();
      expect(history.map((l) => [l.status, l.endReason])).toEqual([
        ["rejected", null],
        ["ended", "removed"],
      ]);
      expect(history[1]!.startAt).toBeInstanceOf(Date);
      expect(history[1]!.endAt).toBeInstanceOf(Date);
    });

    it("are listed for representatives, linked now or before, and found by part of their name, username or roll number", async () => {
      const { id, rep } = await verified();
      const named = async (name: string, username: string, rollNo: string) => {
        const who = await signIn(stack);
        await stack.db.users.updateOne({ _id: who.userId }, { $set: { name, username: `${username}${Date.now().toString(36)}` } });
        const asked = (await social("POST", `/institutions/${id}/join`, who.token, { rollNo })).json().data;
        return { who, asked };
      };
      const asha = await named("Asha Reddy", "asha.r", "21B81A0501");
      const ravi = await named("Ravi Kumar", "ravik", "21B81A0777");
      const meera = await named("Meera (A+) Rao", "meera", "22CS0042");
      for (const s of [asha, ravi, meera]) await social("POST", `/institutions/${id}/requests/${s.asked.id}/approve`, rep.token);
      await social("POST", `/institutions/${id}/leave`, ravi.who.token);
      const waiting = await named("Kiran Reddy", "kiran", "23EE0100");

      const ids = async (url: string) => (await social("GET", url, rep.token)).json().data.map((l: { user: { id: string } }) => l.user.id).sort();
      const of = (...people: { who: User }[]) => people.map((p) => p.who.userId.toHexString()).sort();
      expect(await ids(`/institutions/${id}/students`)).toEqual(of(asha, meera));
      expect(await ids(`/institutions/${id}/students?status=active`)).toEqual(of(asha, meera));
      expect(await ids(`/institutions/${id}/students?status=ended`)).toEqual(of(ravi));
      expect(await ids(`/institutions/${id}/students?status=all`)).toEqual(of(asha, ravi, meera));
      expect(await ids(`/institutions/${id}/students?status=all&q=REDDY`)).toEqual(of(asha));
      expect(await ids(`/institutions/${id}/students?status=all&q=ravik`)).toEqual(of(ravi));
      expect(await ids(`/institutions/${id}/students?q=ravik`)).toEqual([]);
      expect(await ids(`/institutions/${id}/students?q=a0501`)).toEqual(of(asha));
      expect(await ids(`/institutions/${id}/students?q=(A%2B)`)).toEqual(of(meera));
      expect(await ids(`/institutions/${id}/students?q=.*`)).toEqual([]);
      expect(await ids(`/institutions/${id}/requests?q=reddy`)).toEqual(of(waiting));
      expect((await social("GET", `/institutions/${id}/students?status=requested`, rep.token)).statusCode).toBe(400);
      expect((await social("GET", `/institutions/${id}/students?status=ended`, asha.who.token)).statusCode).toBe(403);
    });

    it("see their turned-down request until they ask again", async () => {
      const { id, rep } = await verified();
      const student = await signIn(stack);
      const asked = (await social("POST", `/institutions/${id}/join`, student.token, {})).json().data;
      expect((await social("GET", `/institutions/${id}`, student.token)).json().data.me).toEqual({ representative: null, student: "requested", studentRejection: null });

      expect((await social("POST", `/institutions/${id}/requests/${asked.id}/reject`, rep.token, { reason: "Roll number not found." })).statusCode).toBe(200);
      const me = (await social("GET", `/institutions/${id}`, student.token)).json().data.me;
      expect(me).toMatchObject({ student: null, studentRejection: { reason: "Roll number not found." } });
      expect(Date.parse(me.studentRejection.at)).toBeLessThanOrEqual(Date.now());
      expect((await social("GET", "/institutions/me", student.token)).json().data.turnedDown).toMatchObject([
        { id: asked.id, institution: { id }, reason: "Roll number not found." },
      ]);

      const again = (await social("POST", `/institutions/${id}/join`, student.token, {})).json().data;
      expect((await social("GET", `/institutions/${id}`, student.token)).json().data.me).toMatchObject({ student: "requested", studentRejection: null });
      expect((await social("GET", "/institutions/me", student.token)).json().data).toMatchObject({ requests: [{ id: again.id }], turnedDown: [] });

      expect((await social("POST", `/institutions/${id}/requests/${again.id}/reject`, rep.token, {})).statusCode).toBe(200);
      expect((await social("GET", `/institutions/${id}`, student.token)).json().data.me.studentRejection).toMatchObject({ reason: null });
      await link(id, rep, student);
      expect((await social("GET", "/institutions/me", student.token)).json().data.turnedDown).toEqual([]);
      await social("POST", `/institutions/${id}/leave`, student.token);
      expect((await social("GET", `/institutions/${id}`, student.token)).json().data.me).toMatchObject({ student: null, studentRejection: null });
    });

    it("are linked to one institution at a time: joining another ends the first link, and leaving ends it", async () => {
      const a = await verified();
      const b = await verified({ name: "Narayana Junior College" });
      const student = await link(a.id, a.rep);

      const asked = (await social("POST", `/institutions/${b.id}/join`, student.token, {})).json().data;
      expect((await social("GET", "/institutions/me", student.token)).json().data).toMatchObject({ student: { institution: { id: a.id } }, requests: [{ id: asked.id }] });
      await social("POST", `/institutions/${b.id}/requests/${asked.id}/approve`, b.rep.token);

      const links = await stack.db.institutionStudents.find({ userId: student.userId }).sort({ requestedAt: 1 }).toArray();
      expect(links.map((l) => [l.institutionId.toHexString(), l.status, l.endReason])).toEqual([
        [a.id, "ended", "switched"],
        [b.id, "active", null],
      ]);
      expect(await stack.db.institutionStudents.countDocuments({ userId: student.userId, status: "active" })).toBe(1);

      expect((await social("POST", `/institutions/${b.id}/leave`, student.token)).statusCode).toBe(200);
      expect(await stack.db.institutionStudents.findOne({ userId: student.userId, institutionId: new ObjectId(b.id) })).toMatchObject({ status: "ended", endReason: "left" });
    });
  });

  describe("clubs", () => {
    it("are communities only the institution's linked students and representatives can join", async () => {
      const { id, rep } = await verified();
      const made = await social("POST", `/institutions/${id}/clubs`, rep.token, { name: "Robotics Club" });
      expect(made.statusCode).toBe(201);
      const club = made.json().data;
      expect(club).toMatchObject({ institutionId: id, myRole: "admin" });
      expect((await social("GET", `/institutions/${id}/clubs`)).json().data.map((c: { id: string }) => c.id)).toEqual([club.id]);
      expect((await social("GET", `/communities/${club.id}`)).json().data.admins.length).toBeGreaterThan(0);

      const outsider = await signIn(stack);
      const out = await social("POST", `/communities/${club.id}/join`, outsider.token);
      expect(out.statusCode).toBe(403);

      const student = await link(id, rep);
      expect((await social("POST", `/communities/${club.id}/join`, student.token)).json().data).toMatchObject({ myRole: "member", memberCount: 2 });

      await social("POST", `/institutions/${id}/leave`, student.token);
      expect(await stack.db.communityMembers.findOne({ communityId: new ObjectId(club.id), userId: student.userId })).toBeNull();
      expect((await social("GET", `/communities/${club.id}`)).json().data.memberCount).toBe(1);
      expect((await social("POST", `/communities/${club.id}/join`, student.token)).statusCode).toBe(403);
    });
  });

  describe("college community", () => {
    const collegeOf = async (institutionId: string) => (await stack.db.communities.findOne({ kind: "college", institutionId: new ObjectId(institutionId) }))!;
    /** Each member's role, by user id. */
    const roles = async (communityId: ObjectId | string) => {
      const rows = await stack.db.communityMembers.find({ communityId: new ObjectId(communityId) }).toArray();
      return Object.fromEntries(rows.map((m) => [m.userId.toHexString(), m.role]));
    };
    const countOf = async (communityId: ObjectId | string) => (await stack.db.communities.findOne({ _id: new ObjectId(communityId) }))!.memberCount;
    const hex = (u: User) => u.userId.toHexString();

    it("is made when Ruxstar verifies the institution, with its verified representatives as admins, under a free address", async () => {
      const taken = await signIn(stack);
      expect((await social("POST", "/communities", taken.token, { name: "Sri Chaitanya Junior College" })).statusCode).toBe(201);
      const asker = await signIn(stack);
      const { id } = await ask(asker, { about: "Junior college in Madhapur." });
      expect(await stack.db.communities.countDocuments({ kind: "college" })).toBe(0);
      await rux("POST", `/institution-reps/${await repIdOf(id, asker.userId)}/verify`, admin.token);

      const verified = await rux("POST", `/institutions/${id}/verify`, admin.token);
      const college = await collegeOf(id);
      expect(college).toMatchObject({ name: page.name, about: "Junior college in Madhapur.", slug: "sri-chaitanya-junior-college-2", createdBy: asker.userId, parentId: null, memberCount: 1 });
      expect(await roles(college._id)).toEqual({ [hex(asker)]: "admin" });
      const communityId = college._id.toHexString();
      expect(verified.json().data.communityId).toBe(communityId);
      expect((await social("GET", `/institutions/${id}`)).json().data.communityId).toBe(communityId);
      expect((await social("GET", "/institutions")).json().data).toMatchObject([{ id, communityId }]);
      expect((await social("GET", "/institutions/me", asker.token)).json().data.representing).toMatchObject([{ institution: { communityId } }]);

      const view = (await social("GET", `/communities/${communityId}`, asker.token)).json().data;
      expect(view).toMatchObject({
        kind: "college",
        institutionId: id,
        parent: null,
        myRole: "admin",
        college: { institutionId: id, type: "college", city: "Hyderabad", status: "verified", logo: null, studentCount: 0, clubCount: 0, me: { representative: "verified", student: null, studentRejection: null } },
      });

      await social("PATCH", `/institutions/${id}`, asker.token, { name: "Sri Chaitanya College", about: "Now a degree college too." });
      expect(await collegeOf(id)).toMatchObject({ name: "Sri Chaitanya College", nameKey: "sri chaitanya college", about: "Now a degree college too.", slug: "sri-chaitanya-junior-college-2" });
      expect((await social("PATCH", `/communities/${communityId}`, asker.token, { about: "Mine" })).statusCode).toBe(409);
    });

    it("follows representatives as Ruxstar verifies, turns down and revokes them", async () => {
      const { id, rep } = await verified();
      const college = await collegeOf(id);
      expect(await roles(college._id)).toEqual({ [hex(rep)]: "admin" });

      const addRep = async (who: User) => {
        const added = await social("POST", `/institutions/${id}/representatives`, rep.token, { userId: hex(who), designation: "Teacher", proof: "Staff ID SCJC-0200" });
        return added.json().data.id as string;
      };
      const teacher = await signIn(stack);
      const alsoStudent = await link(id, rep);
      const turnedDown = await signIn(stack);
      const [teacherRep, studentRep, turnedDownRep] = [await addRep(teacher), await addRep(alsoStudent), await addRep(turnedDown)];
      for (const r of [teacherRep, studentRep]) await rux("POST", `/institution-reps/${r}/verify`, admin.token);
      await rux("POST", `/institution-reps/${turnedDownRep}/reject`, admin.token, { reason: "No proof." });
      expect(await roles(college._id)).toEqual({ [hex(rep)]: "admin", [hex(teacher)]: "admin", [hex(alsoStudent)]: "admin" });
      expect(await countOf(college._id)).toBe(3);

      // A representative leaving as a student stays an admin; revoked, they are out unless still a linked student.
      const club = (await social("POST", `/communities/${college._id}/clubs`, teacher.token, { name: "Robotics Club" })).json().data;
      await social("POST", `/communities/${club.id}/join`, alsoStudent.token);
      await rux("POST", `/institution-reps/${studentRep}/revoke`, admin.token, { reason: "Not staff." });
      await rux("POST", `/institution-reps/${teacherRep}/revoke`, admin.token, { reason: "Left." });
      expect(await roles(college._id)).toEqual({ [hex(rep)]: "admin", [hex(alsoStudent)]: "member" });
      expect(await countOf(college._id)).toBe(2);
      expect(await roles(club.id)).toEqual({ [hex(teacher)]: "admin", [hex(alsoStudent)]: "member" });
    });

    it("follows students as they are approved, leave, are removed or switch institutions, along with its clubs", async () => {
      const a = await verified();
      const b = await verified({ name: "Narayana Junior College" });
      const [collegeA, collegeB] = [await collegeOf(a.id), await collegeOf(b.id)];
      const club = (await social("POST", `/institutions/${a.id}/clubs`, a.rep.token, { name: "Robotics Club" })).json().data;

      const leaver = await link(a.id, a.rep);
      const removed = await link(a.id, a.rep);
      const switcher = await link(a.id, a.rep);
      expect(await roles(collegeA._id)).toMatchObject({ [hex(leaver)]: "member", [hex(removed)]: "member", [hex(switcher)]: "member" });
      expect(await countOf(collegeA._id)).toBe(4);
      expect((await social("GET", `/communities/${collegeA._id}`, leaver.token)).json().data).toMatchObject({ myRole: "member", college: { studentCount: 3, clubCount: 1, me: { student: "active" } } });
      for (const s of [leaver, removed, switcher]) await social("POST", `/communities/${club.id}/join`, s.token);
      expect(await countOf(club.id)).toBe(4);

      await social("POST", `/institutions/${a.id}/leave`, leaver.token);
      await social("DELETE", `/institutions/${a.id}/students/${hex(removed)}`, a.rep.token);
      const asked = (await social("POST", `/institutions/${b.id}/join`, switcher.token, {})).json().data;
      await social("POST", `/institutions/${b.id}/requests/${asked.id}/approve`, b.rep.token);

      expect(await roles(collegeA._id)).toEqual({ [hex(a.rep)]: "admin" });
      expect(await countOf(collegeA._id)).toBe(1);
      expect(await roles(club.id)).toEqual({ [hex(a.rep)]: "admin" });
      expect(await countOf(club.id)).toBe(1);
      expect(await roles(collegeB._id)).toEqual({ [hex(b.rep)]: "admin", [hex(switcher)]: "member" });
    });

    it("is joined by asking to be linked as a student, and left by ending the link or taking the request back", async () => {
      const { id, rep } = await verified();
      const communityId = (await collegeOf(id))._id.toHexString();
      const student = await signIn(stack);

      const joined = await social("POST", `/communities/${communityId}/join`, student.token, { rollNo: "21B81A0501", course: "MPC", year: 2 });
      expect(joined.statusCode).toBe(200);
      expect(joined.json().data).toMatchObject({ requested: true, myRole: null, memberCount: 1, college: { me: { student: "requested" } } });
      expect((await social("POST", `/communities/${communityId}/join`, student.token)).json().data).toMatchObject({ requested: true, myRole: null });
      const requests = (await social("GET", `/institutions/${id}/requests`, rep.token)).json().data;
      expect(requests).toMatchObject([{ user: { id: hex(student) }, rollNo: "21B81A0501", course: "MPC", year: 2 }]);
      expect(await notes(rep.userId, "institution.student_request")).toHaveLength(1);

      expect((await social("POST", `/communities/${communityId}/leave`, student.token)).json().data).toMatchObject({ myRole: null, college: { me: { student: null } } });
      expect(await stack.db.institutionStudents.countDocuments({ userId: student.userId })).toBe(0);

      const again = (await social("POST", `/communities/${communityId}/join`, student.token)).json().data;
      expect(again.requested).toBe(true);
      const request = await stack.db.institutionStudents.findOne({ userId: student.userId, status: "requested" });
      await social("POST", `/institutions/${id}/requests/${request!._id}/approve`, rep.token);
      expect((await social("POST", `/communities/${communityId}/join`, student.token)).json().data).toMatchObject({ requested: false, myRole: "member", memberCount: 2 });

      expect((await social("POST", `/communities/${communityId}/leave`, student.token)).json().data).toMatchObject({ myRole: null, memberCount: 1 });
      expect(await stack.db.institutionStudents.findOne({ userId: student.userId })).toMatchObject({ status: "ended", endReason: "left" });
      expect((await social("POST", `/communities/${communityId}/leave`, rep.token)).statusCode).toBe(409);
    });

    describe("club proposals and heads", () => {
      const proposals = (collegeId: ObjectId | string) => `/communities/${collegeId}/club-proposals`;
      const propose = (collegeId: ObjectId | string, who: User, name: string) => social("POST", proposals(collegeId), who.token, { name, about: "We build robots." });
      const answer = (collegeId: ObjectId | string, proposalId: string, verb: "approve" | "reject", by: User, body?: object) =>
        social("POST", `${proposals(collegeId)}/${proposalId}/${verb}`, by.token, body);
      const links = async (userId: ObjectId, type: NotificationType) => (await notes(userId, type)).map((n) => n.link);

      it("lets a linked student propose a club, one at a time, which a representative approves with them running it", async () => {
        const { id, rep } = await verified();
        const college = await collegeOf(id);
        const student = await link(id, rep);
        const classmate = await link(id, rep);
        const outsider = await signIn(stack);

        expect((await propose(college._id, outsider, "Robotics Club")).json().error.code).toBe("FORBIDDEN");
        expect((await propose(college._id, rep, "Robotics Club")).json().error.code).toBe("FORBIDDEN");
        const asked = await propose(college._id, student, "  Robotics Club ");
        expect(asked.statusCode).toBe(201);
        const proposal = asked.json().data;
        expect(proposal).toMatchObject({ communityId: college._id.toHexString(), name: "Robotics Club", about: "We build robots.", status: "pending", proposer: { id: hex(student) }, head: null, club: null, reason: null, decidedAt: null });
        expect((await propose(college._id, student, "Chess Club")).json().error.code).toBe("CONFLICT");
        expect((await propose(college._id, classmate, page.name)).json().error.code).toBe("COMMUNITY_NAME_TAKEN");
        expect(await links(rep.userId, "community.club_proposal")).toEqual([{ screen: "club_proposals", id: college._id.toHexString() }]);

        const listed = async (who: User, query = "") => (await social("GET", `${proposals(college._id)}${query}`, who.token)).json().data.map((p: { id: string }) => p.id);
        expect(await listed(rep)).toEqual([proposal.id]);
        expect(await listed(student)).toEqual([proposal.id]);
        expect(await listed(classmate)).toEqual([]);
        expect(await listed(rep, "?status=approved")).toEqual([]);

        expect((await answer(college._id, proposal.id, "approve", student)).json().error.code).toBe("FORBIDDEN");
        const approved = await answer(college._id, proposal.id, "approve", rep);
        expect(approved.statusCode).toBe(200);
        const club = approved.json().data.club;
        expect(approved.json().data).toMatchObject({ status: "approved", head: { id: hex(student) }, club: { name: "Robotics Club", slug: "robotics-club" } });
        expect(await roles(club.id)).toEqual({ [hex(student)]: "admin" });
        expect((await social("GET", `/communities/${club.id}`, student.token)).json().data).toMatchObject({
          kind: "club",
          institutionId: id,
          parent: { id: college._id.toHexString() },
          about: "We build robots.",
          memberCount: 1,
          myRole: "admin",
        });
        expect(await links(student.userId, "community.club_approved")).toEqual([{ screen: "community", id: club.id }]);
        expect((await answer(college._id, proposal.id, "approve", rep)).json().error.code).toBe("CONFLICT");
        expect(await listed(rep, "?status=approved")).toEqual([proposal.id]);
        expect((await propose(college._id, student, "Chess Club")).statusCode).toBe(201);
      });

      it("lets a representative choose another head, or turn a proposal down with a reason", async () => {
        const { id, rep } = await verified();
        const college = await collegeOf(id);
        const proposer = await link(id, rep);
        const head = await link(id, rep);
        const outsider = await signIn(stack);

        const first = (await propose(college._id, proposer, "Drama Club")).json().data;
        const wrong = await answer(college._id, first.id, "approve", rep, { headId: hex(outsider) });
        expect([wrong.statusCode, wrong.json().error.details[0].path]).toEqual([400, "body/headId"]);
        const approved = (await answer(college._id, first.id, "approve", rep, { headId: hex(head) })).json().data;
        expect(approved).toMatchObject({ status: "approved", proposer: { id: hex(proposer) }, head: { id: hex(head) } });
        expect(await roles(approved.club.id)).toEqual({ [hex(head)]: "admin" });
        expect(await links(head.userId, "community.club_head")).toEqual([{ screen: "community", id: approved.club.id }]);
        expect((await notes(proposer.userId, "community.club_approved"))[0]!.body).toContain(`with`);

        const second = (await propose(college._id, proposer, "Music Club")).json().data;
        const turnedDown = await answer(college._id, second.id, "reject", rep, { reason: "We already have one." });
        expect(turnedDown.json().data).toMatchObject({ status: "rejected", reason: "We already have one.", club: null });
        expect((await notes(proposer.userId, "community.club_rejected")).map((n) => [n.body, n.link])).toEqual([
          ["We already have one.", { screen: "club_proposals", id: college._id.toHexString() }],
        ]);

        // A proposer no longer linked can't run it, unless the representative chooses someone else.
        const third = (await propose(college._id, proposer, "Quiz Club")).json().data;
        await social("DELETE", `/institutions/${id}/students/${hex(proposer)}`, rep.token);
        expect((await answer(college._id, third.id, "approve", rep)).json().error.code).toBe("CONFLICT");
        expect((await answer(college._id, third.id, "approve", rep, { headId: hex(rep) })).json().data).toMatchObject({ status: "approved", head: { id: hex(rep) } });
        expect(await notes(rep.userId, "community.club_head")).toEqual([]);
      });

      it("lets representatives hand a club to new heads without being members, and heads run only their own club", async () => {
        const { id, rep } = await verified();
        const college = await collegeOf(id);
        const first = await link(id, rep);
        const second = await link(id, rep);
        const outsider = await signIn(stack);
        const proposal = (await propose(college._id, first, "Robotics Club")).json().data;
        const club = (await answer(college._id, proposal.id, "approve", rep)).json().data.club as { id: string };
        const other = (await social("POST", `/communities/${college._id}/clubs`, rep.token, { name: "Chess Club" })).json().data as { id: string };
        const heads = (userIds: string[], by = rep) => social("PUT", `/communities/${club.id}/heads`, by.token, { userIds });

        expect((await heads([hex(second)], first)).json().error.code).toBe("FORBIDDEN");
        const refused = await heads([hex(second), hex(outsider)]);
        expect([refused.statusCode, refused.json().error.details[0].path]).toEqual([400, "body/userIds/1"]);
        expect((await heads([hex(second), hex(second)])).statusCode).toBe(400);
        expect((await social("PUT", `/communities/${college._id}/heads`, rep.token, { userIds: [hex(second)] })).json().error.code).toBe("NOT_FOUND");

        const handed = await heads([hex(second)]);
        expect(handed.statusCode).toBe(200);
        expect(handed.json().data).toMatchObject([{ id: hex(second), role: "admin" }]);
        const listed = await social("GET", `/communities/${club.id}/heads`);
        expect(listed.statusCode).toBe(200);
        expect(listed.json().data).toEqual(handed.json().data);
        expect((await social("GET", `/communities/${club.id}/heads`, outsider.token)).json().data).toMatchObject([{ id: hex(second) }]);
        expect((await social("GET", `/communities/${college._id}/heads`)).json().error.code).toBe("NOT_FOUND");
        expect(await roles(club.id)).toEqual({ [hex(first)]: "member", [hex(second)]: "admin" });
        expect(await countOf(club.id)).toBe(2);
        expect(await links(second.userId, "community.club_head")).toEqual([{ screen: "community", id: club.id }]);

        expect((await social("PATCH", `/communities/${club.id}`, second.token, { about: "Robots and drones." })).statusCode).toBe(200);
        expect((await social("PATCH", `/communities/${other.id}`, second.token, { about: "Mine" })).statusCode).toBe(403);
        expect((await social("PUT", `/communities/${college._id}/members/${hex(first)}/role`, second.token, { role: "poster" })).statusCode).toBe(403);
        expect((await social("POST", "/posts", second.token, { text: "Meet at 5", communityId: club.id, announcement: true })).statusCode).toBe(201);

        // A head who left the institution is out of the club once replaced.
        await heads([hex(first), hex(second)]);
        await social("POST", `/institutions/${id}/leave`, first.token);
        expect(await roles(club.id)).toEqual({ [hex(first)]: "admin", [hex(second)]: "admin" });
        expect((await heads([hex(second)])).json().data).toHaveLength(1);
        expect(await roles(club.id)).toEqual({ [hex(second)]: "admin" });
        expect(await countOf(club.id)).toBe(1);
      });
    });

    it("shows members-only posts to linked students and representatives, not to those still asking or whose link ended", async () => {
      const { id, rep } = await verified();
      const communityId = (await collegeOf(id))._id.toHexString();
      const post = (await social("POST", "/posts", rep.token, { text: "Hall tickets are out", communityId, visibility: "members" })).json().data;
      const sees = async (who: User) => (await social("GET", `/posts/${post.id}`, who.token)).statusCode === 200;

      const student = await signIn(stack);
      await social("POST", `/communities/${communityId}/join`, student.token, { rollNo: "21B81A0501" });
      expect(await sees(student)).toBe(false);
      const request = await stack.db.institutionStudents.findOne({ userId: student.userId, status: "requested" });
      await social("POST", `/institutions/${id}/requests/${request!._id}/approve`, rep.token);
      expect(await sees(student)).toBe(true);
      expect(await sees(rep)).toBe(true);

      await social("DELETE", `/institutions/${id}/students/${hex(student)}`, rep.token);
      expect(await sees(student)).toBe(false);
    });

    it("takes its admins only from the representatives: no making, demoting or removing them through the community", async () => {
      const { id, rep } = await verified();
      const communityId = (await collegeOf(id))._id.toHexString();
      const student = await link(id, rep);
      const role = (who: User, value: string, by = rep) => social("PUT", `/communities/${communityId}/members/${hex(who)}/role`, by.token, { role: value });

      expect((await role(student, "admin")).json().error).toMatchObject({ code: "CONFLICT", message: expect.stringContaining("representatives") });
      expect((await role(rep, "member")).statusCode).toBe(409);
      expect((await role(rep, "admin")).statusCode).toBe(200);
      expect((await role(student, "poster")).statusCode).toBe(200);
      expect((await role(rep, "member", student)).statusCode).toBe(403);

      const otherRep = await signIn(stack);
      const added = (await social("POST", `/institutions/${id}/representatives`, rep.token, { userId: hex(otherRep), designation: "Teacher", proof: "Staff ID SCJC-0300" })).json().data;
      await rux("POST", `/institution-reps/${added.id}/verify`, admin.token);
      expect((await social("DELETE", `/communities/${communityId}/members/${hex(otherRep)}`, rep.token)).statusCode).toBe(409);
      expect((await social("DELETE", `/communities/${communityId}/members/${hex(student)}`, rep.token)).statusCode).toBe(200);
      expect(await stack.db.institutionStudents.findOne({ userId: student.userId })).toMatchObject({ status: "ended", endReason: "removed" });
      expect(await roles(communityId)).toEqual({ [hex(rep)]: "admin", [hex(otherRep)]: "admin" });
      expect(await countOf(communityId)).toBe(2);
    });

    it("starts clubs from the college community, and stays while the institution is on hold, closed to joins and new clubs", async () => {
      const { id, rep } = await verified();
      const college = await collegeOf(id);
      const student = await link(id, rep);

      expect((await social("POST", `/communities/${college._id}/clubs`, student.token, { name: "Robotics Club" })).statusCode).toBe(403);
      const made = await social("POST", `/communities/${college._id}/clubs`, rep.token, { name: "Robotics Club" });
      expect(made.statusCode).toBe(201);
      const club = made.json().data;
      expect(club).toMatchObject({ kind: "club", institutionId: id, myRole: "admin", parent: { id: college._id.toHexString(), name: page.name, slug: college.slug }, college: null });
      expect((await stack.db.communities.findOne({ _id: new ObjectId(club.id) }))!.parentId).toEqual(college._id);
      const drama = (await social("POST", `/institutions/${id}/clubs`, rep.token, { name: "Drama Club" })).json().data;
      expect(drama.parent.id).toBe(college._id.toHexString());

      const names = async (url: string) => (await social("GET", url)).json().data.map((c: { name: string }) => c.name);
      expect(await names(`/communities/${college._id}/clubs`)).toEqual(["Drama Club", "Robotics Club"]);
      expect(await names(`/institutions/${id}/clubs`)).toEqual(["Drama Club", "Robotics Club"]);
      expect((await social("GET", `/institutions/${id}`)).json().data.clubCount).toBe(2);
      expect((await social("GET", `/communities/${club.id}/clubs`)).statusCode).toBe(404);

      await rux("POST", `/institutions/${id}/suspend`, admin.token, { reason: "Checking complaints." });
      const held = (await social("GET", `/communities/${college._id}`)).json().data;
      expect(held).toMatchObject({ kind: "college", college: { status: "suspended" } });
      const newcomer = await signIn(stack);
      expect((await social("POST", `/communities/${college._id}/join`, newcomer.token)).statusCode).toBe(409);
      expect((await social("POST", `/communities/${club.id}/join`, student.token)).statusCode).toBe(409);
      expect((await social("POST", `/communities/${college._id}/clubs`, rep.token, { name: "Chess Club" })).statusCode).toBe(409);

      await rux("POST", `/institutions/${id}/restore`, admin.token);
      expect((await social("POST", `/communities/${college._id}/join`, newcomer.token)).json().data.requested).toBe(true);
      expect((await social("POST", `/communities/${club.id}/join`, student.token)).json().data.myRole).toBe("member");
      expect(await stack.db.communities.countDocuments({ kind: "college" })).toBe(1);
    });

    it("is made for institutions verified before college communities by a migration that is safe to run again", async () => {
      const a = await verified();
      const held = await verified({ name: "Narayana Junior College" });
      const student = await link(a.id, a.rep);
      const club = (await social("POST", `/institutions/${a.id}/clubs`, a.rep.token, { name: "Robotics Club" })).json().data;
      await social("POST", `/communities/${club.id}/join`, student.token);
      const general = (await social("POST", "/communities", student.token, { name: "Hyderabad Coders" })).json().data;
      await rux("POST", `/institutions/${held.id}/suspend`, admin.token, { reason: "Checking." });

      // As things were before college communities.
      const colleges = await stack.db.communities.find({ kind: "college" }).toArray();
      await stack.db.communityMembers.deleteMany({ communityId: { $in: colleges.map((c) => c._id) } });
      await stack.db.communities.deleteMany({ kind: "college" });
      await stack.db.communities.updateMany({}, { $unset: { kind: "", parentId: "" } });
      await stack.db.institutions.updateMany({}, { $unset: { communityId: "", matchKey: "", registrationKey: "" } });
      expect((await social("GET", `/communities/${club.id}`)).json().data).toMatchObject({ kind: "club", parent: null });
      expect((await social("GET", `/communities/${general.id}`)).json().data).toMatchObject({ kind: "general" });

      expect(await migrateCommunities(stack.db)).toEqual({ kinds: 2, colleges: 2, keys: 2 });
      const again = await social("POST", "/institutions", (await signIn(stack)).token, { ...page, name: "narayana junior college" });
      expect(again.json().error.details[0]).toMatchObject({ existing: { id: held.id, status: "suspended" } });
      const [collegeA, collegeHeld] = [await collegeOf(a.id), await collegeOf(held.id)];
      expect(await roles(collegeA._id)).toEqual({ [hex(a.rep)]: "admin", [hex(student)]: "member" });
      expect(collegeA.memberCount).toBe(2);
      expect(await roles(collegeHeld._id)).toEqual({ [hex(held.rep)]: "admin" });
      expect(await stack.db.communities.findOne({ _id: new ObjectId(club.id) })).toMatchObject({ kind: "club", parentId: collegeA._id, memberCount: 2 });
      expect(await stack.db.communities.findOne({ _id: new ObjectId(general.id) })).toMatchObject({ kind: "general", parentId: null });
      expect((await stack.db.institutions.findOne({ _id: new ObjectId(a.id) }))!.communityId).toEqual(collegeA._id);

      expect(await migrateCommunities(stack.db)).toEqual({ kinds: 0, colleges: 0, keys: 0 });
      expect(await stack.db.communities.countDocuments({ kind: "college" })).toBe(2);
      expect(await countOf(collegeA._id)).toBe(2);
    });
  });

  describe("the share job", () => {
    it("shares 20% of Ruxstar's commission, never the platform fee, on shop and turf purchases, once", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const paidAt = new Date();

      const order = await shopOrder(student.userId, paidAt);
      const release = await stack.db.ledgerEntries.find({ txnId: `release:${order.toHexString()}`, accountId: "ruxstar" }).toArray();
      expect(release.map((e) => [e.bucket, e.signedPaise, e.commission])).toEqual([
        ["pending", -10_500, -10_000],
        ["withdrawable", 10_500, 10_000],
      ]);
      await shopOrder(student.userId, paidAt, { ruxstarCoupon: 1_000 });
      const booking = await turfBooking(student.userId, paidAt, 2);
      const turfRelease = await stack.db.ledgerEntries.findOne({ txnId: `release:${booking.toHexString()}:1`, accountId: "ruxstar", bucket: "withdrawable" });
      expect(turfRelease).toMatchObject({ signedPaise: 11_000, commission: 10_000 });

      expect(await run()).toEqual({ shares: 4, clawbacks: 0, closed: 0 });
      // ₹100 commission → ₹20; the ₹10 Ruxstar coupon comes off commission: ₹90 → ₹18; two turf dates at ₹100 → ₹20 each.
      const shares = await stack.db.institutionShares.find({}).sort({ amount: 1 }).toArray();
      expect(shares.map((s) => [s.source.type, s.commission, s.amount])).toEqual([
        ["shop_order", 9_000, 1_800],
        ["shop_order", 10_000, 2_000],
        ["turf_booking", 10_000, 2_000],
        ["turf_booking", 10_000, 2_000],
      ]);
      expect(await earnings(id, rep)).toMatchObject({ balance: { pending: 7_800, available: 0, paidOut: 0 }, sharePercent: 20, windowDays: 730 });
      const ruxstar = await stack.db.ledgerEntries.find({ accountId: "ruxstar", kind: "inst_share" }).toArray();
      expect(ruxstar.reduce((s, e) => s + e.signedPaise, 0)).toBe(-7_800);

      expect(await run()).toEqual({ shares: 0, clawbacks: 0, closed: 0 });
      await stack.db.platformSettings.deleteMany({ key: "institutions.shares.scannedTo" });
      expect(await run()).toEqual({ shares: 0, clawbacks: 0, closed: 0 });
      const job = await stack.app.inject({ method: "POST", url: "/jobs/institutions", headers: { authorization: `Bearer ${JOB_TOKEN}` } });
      expect(job.json()).toMatchObject({ ok: true, shares: 0 });
      expect((await rux("POST", "/institutions/shares/run", admin.token)).json().data).toEqual({ shares: 0, clawbacks: 0, closed: 0 });
      expect(await stack.db.institutionShares.countDocuments({})).toBe(4);

      const month = monthOf(new Date());
      const mine = (await social("GET", `/institutions/${id}/statements/${month}`, rep.token)).json().data;
      expect(mine).toMatchObject({ month, status: "open", totals: { shares: 7_800, clawbacks: 0, net: 7_800, count: 4 } });
      expect(mine.entries.map((e: { module: string }) => e.module).sort()).toEqual(["shop", "shop", "turf", "turf"]);
      expect(mine.entries.every((e: { student: unknown }) => e.student === null)).toBe(true);
      const theirs = (await rux("GET", `/institutions/${id}/statements/${month}`, admin.token)).json().data;
      expect(theirs.entries[0].student).toMatchObject({ id: student.userId.toHexString() });
      expect((await social("GET", `/institutions/${id}/statements/${month}`, student.token)).statusCode).toBe(403);
    });

    it("shares nothing on purchases before the link, after the window, while on hold, or by others", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const linkedAt = (await stack.db.institutionStudents.findOne({ userId: student.userId, status: "active" }))!.startAt!;

      await shopOrder(student.userId, new Date(linkedAt.getTime() - 60_000));
      await shopOrder((await signIn(stack)).userId, new Date());

      const old = await link(id, rep);
      await stack.db.institutionStudents.updateOne({ userId: old.userId }, { $set: { startAt: ago(731 * DAY_MS) } });
      await turfBooking(old.userId, new Date(), 1);

      await rux("POST", `/institutions/${id}/suspend`, admin.token, { reason: "Checking complaints." });
      await shopOrder(student.userId, new Date());
      await rux("POST", `/institutions/${id}/restore`, admin.token);

      expect(await run()).toEqual({ shares: 0, clawbacks: 0, closed: 0 });

      await shopOrder(student.userId, new Date());
      expect((await run()).shares).toBe(1);
    });

    it("shares nothing on event tickets a linked student buys, whether a business or a community runs the event", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      /** A paid ticket order, released with ₹100 commission, as the events module leaves it. */
      const tickets = async (host: { businessId: ObjectId | null; community: object | null }) => {
        const _id = new ObjectId();
        const paidAt = new Date();
        await stack.db.eventOrders.insertOne({ _id, orderNo: ++orderNo, customerId: student.userId, ...host, payment: { paidAt }, ...stamp(paidAt) } as unknown as EventOrderDoc);
        const txnId = `release:${_id.toHexString()}`;
        const source = { type: "event_order" as const, id: _id };
        await stack.db.ledgerEntries.insertOne({ txnId, kind: "release", accountId: "ruxstar", bucket: "withdrawable", signedPaise: 10_500, commission: 10_000, source, at: paidAt });
      };
      await tickets({ businessId: new ObjectId(), community: null });
      await tickets({ businessId: null, community: { id: new ObjectId(), kind: "college", institutionId: new ObjectId(id) } });
      await shopOrder(student.userId, new Date());

      expect(await run()).toEqual({ shares: 1, clawbacks: 0, closed: 0 });
      const shares = await stack.db.institutionShares.find({}).toArray();
      expect(shares.map((s) => s.source.type)).toEqual(["shop_order"]);
    });

    it("follows the share and window Ruxstar sets for each institution", async () => {
      const { id, rep } = await verified();
      const other = await verified({ name: "Narayana Junior College" });
      const student = await link(id, rep);
      const old = await link(id, rep);
      await stack.db.institutionStudents.updateOne({ userId: old.userId }, { $set: { startAt: ago(800 * DAY_MS) } });
      const elsewhere = await link(other.id, other.rep);

      const changed = await rux("PATCH", `/institutions/${id}/share`, admin.token, { sharePercent: 10, windowDays: 1_000 });
      expect(changed.json().data).toMatchObject({ sharePercent: 10, windowDays: 1_000 });
      const audit = await stack.db.auditLogs.findOne({ action: "institution.share", "target.id": new ObjectId(id) });
      expect(audit?.diff).toEqual({ sharePercent: { from: 20, to: 10 }, windowDays: { from: 730, to: 1_000 } });

      await shopOrder(student.userId, new Date());
      await turfBooking(old.userId, new Date(), 1);
      await shopOrder(elsewhere.userId, new Date());
      expect((await run()).shares).toBe(3);
      const shares = await stack.db.institutionShares.find({}).toArray();
      const byInstitution = (x: string) => shares.filter((s) => s.institutionId.toHexString() === x).map((s) => [s.percent, s.amount]);
      expect(byInstitution(id)).toEqual([
        [10, 1_000],
        [10, 1_000],
      ]);
      expect(byInstitution(other.id)).toEqual([[20, 2_000]]);

      await rux("PATCH", `/institutions/${id}/share`, admin.token, { windowDays: 30 });
      await turfBooking(old.userId, new Date(), 1);
      expect((await run()).shares).toBe(0);
    });

    it("claws a share back when released commission is refunded, closes months, and Ruxstar pays the balance", async () => {
      const { id, rep } = await verified();
      const student = await link(id, rep);
      const first = await shopOrder(student.userId, new Date());
      await shopOrder(student.userId, new Date());
      expect((await run()).shares).toBe(2);

      await lateRefund(first, 5_000);
      expect(await run()).toEqual({ shares: 0, clawbacks: 1, closed: 0 });
      expect(await run()).toEqual({ shares: 0, clawbacks: 0, closed: 0 });
      await lateRefund(first, 20_000);
      expect((await run()).clawbacks).toBe(1);
      await lateRefund(first, 1_000);
      expect((await run()).clawbacks).toBe(0);

      const back = await stack.db.institutionShares.find({ kind: "clawback" }).sort({ at: 1 }).toArray();
      expect(back.map((c) => [c.commission, c.amount])).toEqual([
        [-5_000, -1_000],
        [-20_000, -1_000],
      ]);
      expect((await earnings(id, rep)).balance).toEqual({ pending: 2_000, available: 0, paidOut: 0 });

      const month = monthOf(new Date());
      const later = new Date(Date.now() + 40 * DAY_MS);
      expect((await run(later)).closed).toBe(1);
      expect((await run(later)).closed).toBe(0);
      expect((await earnings(id, rep)).balance).toEqual({ pending: 0, available: 2_000, paidOut: 0 });
      const months = (await social("GET", `/institutions/${id}/statements`, rep.token)).json().data;
      expect(months).toMatchObject([{ month, status: "closed", totals: { shares: 4_000, clawbacks: 2_000, net: 2_000, count: 4 } }]);

      expect((await rux("POST", `/institutions/${id}/payouts`, admin.token, { amount: 2_000, utr: "UTR123456" })).statusCode).toBe(409);
      const bank = await social("PUT", `/institutions/${id}/bank`, rep.token, { holderName: "Sri Chaitanya Educational Society", accountNumber: "123456789012", ifsc: "HDFC0001234" });
      expect(bank.json().data.bank).toEqual({ holderName: "Sri Chaitanya Educational Society", last4: "9012", ifsc: "HDFC0001234" });
      expect((await rux("GET", `/institutions/${id}/bank`, admin.token)).json().data.accountNumber).toBe("123456789012");

      const tooMuch = await rux("POST", `/institutions/${id}/payouts`, admin.token, { amount: 2_001, utr: "UTR123456" });
      expect(tooMuch.statusCode).toBe(400);
      expect(tooMuch.json().error).toMatchObject({ code: "VALIDATION_FAILED", message: "That's more than the institution's available balance of ₹20." });
      expect(await notes(rep.userId, "institution.paid_out")).toEqual([]);
      const paid = await rux("POST", `/institutions/${id}/payouts`, admin.token, { amount: 2_000, utr: "UTR123456", note: "December" });
      expect(paid.statusCode).toBe(201);
      expect((await earnings(id, rep)).balance).toEqual({ pending: 0, available: 0, paidOut: 2_000 });
      expect((await rux("GET", `/institutions/${id}/payouts`, admin.token)).json().data).toMatchObject([{ amount: 2_000, utr: "UTR123456" }]);
      expect(await notes(rep.userId, "institution.paid_out")).toMatchObject([
        { body: "₹20 sent to the account ending 9012. UTR UTR123456.", link: { screen: "institution", id } },
      ]);
      const theirs = (await social("GET", `/institutions/${id}/payouts`, rep.token)).json().data;
      expect(theirs).toEqual([{ id: paid.json().data.id, amount: 2_000, utr: "UTR123456", paidAt: paid.json().data.paidAt }]);
      expect((await social("GET", `/institutions/${id}/payouts`, student.token)).statusCode).toBe(403);

      const txns = await stack.db.ledgerEntries.aggregate<{ _id: string; sum: number }>([{ $group: { _id: "$txnId", sum: { $sum: "$signedPaise" } } }]).toArray();
      expect(txns.filter((t) => t.sum !== 0 && !t._id.startsWith("payment:"))).toEqual([]);
    });
  });
});
