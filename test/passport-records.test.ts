import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signIn, startStack, web, type Stack } from "./helpers.js";
import { stamp, type NotificationType } from "../src/platform/db.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function makePdf(label = "Official Marksheet"): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const p = pdf.addPage([400, 300]);
  p.drawText(label, { x: 20, y: 240, size: 14 });
  return Buffer.from(await pdf.save());
}

describe("passport records (Part 2: More college records)", () => {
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
      db.passportEntries.deleteMany({}),
      db.passportSettings.deleteMany({}),
      db.passportFiles.deleteMany({}),
      db.institutions.deleteMany({}),
      db.institutionReps.deleteMany({}),
      db.institutionStudents.deleteMany({}),
      db.certificateIssuers.deleteMany({}),
      db.certificates.deleteMany({}),
      db.communities.deleteMany({}),
      db.communityMembers.deleteMany({}),
      db.notifications.deleteMany({}),
      db.auditLogs.deleteMany({}),
      db.postMedia.deleteMany({}),
    ]);
    stack.printFiles.objects.clear();
  });

  const call = (base: string) => (method: Method, url: string, token?: string, payload?: object, idempotencyKey?: string) =>
    stack.app.inject({
      method,
      url: `${base}${url}`,
      headers: {
        ...web(token),
        ...(method === "GET" || method === "DELETE" ? {} : { "idempotency-key": idempotencyKey ?? randomUUID() }),
      },
      payload,
    });

  const social = call("/v1/social");
  const rux = call("/v1/ruxstar");
  const account = call("/v1/account");
  const notes = (userId: ObjectId, type: NotificationType) => stack.db.notifications.find({ userId, type }).toArray();

  const ensureUsername = async (user: User) => {
    const found = await stack.db.users.findOne({ _id: user.userId }, { projection: { username: 1 } });
    if (found?.username) return found.username;
    const username = `u${user.userId.toHexString().slice(-12)}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { username } });
    return username;
  };

  let seq = 0;
  const setupCollege = async (label = "ABC College") => {
    const rep = await signIn(stack);
    const created = await social("POST", "/institutions", rep.token, {
      name: `${label} ${++seq}`,
      type: "college",
      city: "Hyderabad",
      address: "Madhapur, Hyderabad 500081",
      designation: "Controller of Exams",
      officialEmail: `coe${seq}@college.example`,
      proof: `ID COE-${seq}`,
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

  const linkStudent = async (institutionId: string, rep: User, student: User, rollNo: string) => {
    const asked = await social("POST", `/institutions/${institutionId}/join`, student.token, { rollNo, course: "B.Tech CSE", year: 3 });
    expect(asked.statusCode).toBe(201);
    expect((await social("POST", `/institutions/${institutionId}/requests/${asked.json().data.id}/approve`, rep.token)).statusCode).toBe(200);
  };

  it("supports all 4 record kinds, marks, shared feedback, private internal notes, private PDFs, preview and safe public verify", async () => {
    const abc = await setupCollege("ABC College");
    const xyz = await setupCollege("XYZ College");
    const student = await signIn(stack);
    const outsider = await signIn(stack);
    const username = await ensureUsername(student);
    await linkStudent(abc.id, abc.rep, student, "23CS101");

    // Reject non-PDF upload.
    const badPdf = await stack.app.inject({
      method: "POST",
      url: `/v1/social/institutions/${abc.id}/certificates/files`,
      headers: { ...web(abc.rep.token), "content-type": "application/pdf", "idempotency-key": randomUUID() },
      payload: Buffer.from("plain text not pdf"),
    });
    expect(badPdf.statusCode).toBe(422);

    // Upload a valid private PDF.
    const pdfBytes = await makePdf("Sem 4 Marksheet");
    const up = await stack.app.inject({
      method: "POST",
      url: `/v1/social/institutions/${abc.id}/certificates/files`,
      headers: {
        ...web(abc.rep.token),
        "content-type": "application/pdf",
        "x-file-name": "Sem4-Marksheet.pdf",
        "idempotency-key": randomUUID(),
      },
      payload: pdfBytes,
    });
    expect(up.statusCode).toBe(201);
    const pdfFileId: string = up.json().data.id;

    const payload = {
      issuerId: abc.issuerId,
      userId: student.userId.toHexString(),
      kind: "marksheet" as const,
      title: "Semester 4 Official Marksheet",
      description: "B.Tech CSE Semester 4 results",
      issuedOn: "2026-06-01",
      period: "Semester 4",
      eventOrCourse: "B.Tech CSE",
      marks: {
        score: "9.2",
        maxScore: "10.0",
        grade: "A+",
        percentage: 92,
        subjects: [
          { name: "Algorithms", score: "95", maxScore: "100", grade: "O" },
          { name: "Operating Systems", score: "89", maxScore: "100", grade: "A+" },
        ],
      },
      feedback: "Consistent performance across labs and theory.",
      internalNotes: "CONFIDENTIAL: Re-evaluated OS paper by Dr. Rao on 2026-05-29.",
      pdfFileId,
      clientRef: "sem4-23CS101",
    };

    // Preview does not write or notify.
    const preview = await social("POST", `/institutions/${abc.id}/certificates/preview`, abc.rep.token, payload);
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data).toMatchObject({
      duplicate: false,
      existingRecordId: null,
      internalNotes: payload.internalNotes,
      studentVisible: {
        kind: "marksheet",
        title: payload.title,
        period: "Semester 4",
        eventOrCourse: "B.Tech CSE",
        feedback: payload.feedback,
        hasPdf: true,
        pdfName: "Sem4-Marksheet.pdf",
      },
    });
    expect(await stack.db.certificates.countDocuments({})).toBe(0);
    expect(await notes(student.userId, "institution.certificate_issued")).toHaveLength(0);

    // Issue record, then retry with BOTH same Idempotency-Key AND different Idempotency-Key (same clientRef).
    const idem = randomUUID();
    const issued = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, payload, idem);
    expect(issued.statusCode).toBe(201);
    const rec = issued.json().data;
    expect(rec).toMatchObject({
      kind: "marksheet",
      period: "Semester 4",
      eventOrCourse: "B.Tech CSE",
      feedback: payload.feedback,
      internalNotes: payload.internalNotes,
      version: 1,
      deliveryStatus: "delivered",
      pdf: { name: "Sem4-Marksheet.pdf", contentType: "application/pdf", bytes: pdfBytes.length },
    });
    expect(rec.versions).toHaveLength(1);
    expect(rec.versions[0].action).toBe("issued");

    const retrySameKey = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, payload, idem);
    expect(retrySameKey.statusCode).toBe(201);
    expect(retrySameKey.json().data.id).toBe(rec.id);

    const retryNewKey = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, payload, randomUUID());
    expect(retryNewKey.statusCode).toBe(201);
    expect(retryNewKey.json().data.id).toBe(rec.id);

    // Exactly ONE record and ONE notification!
    expect(await stack.db.certificates.countDocuments({ userId: student.userId })).toBe(1);
    expect(await notes(student.userId, "institution.certificate_issued")).toHaveLength(1);

    // Student sees marks, feedback, PDF metadata and version history — NEVER internalNotes!
    const myRecordRes = await social("GET", `/me/passport/records/${rec.id}`, student.token);
    expect(myRecordRes.statusCode).toBe(200);
    const myRecord = myRecordRes.json().data;
    expect(myRecord).toMatchObject({
      id: rec.id,
      kind: "marksheet",
      verification: "institution_verified",
      section: "education",
      marks: payload.marks,
      feedback: payload.feedback,
      pdf: { name: "Sem4-Marksheet.pdf" },
    });
    expect("internalNotes" in myRecord).toBe(false);
    expect(JSON.stringify(myRecord)).not.toContain("CONFIDENTIAL");

    // Passport overview & timeline also never leak internalNotes.
    const overview = (await social("GET", "/me/passport", student.token)).json().data;
    expect(JSON.stringify(overview)).not.toContain("CONFIDENTIAL");
    expect(overview.timeline[0]).toMatchObject({ id: rec.id, recordKind: "marksheet", hasAttachment: true });

    // Private PDF access checks: issuing rep and owning student can read; other student & other college cannot.
    const studentPdf = await stack.app.inject({ method: "GET", url: `/v1/social/me/passport/records/${rec.id}/file`, headers: web(student.token) });
    expect(studentPdf.statusCode).toBe(200);
    expect(studentPdf.headers["content-type"]).toBe("application/pdf");
    expect(studentPdf.headers["cache-control"]).toBe("private, no-store");
    expect(studentPdf.rawPayload.equals(pdfBytes)).toBe(true);

    const repPdf = await stack.app.inject({
      method: "GET",
      url: `/v1/social/institutions/${abc.id}/certificates/${rec.id}/file`,
      headers: web(abc.rep.token),
    });
    expect(repPdf.statusCode).toBe(200);
    expect(repPdf.rawPayload.equals(pdfBytes)).toBe(true);

    expect((await stack.app.inject({ method: "GET", url: `/v1/social/me/passport/records/${rec.id}/file`, headers: web(outsider.token) })).statusCode).toBe(404);
    expect((await stack.app.inject({ method: "GET", url: `/v1/social/me/passport/records/${rec.id}/file`, headers: web() })).statusCode).toBe(401);
    expect((await stack.app.inject({ method: "GET", url: `/v1/social/institutions/${abc.id}/certificates/${rec.id}/file`, headers: web(xyz.rep.token) })).statusCode).toBe(403);
    expect((await stack.app.inject({ method: "GET", url: `/v1/social/institutions/${xyz.id}/certificates/${rec.id}/file`, headers: web(xyz.rep.token) })).statusCode).toBe(404);

    // Public verify MUST NOT reveal marks, feedback, internalNotes or private PDF!
    const verify = await social("GET", `/certificates/verify/${rec.credentialId}`);
    expect(verify.statusCode).toBe(200);
    const vData = verify.json().data;
    expect(vData).toMatchObject({ credentialId: rec.credentialId, kind: "marksheet", status: "valid", version: 1, title: payload.title });
    expect("marks" in vData).toBe(false);
    expect("feedback" in vData).toBe(false);
    expect("internalNotes" in vData).toBe(false);
    expect("pdf" in vData).toBe(false);
    expect(JSON.stringify(vData)).not.toContain("CONFIDENTIAL");
    expect(JSON.stringify(vData)).not.toContain("Consistent performance");
    expect(JSON.stringify(vData)).not.toContain("Algorithms");

    // Even if student marks it shown on public profile, public profile never reveals marks, feedback, notes or PDF.
    expect((await social("PATCH", `/me/certificates/${rec.id}`, student.token, { shown: true })).statusCode).toBe(200);
    const pub = (await account("GET", `/profiles/${username}`)).json().data;
    expect(pub.certificates).toHaveLength(1);
    expect("marks" in pub.certificates[0]).toBe(false);
    expect("feedback" in pub.certificates[0]).toBe(false);
    expect("internalNotes" in pub.certificates[0]).toBe(false);
    expect("pdf" in pub.certificates[0]).toBe(false);

    // Also test achievement & academic_review kinds and section mapping.
    const ach = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, {
      issuerId: abc.issuerId,
      userId: student.userId.toHexString(),
      kind: "achievement",
      title: "Best Cityscape",
      eventOrCourse: "Annual Photo Fest",
      issuedOn: "2026-06-10",
    });
    expect(ach.statusCode).toBe(201);
    const rev = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, {
      issuerId: abc.issuerId,
      userId: student.userId.toHexString(),
      kind: "academic_review",
      title: "Mentor End-of-Term Review",
      period: "Spring 2026",
      issuedOn: "2026-06-12",
      feedback: "Strong capstone leadership.",
      internalNotes: "Recommend for teaching assistantship.",
    });
    expect(rev.statusCode).toBe(201);

    const achMine = (await social("GET", `/me/passport/records/${ach.json().data.id}`, student.token)).json().data;
    expect(achMine.section).toBe("achievements");
    const revList = (await social("GET", "/me/passport/records?kind=academic_review", student.token)).json().data;
    expect(revList).toHaveLength(1);
    expect(revList[0].feedback).toBe("Strong capstone leadership.");
    expect("internalNotes" in revList[0]).toBe(false);
  });

  it("handles bulk preview and bulk issue with row errors, skipped unmatched/ambiguous students and zero duplicates on retry", async () => {
    const abc = await setupCollege("Bulk College");
    const s1 = await signIn(stack);
    const s2 = await signIn(stack);
    const s3 = await signIn(stack);
    const outsider = await signIn(stack);

    await linkStudent(abc.id, abc.rep, s1, "23CS001");
    // Two students sharing the same roll number -> ambiguous if matched by rollNo only.
    await linkStudent(abc.id, abc.rep, s2, "DUP-99");
    await linkStudent(abc.id, abc.rep, s3, "DUP-99");

    const bulkPayload = {
      issuerId: abc.issuerId,
      rows: [
        // 0: valid by rollNo
        { rollNo: "23cs001", kind: "achievement", title: "Dean's List 2026", issuedOn: "2026-05-01", period: "2025-26", feedback: "Top 5%" },
        // 1: valid by userId
        { userId: s2.userId.toHexString(), kind: "certificate", title: "Robotics Workshop", issuedOn: "2026-05-02" },
        // 2: duplicate of row 0 in same batch
        { rollNo: "23CS001", kind: "achievement", title: "Dean's List 2026", issuedOn: "2026-05-01", period: "2025-26" },
        // 3: unmatched outsider by userId
        { userId: outsider.userId.toHexString(), kind: "certificate", title: "Outsider Cert", issuedOn: "2026-05-01" },
        // 4: unmatched rollNo
        { rollNo: "NO-SUCH-ROLL", kind: "certificate", title: "Ghost Student", issuedOn: "2026-05-01" },
        // 5: ambiguous rollNo
        { rollNo: "DUP-99", kind: "certificate", title: "Ambiguous Roll", issuedOn: "2026-05-01" },
        // 6: invalid row (short title + bad date + bad kind)
        { rollNo: "23CS001", kind: "invalid_kind", title: "No", issuedOn: "2026-02-30" },
      ],
    };

    // Preview does not write anything.
    const preview = await social("POST", `/institutions/${abc.id}/certificates/bulk-preview`, abc.rep.token, bulkPayload);
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data.summary).toEqual({ total: 7, ready: 2, duplicates: 1, unmatched: 2, ambiguous: 1, errors: 1 });
    expect(await stack.db.certificates.countDocuments({})).toBe(0);

    // First bulk issue.
    const run1 = await social("POST", `/institutions/${abc.id}/certificates/bulk`, abc.rep.token, bulkPayload);
    expect(run1.statusCode).toBe(200);
    expect(run1.json().data.summary).toEqual({ total: 7, issued: 2, duplicates: 1, unmatched: 2, ambiguous: 1, errors: 1 });
    expect(run1.json().data.rows.map((r: { status: string }) => r.status)).toEqual([
      "issued",
      "issued",
      "duplicate",
      "unmatched",
      "unmatched",
      "ambiguous",
      "error",
    ]);
    expect(run1.json().data.rows[6].errors.length).toBeGreaterThanOrEqual(3);
    expect(await notes(s1.userId, "institution.certificate_issued")).toHaveLength(1);
    expect(await notes(s2.userId, "institution.certificate_issued")).toHaveLength(1);
    expect(await notes(outsider.userId, "institution.certificate_issued")).toHaveLength(0);

    // Retry the exact same bulk upload with a BRAND NEW Idempotency-Key -> zero duplicates, zero extra notifications!
    const run2 = await social("POST", `/institutions/${abc.id}/certificates/bulk`, abc.rep.token, bulkPayload, randomUUID());
    expect(run2.statusCode).toBe(200);
    expect(run2.json().data.summary).toEqual({ total: 7, issued: 0, duplicates: 3, unmatched: 2, ambiguous: 1, errors: 1 });
    expect(await stack.db.certificates.countDocuments({})).toBe(2);
    expect(await notes(s1.userId, "institution.certificate_issued")).toHaveLength(1);
    expect(await notes(s2.userId, "institution.certificate_issued")).toHaveLength(1);
  });

  it("audits corrections with version history, blocks non-issuing colleges from correcting or revoking, and keeps legacy certificates working", async () => {
    const abc = await setupCollege("Issuing College");
    const xyz = await setupCollege("Other College");
    const student = await signIn(stack);
    await linkStudent(abc.id, abc.rep, student, "23CS200");

    const pdf1 = await makePdf("v1");
    const up1 = await stack.app.inject({
      method: "POST",
      url: `/v1/social/institutions/${abc.id}/certificates/files`,
      headers: { ...web(abc.rep.token), "content-type": "application/pdf", "x-file-name": "v1.pdf", "idempotency-key": randomUUID() },
      payload: pdf1,
    });
    const issued = await social("POST", `/institutions/${abc.id}/certificates`, abc.rep.token, {
      issuerId: abc.issuerId,
      userId: student.userId.toHexString(),
      kind: "marksheet",
      title: "Semester 3 Marks",
      issuedOn: "2026-01-15",
      marks: { score: "8.5", maxScore: "10.0", grade: "A" },
      pdfFileId: up1.json().data.id,
    });
    expect(issued.statusCode).toBe(201);
    const certId: string = issued.json().data.id;
    const credId: string = issued.json().data.credentialId;

    // Another college CANNOT correct or revoke ABC's record.
    expect((await social("PATCH", `/institutions/${abc.id}/certificates/${certId}`, xyz.rep.token, { reason: "Trying to tamper", title: "Hacked" })).statusCode).toBe(403);
    expect((await social("PATCH", `/institutions/${xyz.id}/certificates/${certId}`, xyz.rep.token, { reason: "Trying to tamper", title: "Hacked" })).statusCode).toBe(404);
    expect((await social("POST", `/institutions/${abc.id}/certificates/${certId}/revoke`, xyz.rep.token, { reason: "Trying to revoke" })).statusCode).toBe(403);
    expect((await social("POST", `/institutions/${xyz.id}/certificates/${certId}/revoke`, xyz.rep.token, { reason: "Trying to revoke" })).statusCode).toBe(404);

    // Reason too short rejected.
    expect((await social("PATCH", `/institutions/${abc.id}/certificates/${certId}`, abc.rep.token, { reason: "fix", title: "Updated" })).statusCode).toBe(400);

    // Issuing college corrects marks & replaces PDF.
    const pdf2 = await makePdf("v2 corrected");
    const up2 = await stack.app.inject({
      method: "POST",
      url: `/v1/social/institutions/${abc.id}/certificates/files`,
      headers: { ...web(abc.rep.token), "content-type": "application/pdf", "x-file-name": "v2.pdf", "idempotency-key": randomUUID() },
      payload: pdf2,
    });
    expect(stack.printFiles.objects.size).toBe(2);

    const corrected = await social("PATCH", `/institutions/${abc.id}/certificates/${certId}`, abc.rep.token, {
      reason: "Re-evaluation increased Algorithms score",
      marks: { score: "9.0", maxScore: "10.0", grade: "A+" },
      feedback: "Updated after re-evaluation.",
      internalNotes: "Committee sign-off #42",
      pdfFileId: up2.json().data.id,
    });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json().data).toMatchObject({ version: 2, marks: { score: "9.0", grade: "A+" }, internalNotes: "Committee sign-off #42" });
    expect(corrected.json().data.versions).toHaveLength(2);
    expect(corrected.json().data.versions[1]).toMatchObject({
      version: 2,
      action: "corrected",
      reason: "Re-evaluation increased Algorithms score",
      actor: { id: abc.rep.userId.toHexString() },
    });
    // Old PDF cleaned up.
    expect(stack.printFiles.objects.size).toBe(1);
    expect(await notes(student.userId, "institution.certificate_corrected")).toHaveLength(1);

    // Verify shows updated version, still no marks/feedback/notes.
    expect((await social("GET", `/certificates/verify/${credId}`)).json().data).toMatchObject({ status: "valid", version: 2 });

    // Revoking appends v3, notifies student, updates verify, and blocks further corrections.
    const revoked = await social("POST", `/institutions/${abc.id}/certificates/${certId}/revoke`, abc.rep.token, { reason: "Superseded by revised transcript." });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.version).toBe(3);
    expect(revoked.json().data.versions.map((v: { action: string }) => v.action)).toEqual(["issued", "corrected", "revoked"]);
    expect(await notes(student.userId, "institution.certificate_revoked")).toHaveLength(1);
    expect((await social("GET", `/certificates/verify/${credId}`)).json().data).toMatchObject({ status: "revoked", version: 3 });
    expect((await social("PATCH", `/institutions/${abc.id}/certificates/${certId}`, abc.rep.token, { reason: "Try after revoke", title: "Nope" })).statusCode).toBe(409);

    // Legacy certificate document without `kind`, `version`, `versions`, `marks`, `pdf` keeps working cleanly!
    const legacyId = new ObjectId();
    await stack.db.certificates.insertOne({
      _id: legacyId,
      credentialId: "RX-LEG1-2345-6789",
      institutionId: new ObjectId(abc.id),
      issuerId: new ObjectId(abc.issuerId),
      institutionName: "Legacy College",
      issuerName: "Examination Cell",
      userId: student.userId,
      title: "Legacy Merit Certificate",
      description: "Issued before Part 2",
      issuedOn: "2025-12-01",
      file: null,
      shown: false,
      status: "valid",
      issuedBy: abc.rep.userId,
      revokedBy: null,
      revokedAt: null,
      revokeReason: null,
      ...stamp(),
    });
    const legacyMine = (await social("GET", `/me/passport/records/${legacyId.toHexString()}`, student.token)).json().data;
    expect(legacyMine).toMatchObject({ kind: "certificate", version: 1, title: "Legacy Merit Certificate" });
    expect(legacyMine.versions).toHaveLength(1);
    expect((await social("GET", "/certificates/verify/RX-LEG1-2345-6789")).json().data).toMatchObject({ kind: "certificate", status: "valid", version: 1 });
  });
});
