import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signIn, startStack, web, type Stack } from "./helpers.js";
import { stamp, type NotificationType, type ShopOrderDoc } from "../src/platform/db.js";
import { shopLedger } from "../src/modules/shop/rules.js";
import { releaseShopShares } from "../src/modules/shop/orders.js";
import { runInstitutionShares } from "../src/modules/social/institution-shares.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

describe("passport institutions (Part 3: Student checks, consent and leaving)", () => {
  let stack: Stack;
  let admin: User;
  let orderNo = 9000;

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
      db.institutionRoster.deleteMany({}),
      db.institutionShares.deleteMany({}),
      db.certificateIssuers.deleteMany({}),
      db.certificates.deleteMany({}),
      db.communities.deleteMany({}),
      db.communityMembers.deleteMany({}),
      db.notifications.deleteMany({}),
      db.auditLogs.deleteMany({}),
      db.shopOrders.deleteMany({}),
      db.ledgerEntries.deleteMany({}),
      db.platformSettings.deleteMany({}),
    ]);
  });

  const call = (base: string) => (method: Method, url: string, token?: string, payload?: object, idempotencyKey?: string) =>
    stack.app.inject({
      method,
      url: `${base}${url}`,
      headers: {
        ...web(token),
        ...(method === "GET" ? {} : { "idempotency-key": idempotencyKey ?? randomUUID() }),
      },
      ...(payload !== undefined ? { payload } : {}),
    });

  const social = call("/v1/social");
  const rux = call("/v1/ruxstar");
  const notes = (userId: ObjectId, type: NotificationType) => stack.db.notifications.find({ userId, type }).toArray();

  const shopOrder = async (customerId: ObjectId, paidAt: Date) => {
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
      price: { items, delivery: 0, discount: 0, coupon: null, commission: 10_000, platformFee: 500, total: items + 500 },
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

  let seq = 0;
  const setupCollege = async (label: string) => {
    const rep = await signIn(stack);
    const created = await social("POST", "/institutions", rep.token, {
      name: `${label} ${++seq}`,
      type: "college",
      city: "Hyderabad",
      address: "Madhapur, Hyderabad 500081",
      designation: "Registrar",
      officialEmail: `reg${seq}@college.example`,
      proof: `ID REG-${seq}`,
    });
    expect(created.statusCode).toBe(201);
    const id: string = created.json().data.id;
    expect((await rux("POST", `/institutions/${id}/verify`, admin.token)).statusCode).toBe(200);
    const repRow = (await stack.db.institutionReps.findOne({ institutionId: new ObjectId(id), userId: rep.userId }))!;
    expect((await rux("POST", `/institution-reps/${repRow._id.toHexString()}/verify`, admin.token)).statusCode).toBe(200);
    const issuerRes = await social("POST", `/institutions/${id}/certificate-issuers`, rep.token, { name: "Examination Cell" });
    expect(issuerRes.statusCode).toBe(201);
    return { id, rep, issuerId: issuerRes.json().data.id as string };
  };

  it("enforces private roster matching, blocks ambiguous matches, supports request-correction & resubmit, and denies non-linked / rejected / other-college access", async () => {
    const abc = await setupCollege("ABC Engineering");
    const xyz = await setupCollege("XYZ Technology");
    const student = await signIn(stack);
    const peer = await signIn(stack);
    const outsider = await signIn(stack);

    // 1. Roster is private to verified representatives (never public).
    expect((await social("GET", `/institutions/${abc.id}/roster`, student.token)).statusCode).toBe(403);
    expect((await social("GET", `/institutions/${abc.id}/roster`, xyz.rep.token)).statusCode).toBe(403);

    // Upload roster rows (including duplicate rollNo in two batches to test ambiguity).
    const upload = await social("POST", `/institutions/${abc.id}/roster`, abc.rep.token, {
      rows: [
        { rollNo: "23CS001", course: "B.Tech CSE", batch: "2023-2027", studentName: "Ananya", courseEndDate: "2027-05-31" },
        { rollNo: "23DUP99", course: "B.Tech CSE", batch: "2023-2027", studentName: "Dup One", courseEndDate: "2027-05-31" },
        { rollNo: "23DUP99", course: "B.Tech ECE", batch: "2023-2027", studentName: "Dup Two", courseEndDate: "2027-05-31" },
        { rollNo: "", course: "B.Tech CSE", batch: "2023-2027" }, // invalid row
      ],
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json().data.summary).toEqual({ total: 4, added: 3, updated: 0, errors: 1 });

    // List, patch & delete roster entry.
    const listedRoster = await social("GET", `/institutions/${abc.id}/roster?q=23CS001`, abc.rep.token);
    expect(listedRoster.statusCode).toBe(200);
    expect(listedRoster.json().data).toHaveLength(1);
    const rosterEntryId = listedRoster.json().data[0].id as string;
    const patchedRoster = await social("PATCH", `/institutions/${abc.id}/roster/${rosterEntryId}`, abc.rep.token, {
      studentName: "Ananya Rao",
    });
    expect(patchedRoster.statusCode).toBe(200);
    expect(patchedRoster.json().data.studentName).toBe("Ananya Rao");

    // 2. Mere user / non-linked / outsider has NO college access and cannot be issued records.
    expect((await social("GET", `/institutions/${abc.id}/students/${outsider.userId.toHexString()}`, abc.rep.token)).statusCode).toBe(403);
    expect(
      (
        await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, {
          userId: outsider.userId.toHexString(),
          issuerId: abc.issuerId,
          title: "Unlinked Cert",
          issuedOn: "2026-05-01",
        })
      ).statusCode,
    ).toBe(400);

    // 3. Ambiguous roster match: student submits 23DUP99 without course -> flagged ambiguous & approval BLOCKED (409).
    const ambigJoin = await social("POST", `/institutions/${abc.id}/join`, peer.token, {
      rollNo: "23DUP99",
      batch: "2023-2027",
    });
    expect(ambigJoin.statusCode).toBe(201);
    const ambigReqId = ambigJoin.json().data.id as string;

    const reqsBefore = await social("GET", `/institutions/${abc.id}/requests`, abc.rep.token);
    expect(reqsBefore.statusCode).toBe(200);
    const ambigView = reqsBefore.json().data.find((r: { id: string }) => r.id === ambigReqId);
    expect(ambigView.rosterMatch.status).toBe("ambiguous");
    expect(ambigView.rosterMatch.candidateCount).toBe(2);

    const blockedApprove = await social("POST", `/institutions/${abc.id}/requests/${ambigReqId}/approve`, abc.rep.token);
    expect(blockedApprove.statusCode).toBe(409);

    // Rejecting grants NO access.
    expect((await social("POST", `/institutions/${abc.id}/requests/${ambigReqId}/reject`, abc.rep.token, { reason: "Please specify branch" })).statusCode).toBe(200);
    expect((await social("GET", `/institutions/${abc.id}/students/${peer.userId.toHexString()}`, abc.rep.token)).statusCode).toBe(403);

    // 4. Mismatch -> Request Correction -> Student edits & resubmits -> Match -> Approved!
    const joinMismatch = await social("POST", `/institutions/${abc.id}/join`, student.token, {
      rollNo: "23CS001",
      course: "B.Tech ECE", // wrong course vs roster B.Tech CSE
      batch: "2023-2027",
      enrollmentStart: "2023-08-01",
      enrollmentEnd: "2027-05-31",
      consentScope: ["profile", "academic_records"],
    });
    expect(joinMismatch.statusCode).toBe(201);
    const reqId = joinMismatch.json().data.id as string;

    // Pending student has NO college access yet.
    expect((await social("GET", `/institutions/${abc.id}/students/${student.userId.toHexString()}`, abc.rep.token)).statusCode).toBe(403);

    const reqList1 = await social("GET", `/institutions/${abc.id}/requests`, abc.rep.token);
    const item1 = reqList1.json().data.find((r: { id: string }) => r.id === reqId);
    expect(item1.rosterMatch.status).toBe("mismatch");
    expect(item1.rosterMatch.mismatchedFields).toContain("course");

    // Rep requests correction.
    const corr = await social("POST", `/institutions/${abc.id}/requests/${reqId}/request-correction`, abc.rep.token, {
      reason: "Your course does not match B.Tech CSE on our roster.",
      fields: ["course"],
    });
    expect(corr.statusCode).toBe(200);
    expect(corr.json().data.status).toBe("correction_requested");
    expect(corr.json().data.correctionFields).toEqual(["course"]);
    expect((await notes(student.userId, "institution.student_correction_requested")).length).toBe(1);

    // Student cannot create duplicate join while correction is open.
    expect((await social("POST", `/institutions/${abc.id}/join`, student.token, { rollNo: "23CS001" })).statusCode).toBe(409);

    // Student edits and resubmits with matching course.
    const resubmitted = await social("PATCH", `/institutions/${abc.id}/requests/${reqId}`, student.token, {
      course: "B.Tech CSE",
    });
    expect(resubmitted.statusCode).toBe(200);
    expect(resubmitted.json().data.status).toBe("requested");
    expect(resubmitted.json().data.course).toBe("B.Tech CSE");

    // Roster now shows exact match with courseEndDate from roster.
    const reqList2 = await social("GET", `/institutions/${abc.id}/requests?status=requested`, abc.rep.token);
    const item2 = reqList2.json().data.find((r: { id: string }) => r.id === reqId);
    expect(item2.rosterMatch.status).toBe("match");
    expect(item2.rosterMatch.courseEndDate).toBe("2027-05-31");

    // Approve without body -> inherits verified courseEndDate from matched roster row!
    const approved = await social("POST", `/institutions/${abc.id}/requests/${reqId}/approve`, abc.rep.token);
    expect(approved.statusCode).toBe(200);
    expect(approved.json().data.status).toBe("active");
    expect(approved.json().data.courseEndAt).toBeTruthy();
    expect(approved.json().data.accessActive).toBe(true);
    expect(approved.json().data.revenueEligible).toBe(true);

    // ABC rep can read student's consented data (profile + academic_records ONLY; achievements/reviews are null!).
    const readAbc = await social("GET", `/institutions/${abc.id}/students/${student.userId.toHexString()}`, abc.rep.token);
    expect(readAbc.statusCode).toBe(200);
    expect(readAbc.json().data.consentedData.profile).toMatchObject({ rollNo: "23CS001", course: "B.Tech CSE", batch: "2023-2027" });
    expect(readAbc.json().data.consentedData.academicRecordsCount).toBe(0);
    expect(readAbc.json().data.consentedData.achievementsCount).toBeNull();
    expect(readAbc.json().data.consentedData.reviewsCount).toBeNull();

    // Another college (XYZ) CANNOT read student or issue records to them.
    expect((await social("GET", `/institutions/${xyz.id}/students/${student.userId.toHexString()}`, xyz.rep.token)).statusCode).toBe(403);
    expect(
      (
        await social("POST", `/institutions/${xyz.id}/certificates`, xyz.rep.token, {
          userId: student.userId.toHexString(),
          issuerId: xyz.issuerId,
          title: "Unauthorized XYZ Cert",
          issuedOn: "2026-05-01",
        })
      ).statusCode,
    ).toBe(400);

    // Student withdraws general access consent -> ABC rep read immediately fails with 403, WITHOUT ending enrollment or changing graduation status.
    const withdrawn = await social("POST", `/me/passport/institutions/${abc.id}/withdraw-consent`, student.token, { reason: "Privacy preference" });
    expect(withdrawn.statusCode).toBe(200);
    expect(withdrawn.json().data.status).toBe("active");
    expect(withdrawn.json().data.departureKind).toBeNull();
    expect(withdrawn.json().data.accessActive).toBe(false);
    expect(withdrawn.json().data.consentWithdrawnAt).toBeTruthy();

    expect((await social("GET", `/institutions/${abc.id}/students/${student.userId.toHexString()}`, abc.rep.token)).statusCode).toBe(403);
  });

  it("handles graduation (alumni) -> new college XYZ, immediate access & revenue cut, and preserves records in Passport", async () => {
    const abc = await setupCollege("ABC Degree College");
    const xyz = await setupCollege("XYZ PG University");
    const student = await signIn(stack);

    // Join ABC and approve.
    const reqAbc = await social("POST", `/institutions/${abc.id}/join`, student.token, {
      rollNo: "21UG101",
      course: "B.Sc",
      batch: "2021-2024",
      consentScope: ["profile", "academic_records"],
    });
    expect((await social("POST", `/institutions/${abc.id}/requests/${reqAbc.json().data.id}/approve`, abc.rep.token)).statusCode).toBe(200);

    // Issue a verified record from ABC.
    const issued = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, {
      userId: student.userId.toHexString(),
      issuerId: abc.issuerId,
      kind: "certificate",
      title: "B.Sc Provisional Degree",
      issuedOn: "2026-06-01",
    });
    expect(issued.statusCode).toBe(201);

    // Purchase while active at ABC -> earns ABC revenue share.
    await shopOrder(student.userId, new Date(Date.now() + 1000));
    expect(await runInstitutionShares(stack.app, stack.db)).toEqual({ shares: 1, clawbacks: 0, closed: 0 });

    // ABC graduates the student -> marked `alumni`, access & revenue stop immediately.
    const grad = await social("POST", `/institutions/${abc.id}/students/${student.userId.toHexString()}/graduate`, abc.rep.token);
    expect(grad.statusCode).toBe(200);
    expect(grad.json().data.status).toBe("ended");
    expect(grad.json().data.endReason).toBe("graduated");
    expect(grad.json().data.departureKind).toBe("alumni");
    expect(grad.json().data.accessActive).toBe(false);
    expect(grad.json().data.revenueEligible).toBe(false);
    expect((await notes(student.userId, "institution.student_graduated")).length).toBe(1);

    // ABC rep immediately loses general access.
    expect((await social("GET", `/institutions/${abc.id}/students/${student.userId.toHexString()}`, abc.rep.token)).statusCode).toBe(403);

    // Purchase AFTER graduation -> ABC earns ZERO new shares!
    await shopOrder(student.userId, new Date(Date.now() + 10_000));
    expect(await runInstitutionShares(stack.app, stack.db)).toEqual({ shares: 0, clawbacks: 0, closed: 0 });

    // Student joins XYZ with limited consentScope: ["achievements"] (no profile!).
    const reqXyz = await social("POST", `/institutions/${xyz.id}/join`, student.token, {
      rollNo: "26PG007",
      course: "M.Sc",
      batch: "2026-2028",
      consentScope: ["achievements"],
    });
    expect((await social("POST", `/institutions/${xyz.id}/requests/${reqXyz.json().data.id}/approve`, xyz.rep.token)).statusCode).toBe(200);

    // XYZ sees ONLY consented scope (`achievementsCount: 0`, `profile: null`, `academicRecordsCount: null`).
    const readXyz = await social("GET", `/institutions/${xyz.id}/students/${student.userId.toHexString()}`, xyz.rep.token);
    expect(readXyz.statusCode).toBe(200);
    expect(readXyz.json().data.consentedData.profile).toBeNull();
    expect(readXyz.json().data.consentedData.academicRecordsCount).toBeNull();
    expect(readXyz.json().data.consentedData.achievementsCount).toBe(0);

    // Manage Institution Access shows XYZ current and ABC alumni in history.
    const managed = await social("GET", "/me/passport/institutions", student.token);
    expect(managed.statusCode).toBe(200);
    expect(managed.json().data.current.institution.id).toBe(xyz.id);
    expect(managed.json().data.history[0]).toMatchObject({
      status: "ended",
      departureKind: "alumni",
      endReason: "graduated",
      accessActive: false,
      revenueEligible: false,
    });

    // Verified ABC record remains in student's Passport!
    const myRecords = await social("GET", "/me/passport/records", student.token);
    expect(myRecords.statusCode).toBe(200);
    expect(myRecords.json().data).toHaveLength(1);
    expect(myRecords.json().data[0].title).toBe("B.Sc Provisional Degree");
  });

  it("handles direct transfer and simultaneous concurrent approvals with at most ONE active college and immediate old-college cutoff", async () => {
    const colA = await setupCollege("College Alpha");
    const colB = await setupCollege("College Beta");
    const colC = await setupCollege("College Gamma");
    const student = await signIn(stack);

    // Active at College A.
    const reqA = await social("POST", `/institutions/${colA.id}/join`, student.token, { rollNo: "A01" });
    expect((await social("POST", `/institutions/${colA.id}/requests/${reqA.json().data.id}/approve`, colA.rep.token)).statusCode).toBe(200);

    // Open join requests to BOTH College B and College C simultaneously!
    const reqB = await social("POST", `/institutions/${colB.id}/join`, student.token, { rollNo: "B01" });
    const reqC = await social("POST", `/institutions/${colC.id}/join`, student.token, { rollNo: "C01" });
    expect(reqB.statusCode).toBe(201);
    expect(reqC.statusCode).toBe(201);

    // Simultaneous approvals from College B and College C.
    const [resB, resC] = await Promise.all([
      social("POST", `/institutions/${colB.id}/requests/${reqB.json().data.id}/approve`, colB.rep.token),
      social("POST", `/institutions/${colC.id}/requests/${reqC.json().data.id}/approve`, colC.rep.token),
    ]);
    // At least one succeeds; neither can leave 2 active colleges.
    expect([resB.statusCode, resC.statusCode].some((s) => s === 200)).toBe(true);

    const activeLinks = await stack.db.institutionStudents.find({ userId: student.userId, status: "active" }).toArray();
    expect(activeLinks).toHaveLength(1);

    // College A is immediately cut off (marked `former` / `switched`, rep read fails with 403).
    const linkA = await stack.db.institutionStudents.findOne({ institutionId: new ObjectId(colA.id), userId: student.userId });
    expect(linkA?.status).toBe("ended");
    expect(linkA?.endReason).toBe("switched");
    expect(linkA?.departureKind).toBe("former");
    expect((await social("GET", `/institutions/${colA.id}/students/${student.userId.toHexString()}`, colA.rep.token)).statusCode).toBe(403);
  });

  it("supports student self-exit ('I'm out of this college') without approval/transfer, idempotent repeated taps, and immediate revenue stop", async () => {
    const col = await setupCollege("Self Exit College");
    const student = await signIn(stack);

    const req = await social("POST", `/institutions/${col.id}/join`, student.token, { rollNo: "EX01" });
    expect((await social("POST", `/institutions/${col.id}/requests/${req.json().data.id}/approve`, col.rep.token)).statusCode).toBe(200);

    // First exit tap: ends link immediately without any college approval or second college.
    const exit1 = await social("POST", `/me/passport/institutions/${col.id}/exit`, student.token, {});
    expect(exit1.statusCode).toBe(200);
    expect(exit1.json().data.alreadyEnded).toBe(false);
    expect(exit1.json().data.link.status).toBe("ended");
    expect(exit1.json().data.link.departureKind).toBe("former");
    expect(exit1.json().data.link.endReason).toBe("left");
    expect(exit1.json().data.link.accessActive).toBe(false);
    expect(exit1.json().data.link.revenueEligible).toBe(false);
    const originalEndAt = exit1.json().data.link.endAt as string;

    // Repeated tap with a fresh idempotency key is idempotent and preserves original endAt!
    const exit2 = await social("POST", `/me/passport/institutions/${col.id}/exit`, student.token, {});
    expect(exit2.statusCode).toBe(200);
    expect(exit2.json().data.alreadyEnded).toBe(true);
    expect(exit2.json().data.link.endAt).toBe(originalEndAt);

    // Rep immediately loses access and post-exit purchases produce zero revenue share.
    expect((await social("GET", `/institutions/${col.id}/students/${student.userId.toHexString()}`, col.rep.token)).statusCode).toBe(403);
    await shopOrder(student.userId, new Date(Date.now() + 5000));
    expect(await runInstitutionShares(stack.app, stack.db)).toEqual({ shares: 0, clawbacks: 0, closed: 0 });
  });

  it("hides a linked student's details without live profile consent, and audits each representative's read", async () => {
    const col = await setupCollege("Consent College");
    const student = await signIn(stack);
    const ref = student.userId.toHexString();
    const asked = await social("POST", `/institutions/${col.id}/join`, student.token, {
      rollNo: "SECRET77",
      course: "B.Tech CSE",
      batch: "2023-2027",
      consentScope: ["academic_records"],
    });
    // The request itself is shown in full: that is what the college checks.
    expect((await social("GET", `/institutions/${col.id}/requests`, col.rep.token)).json().data[0].rollNo).toBe("SECRET77");
    expect((await social("POST", `/institutions/${col.id}/requests/${asked.json().data.id}/approve`, col.rep.token)).statusCode).toBe(200);

    const read = await social("GET", `/institutions/${col.id}/students/${ref}`, col.rep.token);
    expect(read.statusCode).toBe(200);
    expect(read.json().data.consentedData.profile).toBeNull();
    expect(read.json().data.link).toMatchObject({ rollNo: null, course: null, batch: null });
    expect(JSON.stringify(read.json())).not.toContain("SECRET77");
    expect(await stack.db.auditLogs.countDocuments({ action: "institution.student.viewed" })).toBe(1);

    const students = async (q = "") => (await social("GET", `/institutions/${col.id}/students${q}`, col.rep.token)).json().data as { rollNo: string | null }[];
    expect((await students())[0]!.rollNo).toBeNull();
    expect(await students("?q=SECRET77")).toHaveLength(0);

    // With profile consent they are shown and found, until it is withdrawn.
    await stack.db.institutionStudents.updateOne({ userId: student.userId }, { $set: { consentScope: ["profile"] } });
    expect((await students("?q=SECRET77"))[0]!.rollNo).toBe("SECRET77");
    expect((await social("POST", `/me/passport/institutions/${col.id}/withdraw-consent`, student.token, {})).statusCode).toBe(200);
    expect((await students())[0]!.rollNo).toBeNull();
    expect(await students("?q=SECRET77")).toHaveLength(0);
  });

  it("never reads an empty consent scope as permission, and lets a student restore or change consent on their active link", async () => {
    const col = await setupCollege("Restore College");
    const student = await signIn(stack);
    const outsider = await signIn(stack);
    const ref = student.userId.toHexString();
    const consent = (body: object, token = student.token) => social("PUT", `/me/passport/institutions/${col.id}/consent`, token, body);
    const read = () => social("GET", `/institutions/${col.id}/students/${ref}`, col.rep.token);
    const link = () => stack.db.institutionStudents.findOne({ userId: student.userId });

    expect((await social("POST", `/institutions/${col.id}/join`, student.token, { rollNo: "RST01", consentScope: [] })).statusCode).toBe(400);
    const asked = await social("POST", `/institutions/${col.id}/join`, student.token, { rollNo: "RST01" });
    expect(asked.statusCode).toBe(201);
    // Not on a request that is still waiting, nor for anyone else.
    expect((await consent({ consentScope: ["profile"] })).statusCode).toBe(404);
    expect((await social("POST", `/institutions/${col.id}/requests/${asked.json().data.id}/approve`, col.rep.token)).statusCode).toBe(200);
    expect((await consent({ consentScope: ["profile"] }, outsider.token)).statusCode).toBe(404);

    // A stored empty list grants nothing.
    await stack.db.institutionStudents.updateOne({ userId: student.userId }, { $set: { consentScope: [] } });
    const empty = (await read()).json().data;
    expect(empty.link).toMatchObject({ consentScope: [], rollNo: null });
    expect(empty.consentedData).toEqual({ profile: null, academicRecordsCount: null, achievementsCount: null, reviewsCount: null });
    expect((await social("GET", `/institutions/${col.id}/students?q=RST01`, col.rep.token)).json().data).toHaveLength(0);

    // Withdrawn, then restored on the same link.
    expect((await social("POST", `/me/passport/institutions/${col.id}/withdraw-consent`, student.token, {})).statusCode).toBe(200);
    expect((await read()).statusCode).toBe(403);
    expect((await consent({ consentScope: [] })).statusCode).toBe(400);
    expect((await consent({})).statusCode).toBe(400);
    expect((await read()).statusCode).toBe(403);
    const before = (await link())!;
    const restored = await consent({ consentScope: ["profile"] });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().data).toMatchObject({ id: before._id.toHexString(), status: "active", consentScope: ["profile"], consentWithdrawnAt: null, accessActive: true });
    expect((await read()).json().data.consentedData.profile.rollNo).toBe("RST01");
    expect(await stack.db.institutionStudents.countDocuments({ userId: student.userId })).toBe(1);
    const audit = await stack.db.auditLogs.findOne({ action: "passport.institution.consent_restored" });
    expect(audit?.diff).toMatchObject({ consentScope: { from: [], to: ["profile"] }, consentWithdrawnAt: { to: null } });

    // Changed while live. An end that passed has to be chosen again.
    expect((await consent({ consentScope: ["achievements"] })).statusCode).toBe(200);
    expect((await read()).json().data.consentedData.profile).toBeNull();
    expect(await stack.db.auditLogs.countDocuments({ action: "passport.institution.consent_changed" })).toBe(1);
    await stack.db.institutionStudents.updateOne({ userId: student.userId }, { $set: { consentExpiresAt: new Date(Date.now() - 1000) } });
    expect((await consent({ consentScope: ["profile"] })).statusCode).toBe(400);
    expect((await consent({ consentScope: ["profile"], consentExpiresAt: new Date(Date.now() - 1000).toISOString() })).statusCode).toBe(400);
    expect((await consent({ consentScope: ["profile"], consentExpiresAt: null })).json().data).toMatchObject({ consentExpiresAt: null, accessActive: true });

    // Gone once the link has ended.
    expect((await social("POST", `/me/passport/institutions/${col.id}/exit`, student.token, {})).statusCode).toBe(200);
    expect((await consent({ consentScope: ["profile"] })).statusCode).toBe(404);
  });

  it("auto-ends links at verified courseEndAt, supports verified extension before expiry, and keeps legacy links without courseEndAt working", async () => {
    const col = await setupCollege("Expiry & Legacy College");
    const expiring = await signIn(stack);
    const legacy = await signIn(stack);

    // 1. Expiring student approved with courseEndDate -> extended by rep -> then simulated past courseEndAt auto-ends on read & stops revenue.
    const req1 = await social("POST", `/institutions/${col.id}/join`, expiring.token, { rollNo: "EXP01" });
    const app1 = await social("POST", `/institutions/${col.id}/requests/${req1.json().data.id}/approve`, col.rep.token, {
      courseEndDate: "2027-05-31",
    });
    expect(app1.statusCode).toBe(200);

    // Rep extends courseEndDate with verified reason.
    const ext = await social("PATCH", `/institutions/${col.id}/students/${expiring.userId.toHexString()}/course-end`, col.rep.token, {
      courseEndDate: "2027-12-31",
      reason: "Approved 6-month project extension",
    });
    expect(ext.statusCode).toBe(200);
    expect((await notes(expiring.userId, "institution.course_end_extended")).length).toBe(1);

    // Backdate courseEndAt to the past to simulate passing the verified course end date.
    const pastEnd = new Date(Date.now() - 60_000);
    await stack.db.institutionStudents.updateOne(
      { institutionId: new ObjectId(col.id), userId: expiring.userId, status: "active" },
      { $set: { courseEndAt: pastEnd } },
    );

    // Live access check immediately enforces expiry (403) and closes the link automatically!
    expect((await social("GET", `/institutions/${col.id}/students/${expiring.userId.toHexString()}`, col.rep.token)).statusCode).toBe(403);
    const expiredDoc = await stack.db.institutionStudents.findOne({ institutionId: new ObjectId(col.id), userId: expiring.userId });
    expect(expiredDoc?.status).toBe("ended");
    expect(expiredDoc?.endReason).toBe("course_ended");
    expect(expiredDoc?.departureKind).toBe("former");
    expect((await notes(expiring.userId, "institution.link_expired")).length).toBe(1);

    // Purchase after courseEndAt earns ZERO share.
    await shopOrder(expiring.userId, new Date(Date.now() + 5000));
    expect(await runInstitutionShares(stack.app, stack.db)).toEqual({ shares: 0, clawbacks: 0, closed: 0 });

    // 2. Legacy link (no courseEndAt, no consentScope field) continues working seamlessly!
    const req2 = await social("POST", `/institutions/${col.id}/join`, legacy.token, { rollNo: "LEG01" });
    expect((await social("POST", `/institutions/${col.id}/requests/${req2.json().data.id}/approve`, col.rep.token)).statusCode).toBe(200);
    await stack.db.institutionStudents.updateOne(
      { institutionId: new ObjectId(col.id), userId: legacy.userId },
      { $unset: { courseEndAt: "", consentScope: "", consentGrantedAt: "", batch: "" } },
    );
    const legacyRead = await social("GET", `/institutions/${col.id}/students/${legacy.userId.toHexString()}`, col.rep.token);
    expect(legacyRead.statusCode).toBe(200);
    expect(legacyRead.json().data.link.consentScope).toEqual(["profile", "academic_records"]);
    expect(legacyRead.json().data.link.accessActive).toBe(true);
    expect(legacyRead.json().data.link.revenueEligible).toBe(true);
  });
});
