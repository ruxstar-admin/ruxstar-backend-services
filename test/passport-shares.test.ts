import { createHash, randomUUID } from "node:crypto";
import jsqr from "jsqr";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { maskShareToken } from "../src/app.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function makePdf(label = "Official Transcript"): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const p = pdf.addPage([400, 300]);
  p.drawText(label, { x: 20, y: 240, size: 14 });
  return Buffer.from(await pdf.save());
}

describe("passport temporary QR sharing (Part 4)", () => {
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
      db.passportShares.deleteMany({}),
      db.passportShareAccessLogs.deleteMany({}),
      db.institutions.deleteMany({}),
      db.institutionReps.deleteMany({}),
      db.institutionStudents.deleteMany({}),
      db.certificateIssuers.deleteMany({}),
      db.certificates.deleteMany({}),
      db.communities.deleteMany({}),
      db.communityMembers.deleteMany({}),
      db.notifications.deleteMany({}),
      db.auditLogs.deleteMany({}),
    ]);
    stack.printFiles.objects.clear();
    stack.media.clear();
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

  const uploadPassportFile = async (token: string, pdf: Buffer, filename = "project-report.pdf") =>
    stack.app.inject({
      method: "POST",
      url: "/v1/social/me/passport/files",
      headers: {
        ...web(token),
        "content-type": "application/pdf",
        "x-file-name": filename,
        "idempotency-key": randomUUID(),
      },
      payload: pdf,
    });

  const uploadCollegePdf = async (instId: string, token: string, pdf: Buffer, filename = "sem4-marksheet.pdf") =>
    stack.app.inject({
      method: "POST",
      url: `/v1/social/institutions/${instId}/certificates/files`,
      headers: {
        ...web(token),
        "content-type": "application/pdf",
        "x-file-name": filename,
        "idempotency-key": randomUUID(),
      },
      payload: pdf,
    });

  let seq = 0;
  const setupCollegeAndStudent = async () => {
    const rep = await signIn(stack);
    const student = await signIn(stack);
    const created = await social("POST", "/institutions", rep.token, {
      name: `Share Test College ${++seq}`,
      type: "college",
      city: "Hyderabad",
      address: "Gachibowli, Hyderabad",
      designation: "Registrar",
      officialEmail: `reg${seq}@share.example`,
      proof: `ID REG-${seq}`,
    });
    const instId: string = created.json().data.id;
    expect((await rux("POST", `/institutions/${instId}/verify`, admin.token)).statusCode).toBe(200);
    const repRow = (await stack.db.institutionReps.findOne({ institutionId: new ObjectId(instId), userId: rep.userId }))!;
    expect((await rux("POST", `/institution-reps/${repRow._id.toHexString()}/verify`, admin.token)).statusCode).toBe(200);
    const issuerId = (await social("POST", `/institutions/${instId}/certificate-issuers`, rep.token, { name: "Exams Office" })).json().data.id as string;

    const req = await social("POST", `/institutions/${instId}/join`, student.token, { rollNo: `SH${seq}` });
    expect((await social("POST", `/institutions/${instId}/requests/${req.json().data.id}/approve`, rep.token)).statusCode).toBe(200);
    return { instId, rep, student, issuerId };
  };

  it("creates hashed-token QR shares, enforces selected scope, view-only download blocks, live revocation/expiry, watermarks and access logs", async () => {
    const { instId, rep, student, issuerId } = await setupCollegeAndStudent();
    const verifier = await signIn(stack);
    const stranger = await signIn(stack);

    // 1. Create two self-added entries (one with private PDF, one unselected) + two college records (one selected with PDF & internalNotes, one unselected).
    const entryPdf = await makePdf("Student Portfolio PDF");
    const upEntry = await uploadPassportFile(student.token, entryPdf, "portfolio.pdf");
    expect(upEntry.statusCode).toBe(201);
    const selectedEntryId = (
      await social("POST", "/me/passport/entries", student.token, {
        section: "projects",
        title: "Autonomous Rover",
        description: "Built ROS2 rover",
        attachmentId: upEntry.json().data.id,
      })
    ).json().data.id as string;

    const unselectedEntryId = (
      await social("POST", "/me/passport/entries", student.token, {
        section: "career",
        title: "Private Draft Internship",
        description: "Not meant to be shared",
      })
    ).json().data.id as string;

    const recPdf = await makePdf("Official Sem 4 Marksheet");
    const upRec = await uploadCollegePdf(instId, rep.token, recPdf, "sem4.pdf");
    expect(upRec.statusCode).toBe(201);
    const selectedRecordId = (
      await social("POST", `/institutions/${instId}/certificates`, rep.token, {
        userId: student.userId.toHexString(),
        issuerId,
        kind: "marksheet",
        title: "Semester 4 Marksheet",
        issuedOn: "2026-06-15",
        marks: { score: "915", maxScore: "1000", grade: "A+", percentage: 91.5 },
        feedback: "Consistent performer",
        internalNotes: "CONFIDENTIAL STAFF NOTE — MUST NEVER LEAK",
        pdfFileId: upRec.json().data.id,
      })
    ).json().data.id as string;

    const unselectedRecordId = (
      await social("POST", `/institutions/${instId}/certificates`, rep.token, {
        userId: student.userId.toHexString(),
        issuerId,
        kind: "achievement",
        title: "Unshared Debate Prize",
        issuedOn: "2026-07-01",
      })
    ).json().data.id as string;

    // Validation checks: empty selection, >90 days, or unowned item all fail with 400.
    const in1h = new Date(Date.now() + 3_600_000).toISOString();
    expect((await social("POST", "/me/passport/shares", student.token, { endsAt: in1h })).statusCode).toBe(400);
    expect(
      (
        await social("POST", "/me/passport/shares", student.token, {
          entryIds: [selectedEntryId],
          endsAt: new Date(Date.now() + 95 * 24 * 3_600_000).toISOString(),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await social("POST", "/me/passport/shares", stranger.token, {
          entryIds: [selectedEntryId],
          endsAt: in1h,
        })
      ).statusCode,
    ).toBe(400);

    // 2. Create view-only (default) temporary share for selectedEntryId + selectedRecordId.
    const mediaBefore = stack.media.size;
    const created = await social("POST", "/me/passport/shares", student.token, {
      label: "Campus Recruiter View",
      entryIds: [selectedEntryId],
      recordIds: [selectedRecordId],
      endsAt: in1h,
    });
    expect(created.statusCode).toBe(201);
    const { share, token, shareUrl, qrDataUrl } = created.json().data;
    expect(share.allowDownload).toBe(false);
    expect(share.status).toBe("active");
    expect(shareUrl).toBe(`${stack.app.config.siteUrl}/passport/share/${token}`);
    expect(qrDataUrl.startsWith("data:image/png;base64,")).toBe(true);

    // QR PNG must NOT be uploaded to public media bucket, and MUST decode cleanly to shareUrl!
    expect(stack.media.size).toBe(mediaBefore);
    const qrPngBuf = Buffer.from(qrDataUrl.slice("data:image/png;base64,".length), "base64");
    const { data, info } = await sharp(qrPngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(jsqr.default(new Uint8ClampedArray(data), info.width, info.height)?.data).toBe(shareUrl);

    // Raw token MUST NEVER be stored in DB — only its SHA-256 hash!
    const stored = (await stack.db.passportShares.findOne({ _id: new ObjectId(share.id) }))!;
    expect(stored.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(stored)).not.toContain(token);
    const audits = await stack.db.auditLogs.find({ action: "passport.share.create" }).toArray();
    expect(JSON.stringify(audits)).not.toContain(token);

    // Listing shares never exposes raw token or tokenHash.
    const listed = await social("GET", "/me/passport/shares", student.token);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toHaveLength(1);
    expect(JSON.stringify(listed.json())).not.toContain(token);
    expect(JSON.stringify(listed.json())).not.toContain(stored.tokenHash);

    // 3. Verifier opens shared passport: sees ONLY selected items, NO internalNotes, plus watermark metadata!
    const opened = await social("GET", `/passport/share/${token}`, verifier.token);
    expect(opened.statusCode).toBe(200);
    expect(opened.headers["cache-control"]).toBe("private, no-store");
    const view = opened.json().data;
    expect(view.entries.map((e: { id: string }) => e.id)).toEqual([selectedEntryId]);
    expect(view.records.map((r: { id: string }) => r.id)).toEqual([selectedRecordId]);
    expect(view.records[0].status).toBe("valid");
    expect(JSON.stringify(view)).not.toContain("CONFIDENTIAL STAFF NOTE");
    expect(JSON.stringify(view)).not.toContain(unselectedEntryId);
    expect(JSON.stringify(view)).not.toContain(unselectedRecordId);
    expect(view.watermark.text).toContain("Shared via Ruxstar Passport");
    expect(view.watermark.screenshotNotice).toContain("Do not screenshot");

    // 4. File access: inline view works with watermark + private headers; ?download=1 is BLOCKED (403) and logged as denied_download!
    const viewRecFile = await social("GET", `/passport/share/${token}/records/${selectedRecordId}/file`, verifier.token);
    expect(viewRecFile.statusCode).toBe(200);
    expect(viewRecFile.headers["content-type"]).toBe("application/pdf");
    expect(viewRecFile.headers["content-disposition"]).toContain("inline");
    expect(viewRecFile.headers["cache-control"]).toBe("private, no-store");
    expect(viewRecFile.headers["x-content-type-options"]).toBe("nosniff");
    expect(viewRecFile.headers["x-passport-watermark"]).toContain("Shared via Ruxstar Passport");

    const viewEntryFile = await social("GET", `/passport/share/${token}/entries/${selectedEntryId}/file`, verifier.token);
    expect(viewEntryFile.statusCode).toBe(200);
    expect(viewEntryFile.headers["content-disposition"]).toContain("inline");

    const deniedDownload = await social("GET", `/passport/share/${token}/records/${selectedRecordId}/file?download=1`, verifier.token);
    expect(deniedDownload.statusCode).toBe(403);

    // Unselected item files return 404!
    expect((await social("GET", `/passport/share/${token}/records/${unselectedRecordId}/file`, verifier.token)).statusCode).toBe(404);
    expect((await social("GET", `/passport/share/${token}/entries/${unselectedEntryId}/file`, verifier.token)).statusCode).toBe(404);

    // 5. College revokes the verified record -> shared view IMMEDIATELY reflects live `status: "revoked"`!
    expect(
      (await social("POST", `/institutions/${instId}/certificates/${selectedRecordId}/revoke`, rep.token, { reason: "Recount pending" })).statusCode,
    ).toBe(200);
    const afterRecordRevoke = await social("GET", `/passport/share/${token}`);
    expect(afterRecordRevoke.statusCode).toBe(200);
    expect(afterRecordRevoke.json().data.records[0].status).toBe("revoked");

    // 6. Owner checks access logs (sees view, view_file, denied_download); stranger gets 404!
    const shareLogs = await social("GET", `/me/passport/shares/${share.id}/logs`, student.token);
    expect(shareLogs.statusCode).toBe(200);
    const actions = shareLogs.json().data.map((l: { action: string }) => l.action);
    expect(actions).toContain("view");
    expect(actions).toContain("view_file");
    expect(actions).toContain("denied_download");
    expect((await social("GET", `/me/passport/shares/${share.id}/logs`, stranger.token)).statusCode).toBe(404);
    expect((await social("GET", `/me/passport/shares/${share.id}`, stranger.token)).statusCode).toBe(404);

    // 7. Owner revokes share -> immediately invalidates share view & file fetches!
    const revoked = await social("POST", `/me/passport/shares/${share.id}/revoke`, student.token, { reason: "Interview completed" });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.status).toBe("revoked");
    expect((await social("GET", `/passport/share/${token}`)).statusCode).toBe(403);
    expect((await social("GET", `/passport/share/${token}/records/${selectedRecordId}/file`)).statusCode).toBe(403);

    // 8. Download-enabled share (`allowDownload: true`) permits ?download=1 with attachment disposition & logs download_file.
    const dlShare = await social("POST", "/me/passport/shares", student.token, {
      label: "Downloadable Copy",
      recordIds: [selectedRecordId],
      endsAt: in1h,
      allowDownload: true,
    });
    expect(dlShare.statusCode).toBe(201);
    const dlToken = dlShare.json().data.token as string;
    const dlRes = await social("GET", `/passport/share/${dlToken}/records/${selectedRecordId}/file?download=1`);
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.headers["content-disposition"]).toContain("attachment");

    const allLogs = await social("GET", "/me/passport/access-logs", student.token);
    expect(allLogs.statusCode).toBe(200);
    expect(allLogs.json().data.map((l: { action: string }) => l.action)).toContain("download_file");
  });

  it("keeps the raw share token out of stored retries and logged URLs, and still answers a retry with it", async () => {
    const student = await signIn(stack);
    const entryId = (await social("POST", "/me/passport/entries", student.token, { section: "skills", title: "Go" })).json().data.id as string;
    const body = { entryIds: [entryId], endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    const key = randomUUID();
    const first = await social("POST", "/me/passport/shares", student.token, body, key);
    expect(first.statusCode).toBe(201);
    const token = first.json().data.token as string;

    const kept = await stack.db.idempotencyKeys.find({}).toArray();
    expect(kept.some((k) => k.sealed)).toBe(true);
    expect(JSON.stringify(kept)).not.toContain(token);

    const retried = await social("POST", "/me/passport/shares", student.token, body, key);
    expect(retried.statusCode).toBe(201);
    expect(retried.headers["idempotent-replayed"]).toBe("true");
    expect(retried.json().data).toEqual(first.json().data);
    expect(await stack.db.passportShares.countDocuments({ userId: student.userId })).toBe(1);

    expect(maskShareToken(`/v1/social/passport/share/${token}/records/abc/file?download=1`)).toBe(
      "/v1/social/passport/share/[redacted]/records/abc/file?download=1",
    );
    expect(maskShareToken(`/v1/social/passport/share/${token}`)).toBe("/v1/social/passport/share/[redacted]");
  });

  it("rejects scheduled shares before startsAt and expired shares after endsAt immediately", async () => {
    const student = await signIn(stack);
    const entryId = (
      await social("POST", "/me/passport/entries", student.token, {
        section: "skills",
        title: "TypeScript",
      })
    ).json().data.id as string;

    // 1. Scheduled share (starts in 1 hour, ends in 2 hours) -> status `scheduled`, 403 on open!
    const scheduled = await social("POST", "/me/passport/shares", student.token, {
      entryIds: [entryId],
      startsAt: new Date(Date.now() + 3_600_000).toISOString(),
      endsAt: new Date(Date.now() + 7_200_000).toISOString(),
    });
    expect(scheduled.statusCode).toBe(201);
    expect(scheduled.json().data.share.status).toBe("scheduled");
    expect((await social("GET", `/passport/share/${scheduled.json().data.token}`)).statusCode).toBe(403);

    // 2. Active share that then expires (backdate endsAt into past) -> immediately fails with 403 and status `expired`!
    const active = await social("POST", "/me/passport/shares", student.token, {
      entryIds: [entryId],
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(active.statusCode).toBe(201);
    const activeId = active.json().data.share.id as string;
    const activeToken = active.json().data.token as string;
    expect((await social("GET", `/passport/share/${activeToken}`)).statusCode).toBe(200);

    await stack.db.passportShares.updateOne(
      { _id: new ObjectId(activeId) },
      { $set: { endsAt: new Date(Date.now() - 1000) } },
    );
    expect((await social("GET", `/passport/share/${activeToken}`)).statusCode).toBe(403);
    const inspected = await social("GET", `/me/passport/shares/${activeId}`, student.token);
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json().data.status).toBe("expired");

    // 3. Unknown random token -> 404.
    expect((await social("GET", `/passport/share/${"a".repeat(43)}`)).statusCode).toBe(404);
  });
});
