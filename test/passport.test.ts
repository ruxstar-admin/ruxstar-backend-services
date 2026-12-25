import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signIn, startStack, web, type Stack } from "./helpers.js";
import { stamp } from "../src/platform/db.js";

type User = Awaited<ReturnType<typeof signIn>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function makePdf(label = "Passport Test PDF"): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([400, 300]);
  page.drawText(label, { x: 20, y: 240, size: 14 });
  return Buffer.from(await pdf.save());
}

describe("passport (Part 1: Passport and My Journey)", () => {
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
      db.employments.deleteMany({}),
      db.businesses.deleteMany({}),
      db.blocks.deleteMany({}),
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

  const ensureUsername = async (user: User) => {
    const found = await stack.db.users.findOne({ _id: user.userId }, { projection: { username: 1 } });
    if (found?.username) return found.username;
    const username = `u${user.userId.toHexString().slice(-12)}`;
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { username } });
    return username;
  };

  let collegeSeq = 0;
  const setupVerifiedCollege = async () => {
    const rep = await signIn(stack);
    const created = await social("POST", "/institutions", rep.token, {
      name: `ABC Engineering College ${++collegeSeq}`,
      type: "college",
      city: "Hyderabad",
      address: "Gachibowli, Hyderabad 500032",
      designation: "Dean",
      officialEmail: `dean${collegeSeq}@abc.edu`,
      proof: "College ID ABC-01",
    });
    expect(created.statusCode).toBe(201);
    const id: string = created.json().data.id;
    expect((await rux("POST", `/institutions/${id}/verify`, admin.token)).statusCode).toBe(200);
    const repRow = (await stack.db.institutionReps.findOne({ institutionId: new ObjectId(id), userId: rep.userId }))!;
    expect((await rux("POST", `/institution-reps/${repRow._id.toHexString()}/verify`, admin.token)).statusCode).toBe(200);
    const issuerRes = await social("POST", `/institutions/${id}/certificate-issuers`, rep.token, { name: "Department of CSE" });
    expect(issuerRes.statusCode).toBe(201);
    return { id, rep, issuerId: issuerRes.json().data.id as string };
  };

  const linkStudent = async (institutionId: string, rep: User, student: User) => {
    const joined = await social("POST", `/institutions/${institutionId}/join`, student.token, { rollNo: "23CS001", course: "B.Tech CSE", year: 2 });
    expect(joined.statusCode).toBe(201);
    expect((await social("POST", `/institutions/${institutionId}/requests/${joined.json().data.id}/approve`, rep.token)).statusCode).toBe(200);
  };

  it("is private by default and supports CRUD across all six sections, always marked self_added", async () => {
    const student = await signIn(stack);
    const other = await signIn(stack);
    const username = await ensureUsername(student);

    // Unauthenticated rejected.
    expect((await social("GET", "/me/passport")).statusCode).toBe(401);
    expect((await social("GET", "/me/passport/timeline")).statusCode).toBe(401);

    // Default privacy is private.
    const initial = await social("GET", "/me/passport", student.token);
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data.privacy.visibility).toBe("private");
    expect(initial.json().data.counts.total).toBe(0);

    // Add one entry in each of the 6 sections.
    const payloads = [
      { section: "education", title: "B.Tech Computer Science", organization: "ABC College", subtitle: "CGPA 9.1", startDate: "2023-08-01", ongoing: true },
      { section: "career", title: "Backend Engineering Intern", organization: "Acme Labs", subtitle: "Node.js & MongoDB", startDate: "2025-05-01", endDate: "2025-07-31" },
      { section: "skills", title: "TypeScript & Fastify", subtitle: "Advanced", tags: ["TypeScript", "Fastify", "typescript"] },
      { section: "achievements", title: "Smart India Hackathon Finalist", organization: "MoE", startDate: "2025-12-10" },
      { section: "projects", title: "Campus Print Queue", url: "https://github.com/example/print-queue", startDate: "2025-09-01", endDate: "2025-11-15" },
      { section: "portfolio", title: "UI Case Study Collection", url: "https://example.com/portfolio", startDate: "2026-01-20" },
    ] as const;

    const ids: Record<string, string> = {};
    for (const p of payloads) {
      const res = await social("POST", "/me/passport/entries", student.token, p);
      expect(res.statusCode).toBe(201);
      const entry = res.json().data;
      expect(entry.verification).toBe("self_added");
      expect(entry.shown).toBe(false);
      ids[p.section] = entry.id;
    }

    // Deduplicated tags on skills entry.
    const skillsEntry = (await social("GET", `/me/passport/entries/${ids.skills}`, student.token)).json().data;
    expect(skillsEntry.tags).toEqual(["TypeScript", "Fastify"]);

    // Student cannot forge verification field.
    const forged = await social("POST", "/me/passport/entries", student.token, {
      section: "education",
      title: "Fake Verified Degree",
      verification: "institution_verified",
    });
    expect(forged.statusCode).toBe(400);

    // Invalid dates & ongoing+endDate rejected.
    expect((await social("POST", "/me/passport/entries", student.token, { section: "career", title: "Bad Date", startDate: "2026-02-30" })).statusCode).toBe(400);
    expect(
      (await social("POST", "/me/passport/entries", student.token, { section: "career", title: "Reversed", startDate: "2026-05-10", endDate: "2026-05-01" })).statusCode,
    ).toBe(400);
    expect(
      (await social("POST", "/me/passport/entries", student.token, { section: "career", title: "Ongoing End", startDate: "2026-05-01", endDate: "2026-06-01", ongoing: true })).statusCode,
    ).toBe(400);

    // Idempotency replays the same entry without creating a duplicate.
    const idemKey = randomUUID();
    const first = await social("POST", "/me/passport/entries", student.token, { section: "projects", title: "Idempotent Project" }, idemKey);
    const replay = await social("POST", "/me/passport/entries", student.token, { section: "projects", title: "Idempotent Project" }, idemKey);
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json().data.id).toBe(first.json().data.id);

    // Another user cannot read, edit, or delete student's entries.
    expect((await social("GET", `/me/passport/entries/${ids.career}`, other.token)).statusCode).toBe(404);
    expect((await social("PATCH", `/me/passport/entries/${ids.career}`, other.token, { title: "Hijacked" })).statusCode).toBe(404);
    expect((await social("DELETE", `/me/passport/entries/${ids.career}`, other.token)).statusCode).toBe(404);

    // Edit & delete own entries.
    const edited = await social("PATCH", `/me/passport/entries/${ids.career}`, student.token, {
      title: "Senior Backend Intern",
      description: "Built distributed APIs.",
      shown: true,
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data).toMatchObject({ title: "Senior Backend Intern", verification: "self_added", shown: true });

    expect((await social("DELETE", `/me/passport/entries/${first.json().data.id}`, student.token)).statusCode).toBe(200);
    expect((await social("GET", `/me/passport/entries/${first.json().data.id}`, student.token)).statusCode).toBe(404);

    // Filter entries by section.
    const careerList = (await social("GET", "/me/passport/entries?section=career", student.token)).json().data;
    expect(careerList).toHaveLength(1);
    expect(careerList[0].id).toBe(ids.career);

    // Overview groups all 6 sections properly.
    const overview = (await social("GET", "/me/passport", student.token)).json().data;
    expect(overview.counts).toMatchObject({ education: 1, career: 1, skills: 1, achievements: 1, projects: 1, portfolio: 1, total: 6 });

    // Public profile NEVER leaks passport entries; public passport view is empty while visibility is "private".
    const pubProfile = (await account("GET", `/profiles/${username}`)).json().data;
    expect(Object.keys(pubProfile)).not.toContain("passport");
    expect(Object.keys(pubProfile)).not.toContain("passportEntries");
    expect(pubProfile.certificates).toEqual([]);

    const pubPassportPrivate = (await social("GET", `/users/${username}/passport`)).json().data;
    expect(pubPassportPrivate).toEqual({ visibility: "private", entries: [], certificates: [] });

    // Switching privacy to "selected" reveals ONLY entries explicitly marked shown=true.
    const privPatch = await social("PATCH", "/me/passport/privacy", student.token, { visibility: "selected" });
    expect(privPatch.statusCode).toBe(200);
    expect(privPatch.json().data.visibility).toBe("selected");

    const pubPassportSelected = (await social("GET", `/users/${username}/passport`)).json().data;
    expect(pubPassportSelected.visibility).toBe("selected");
    expect(pubPassportSelected.entries.map((e: { id: string }) => e.id)).toEqual([ids.career]);
    expect(pubPassportSelected.entries[0].verification).toBe("self_added");

    // Blocking hides the public passport from the blocked user.
    await stack.db.blocks.insertOne({ blockerId: student.userId, blockedId: other.userId, createdAt: new Date() });
    expect((await social("GET", `/users/${username}/passport`, other.token)).statusCode).toBe(404);
  });

  it("uploads private PDF attachments, enforces access checks, and cleans up on replace or delete", async () => {
    const student = await signIn(stack);
    const outsider = await signIn(stack);

    // Invalid bytes rejected.
    const bad = await stack.app.inject({
      method: "POST",
      url: "/v1/social/me/passport/files",
      headers: { ...web(student.token), "content-type": "application/pdf", "idempotency-key": randomUUID() },
      payload: Buffer.from("not a pdf"),
    });
    expect(bad.statusCode).toBe(422);

    const pdf1 = await makePdf("Offer Letter v1");
    const up1 = await stack.app.inject({
      method: "POST",
      url: "/v1/social/me/passport/files",
      headers: {
        ...web(student.token),
        "content-type": "application/pdf",
        "x-file-name": "Offer Letter.pdf",
        "idempotency-key": randomUUID(),
      },
      payload: pdf1,
    });
    expect(up1.statusCode).toBe(201);
    const file1 = up1.json().data;
    expect(file1).toMatchObject({ name: "Offer Letter.pdf", contentType: "application/pdf", bytes: pdf1.length });

    // Another user cannot claim student's uploaded file.
    const steal = await social("POST", "/me/passport/entries", outsider.token, {
      section: "career",
      title: "Stolen File",
      attachmentId: file1.id,
    });
    expect(steal.statusCode).toBe(400);

    // Student attaches file1 to a career entry.
    const created = await social("POST", "/me/passport/entries", student.token, {
      section: "career",
      title: "Internship Offer",
      attachmentId: file1.id,
      shown: true,
    });
    expect(created.statusCode).toBe(201);
    const entryId: string = created.json().data.id;
    expect(created.json().data.attachment).toEqual({ name: "Offer Letter.pdf", contentType: "application/pdf", bytes: pdf1.length });

    // Owner can read inline and as download; outsider gets 404.
    const inline = await stack.app.inject({ method: "GET", url: `/v1/social/me/passport/entries/${entryId}/file`, headers: web(student.token) });
    expect(inline.statusCode).toBe(200);
    expect(inline.headers["content-type"]).toBe("application/pdf");
    expect(inline.headers["content-disposition"]).toContain("inline");
    expect(inline.headers["cache-control"]).toBe("private, no-store");
    expect(inline.rawPayload.equals(pdf1)).toBe(true);

    const dl = await stack.app.inject({ method: "GET", url: `/v1/social/me/passport/entries/${entryId}/file?download=1`, headers: web(student.token) });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-disposition"]).toContain("attachment");

    const blocked = await stack.app.inject({ method: "GET", url: `/v1/social/me/passport/entries/${entryId}/file`, headers: web(outsider.token) });
    expect(blocked.statusCode).toBe(404);

    // Replace attachment with pdf2 -> pdf1 is removed from private bucket.
    const pdf2 = await makePdf("Offer Letter v2");
    const up2 = await stack.app.inject({
      method: "POST",
      url: "/v1/social/me/passport/files",
      headers: { ...web(student.token), "content-type": "application/pdf", "x-file-name": "Final Letter.pdf", "idempotency-key": randomUUID() },
      payload: pdf2,
    });
    expect(up2.statusCode).toBe(201);
    expect(stack.printFiles.objects.size).toBe(2);

    const patched = await social("PATCH", `/me/passport/entries/${entryId}`, student.token, { attachmentId: up2.json().data.id });
    expect(patched.statusCode).toBe(200);
    expect(stack.printFiles.objects.size).toBe(1);

    // Deleting entry removes pdf2 from private bucket too.
    expect((await social("DELETE", `/me/passport/entries/${entryId}`, student.token)).statusCode).toBe(200);
    expect(stack.printFiles.objects.size).toBe(0);
  });

  it("merges self-added entries and college-issued records into My Journey timeline, and entries survive college and employer changes", async () => {
    const student = await signIn(stack);
    const username = await ensureUsername(student);
    const collegeA = await setupVerifiedCollege();
    const collegeB = await setupVerifiedCollege();
    await linkStudent(collegeA.id, collegeA.rep, student);

    // College A issues a valid certificate and a later-revoked certificate.
    const c1 = await social("POST", `/institutions/${collegeA.id}/certificates`, collegeA.rep.token, {
      issuerId: collegeA.issuerId,
      userId: student.userId.toHexString(),
      title: "Best Cityscape",
      description: "First prize in Annual Photography Fest",
      issuedOn: "2026-06-15",
    });
    expect(c1.statusCode).toBe(201);
    const c2 = await social("POST", `/institutions/${collegeA.id}/certificates`, collegeA.rep.token, {
      issuerId: collegeA.issuerId,
      userId: student.userId.toHexString(),
      title: "Revoked Participation",
      issuedOn: "2025-11-10",
    });
    expect(c2.statusCode).toBe(201);
    expect((await social("POST", `/institutions/${collegeA.id}/certificates/${c2.json().data.id}/revoke`, collegeA.rep.token, { reason: "Issued in error." })).statusCode).toBe(200);

    // Student adds self-added career & project entries.
    const e1 = await social("POST", "/me/passport/entries", student.token, {
      section: "career",
      title: "Software Intern",
      organization: "Old Employer Pvt Ltd",
      startDate: "2026-01-01",
      endDate: "2026-04-30",
    });
    expect(e1.statusCode).toBe(201);
    const e2 = await social("POST", "/me/passport/entries", student.token, {
      section: "projects",
      title: "Autonomous Rover",
      startDate: "2026-08-01",
    });
    expect(e2.statusCode).toBe(201);

    // Simulate employer record ending AND college transfer from A to B.
    const bizId = new ObjectId();
    await stack.db.employments.insertOne({
      _id: new ObjectId(),
      businessId: bizId,
      module: "pod",
      ownerId: new ObjectId(),
      userId: student.userId,
      permissions: [],
      status: "removed",
      invitedBy: new ObjectId(),
      invitedAt: new Date(),
      expiresAt: new Date(),
      joinedAt: new Date(),
      endedAt: new Date(),
      endedBy: "owner",
      ...stamp(),
    });
    await linkStudent(collegeB.id, collegeB.rep, student); // switches active college from A to B
    await social("POST", `/institutions/${collegeB.id}/leave`, student.token); // leaves B too

    // Timeline still has ALL self-added entries AND all verified college records (including revoked status), sorted newest first!
    const timelineRes = await social("GET", "/me/passport/timeline?limit=2", student.token);
    expect(timelineRes.statusCode).toBe(200);
    const page1 = timelineRes.json();
    expect(page1.data.map((i: { title: string; verification: string; status: string }) => [i.title, i.verification, i.status])).toEqual([
      ["Autonomous Rover", "self_added", "active"],
      ["Best Cityscape", "institution_verified", "valid"],
    ]);
    expect(page1.meta.nextCursor).toBeTruthy();

    const page2 = (await social("GET", `/me/passport/timeline?limit=2&cursor=${page1.meta.nextCursor}`, student.token)).json();
    expect(page2.data.map((i: { title: string; verification: string; status: string }) => [i.title, i.verification, i.status])).toEqual([
      ["Software Intern", "self_added", "active"],
      ["Revoked Participation", "institution_verified", "revoked"],
    ]);
    expect(page2.meta.nextCursor).toBeNull();

    // Filter timeline by verification.
    const verifiedOnly = (await social("GET", "/me/passport/timeline?verification=institution_verified", student.token)).json().data;
    expect(verifiedOnly).toHaveLength(2);
    expect(verifiedOnly.every((i: { verification: string }) => i.verification === "institution_verified")).toBe(true);

    // Existing show/hide for certificates still works on public profile & public passport view without exposing private entries.
    expect((await social("PATCH", `/me/certificates/${c1.json().data.id}`, student.token, { shown: true })).statusCode).toBe(200);
    expect((await account("GET", `/profiles/${username}`)).json().data.certificates.map((c: { title: string }) => c.title)).toEqual(["Best Cityscape"]);
    const pubPassport = (await social("GET", `/users/${username}/passport`)).json().data;
    expect(pubPassport.visibility).toBe("private");
    expect(pubPassport.entries).toEqual([]);
    expect(pubPassport.certificates.map((c: { title: string }) => c.title)).toEqual(["Best Cityscape"]);
  });
});
