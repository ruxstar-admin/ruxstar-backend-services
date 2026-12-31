import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stamp } from "../src/platform/db.js";
import { JOB_TOKEN, signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;

describe("ruxstar console", () => {
  let stack: Stack;
  let admin: User;

  beforeAll(async () => {
    stack = await startStack();
    admin = await signIn(stack, { admin: true });
  });
  afterAll(() => stack?.stop());

  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });

  async function person(name: string, roles = {}) {
    const user = await signIn(stack, roles);
    await stack.db.users.updateOne(
      { _id: user.userId },
      { $set: { name, username: name.toLowerCase().replace(/\s+/g, ".") + user.userId.toHexString().slice(-4) } },
    );
    return user;
  }

  /** Staff with exactly these permissions. */
  async function staffWith(...permissions: string[]) {
    const user = await person("Staff Member", { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      title: "Support",
      modules: [],
      permissions,
      grantedBy: admin.userId,
      status: "active",
      ...stamp(),
    });
    return user;
  }

  async function livePost(author: User, text = "Hello Ruxstar") {
    const _id = new ObjectId();
    await stack.db.posts.insertOne({ _id, authorId: author.userId, kind: "personal", text, media: [], counts: { likes: 2, comments: 1 }, status: "live", editedAt: null, ...stamp() });
    await stack.db.users.updateOne({ _id: author.userId }, { $set: { "social.posts": 1, "social.engagements": 3 } });
    return _id.toHexString();
  }

  describe("access and overview", () => {
    it("is for admins and active staff only", async () => {
      const someone = await person("Plain Person");
      expect((await call("GET", "/ruxstar/access", someone.token)).statusCode).toBe(403);

      const all = (await call("GET", "/ruxstar/access", admin.token)).json().data;
      expect(all.admin).toBe(true);
      expect(all.permissions).toContain("users.manage");
      expect(all.catalog).toHaveLength(22);

      const support = await staffWith("kyc.view", "made.up");
      const mine = (await call("GET", "/ruxstar/access", support.token)).json().data;
      expect(mine).toMatchObject({ admin: false, title: "Support", permissions: ["kyc.view"] });
    });

    it("shows only the sections you may see", async () => {
      const full = (await call("GET", "/ruxstar/overview", admin.token)).json().data;
      expect(full.kyc).toEqual({ waiting: 0, delivery: 0 });
      expect(full.businesses).toEqual({ total: 0, live: 0, suspended: 0 });
      expect(full.users.total).toBeGreaterThan(0);
      expect(full.modules).toHaveLength(14);
      expect(full.staff.active).toBeGreaterThanOrEqual(0);

      const support = await staffWith("kyc.view");
      const some = (await call("GET", "/ruxstar/overview", support.token)).json().data;
      expect(some.kyc).not.toBeNull();
      expect(some).toMatchObject({ reports: null, users: null, businesses: null, modules: null, staff: null });
    });
  });

  describe("reports", () => {
    it("groups reports by post and keeps a post up", async () => {
      const author = await person("Post Author");
      const postId = await livePost(author);
      const reporters: User[] = [];
      for (const reason of ["spam", "abuse"]) {
        const reporter = await person("Reporter");
        expect((await call("POST", `/social/posts/${postId}/report`, reporter.token, { reason })).statusCode).toBe(200);
        reporters.push(reporter);
      }

      const open = (await call("GET", "/ruxstar/reports", admin.token)).json().data;
      const row = open.find((r: { postId: string }) => r.postId === postId);
      expect(row).toMatchObject({ status: "open", reports: 2, reasons: { spam: 1, abuse: 1, fake: 0 }, outcome: null });
      expect(row.post).toMatchObject({ text: "Hello Ruxstar", status: "live", author: { name: "Post Author" } });

      const viewer = await staffWith("reports.view");
      expect((await call("POST", `/ruxstar/reports/${postId}/keep`, viewer.token)).statusCode).toBe(403);

      const kept = await call("POST", `/ruxstar/reports/${postId}/keep`, admin.token);
      expect(kept.statusCode).toBe(200);
      expect(kept.json().data).toMatchObject({ status: "closed", outcome: "kept", reports: 2 });
      expect((await call("POST", `/ruxstar/reports/${postId}/keep`, admin.token)).statusCode).toBe(409);
      expect((await call("GET", "/ruxstar/reports", admin.token)).json().data.some((r: { postId: string }) => r.postId === postId)).toBe(false);
      expect(await stack.db.auditLogs.findOne({ action: "report.keep", "target.id": new ObjectId(postId) })).not.toBeNull();
      for (const reporter of reporters) {
        const told = await stack.db.notifications.find({ userId: reporter.userId, type: "report.resolved" }).toArray();
        expect(told.map((n) => [n.title, n.link])).toEqual([["We reviewed your report", { screen: "post", id: postId }]]);
      }
      expect(await stack.db.notifications.countDocuments({ userId: author.userId, type: "report.resolved" })).toBe(0);
    });

    it("removes a post, clears it and tells the author", async () => {
      const author = await person("Rule Breaker");
      const postId = await livePost(author, "Buy fake followers");
      const reporter = await person("Reporter");
      await call("POST", `/social/posts/${postId}/report`, reporter.token, { reason: "spam" });

      expect((await call("POST", `/ruxstar/reports/${postId}/remove`, admin.token, { reason: "no" })).statusCode).toBe(400);
      const res = await call("POST", `/ruxstar/reports/${postId}/remove`, admin.token, { reason: "Selling fake followers is not allowed." });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ outcome: "removed", post: { status: "removed", removal: { reason: "Selling fake followers is not allowed." } } });

      expect((await call("GET", `/social/posts/${postId}`, reporter.token)).statusCode).toBe(404);
      const user = await stack.db.users.findOne({ _id: author.userId });
      expect(user?.social).toEqual({ posts: 0, engagements: 0 });
      const note = await stack.db.notifications.findOne({ userId: author.userId, type: "post.removed" });
      expect(note?.link).toEqual({ screen: "appeal", id: postId });
      expect(note?.body).toBe("Selling fake followers is not allowed. Tap to appeal.");
      const thanked = await stack.db.notifications.findOne({ userId: reporter.userId, type: "report.resolved" });
      expect(thanked).toMatchObject({ title: "Thanks for your report", body: "We reviewed the post you reported and took it down." });
      expect((await call("POST", `/ruxstar/reports/${postId}/remove`, admin.token, { reason: "Again, again" })).statusCode).toBe(409);

      const closed = (await call("GET", "/ruxstar/reports?status=closed", admin.token)).json().data;
      expect(closed[0]).toMatchObject({ postId, outcome: "removed" });
      expect(await stack.db.auditLogs.findOne({ action: "post.remove", "target.id": new ObjectId(postId) })).not.toBeNull();
    });
  });

  describe("users", () => {
    it("finds people by phone, username or name", async () => {
      const found = await person("Kavya Menon");
      const user = (await stack.db.users.findOne({ _id: found.userId }))!;
      const byPhone = (await call("GET", `/ruxstar/users?q=${user.phone.slice(-6)}`, admin.token)).json().data;
      expect(byPhone.map((u: { id: string }) => u.id)).toContain(found.userId.toHexString());
      const byName = (await call("GET", "/ruxstar/users?q=menon", admin.token)).json().data;
      expect(byName.map((u: { id: string }) => u.id)).toContain(found.userId.toHexString());
      const byHandle = (await call("GET", `/ruxstar/users?q=@${user.username!.slice(0, 6)}`, admin.token)).json().data;
      expect(byHandle.map((u: { id: string }) => u.id)).toContain(found.userId.toHexString());

      const detail = (await call("GET", `/ruxstar/users/${found.userId}`, admin.token)).json().data;
      expect(detail).toMatchObject({ name: "Kavya Menon", status: "active", sessions: 1, staff: null, suspension: null });

      const outsider = await person("Not Staff");
      expect((await call("GET", "/ruxstar/users", outsider.token)).statusCode).toBe(403);
    });

    it("suspends, unlocks and signs people out", async () => {
      const target = await person("Spammy Seller");
      const res = await call("POST", `/ruxstar/users/${target.userId}/suspend`, admin.token, { reason: "Repeated spam reports." });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ status: "locked", sessions: 0, suspension: { reason: "Repeated spam reports." } });
      expect((await call("GET", "/account/me", target.token)).statusCode).toBe(401);
      expect((await call("POST", `/ruxstar/users/${target.userId}/suspend`, admin.token, { reason: "Again please" })).statusCode).toBe(409);

      const unlocked = await call("POST", `/ruxstar/users/${target.userId}/unlock`, admin.token);
      expect(unlocked.json().data).toMatchObject({ status: "active", suspension: null });
      expect((await call("POST", `/ruxstar/users/${target.userId}/unlock`, admin.token)).statusCode).toBe(409);

      const again = await signIn(stack);
      const out = await call("POST", `/ruxstar/users/${again.userId}/sign-out`, admin.token);
      expect(out.json().data.sessions).toBe(0);
      expect(await stack.db.auditLogs.countDocuments({ "target.id": target.userId, action: { $in: ["user.suspend", "user.unlock"] } })).toBe(2);
    });

    it("protects admins, staff and yourself", async () => {
      const otherAdmin = await signIn(stack, { admin: true });
      expect((await call("POST", `/ruxstar/users/${otherAdmin.userId}/suspend`, admin.token, { reason: "Testing guard" })).statusCode).toBe(403);
      expect((await call("POST", `/ruxstar/users/${admin.userId}/sign-out`, admin.token)).statusCode).toBe(403);

      const moderator = await staffWith("users.view", "users.manage");
      const colleague = await staffWith("kyc.view");
      expect((await call("POST", `/ruxstar/users/${colleague.userId}/suspend`, moderator.token, { reason: "Testing guard" })).statusCode).toBe(403);
    });
  });

  describe("staff", () => {
    it("is managed by admins only", async () => {
      const support = await staffWith("users.view");
      expect((await call("GET", "/ruxstar/staff", support.token)).statusCode).toBe(403);

      const hire = await person("New Hire");
      const granted = await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, { title: "KYC reviewer", permissions: ["kyc.view", "kyc.review"] });
      expect(granted.statusCode).toBe(200);
      expect(granted.json().data).toMatchObject({ title: "KYC reviewer", status: "active", permissions: ["kyc.view", "kyc.review"] });
      expect((await call("GET", "/ruxstar/access", hire.token)).json().data.permissions).toEqual(["kyc.view", "kyc.review"]);
      expect((await call("GET", "/ruxstar/kyc", hire.token)).statusCode).toBe(200);

      await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, { title: "KYC lead", permissions: ["kyc.view"] });
      expect((await call("POST", "/ruxstar/kyc/000000000000000000000000/approve", hire.token)).statusCode).toBe(403);
      expect(await stack.db.auditLogs.findOne({ action: "staff.update", "target.id": hire.userId })).not.toBeNull();

      const list = (await call("GET", "/ruxstar/staff", admin.token)).json().data;
      expect(list.find((s: { user: { id: string } }) => s.user.id === hire.userId.toHexString())).toMatchObject({ title: "KYC lead" });

      expect((await call("DELETE", `/ruxstar/staff/${hire.userId}`, admin.token)).json().data.status).toBe("revoked");
      expect((await call("GET", "/ruxstar/access", hire.token)).statusCode).toBe(403);
      expect((await stack.db.users.findOne({ _id: hire.userId }))?.roles.ruxstarStaff).toBe(false);
      expect((await call("DELETE", `/ruxstar/staff/${hire.userId}`, admin.token)).statusCode).toBe(404);
    });

    it("checks who and what can be granted", async () => {
      const otherAdmin = await signIn(stack, { admin: true });
      expect((await call("PUT", `/ruxstar/staff/${otherAdmin.userId}`, admin.token, { title: "Admin too", permissions: ["kyc.view"] })).statusCode).toBe(403);
      expect((await call("PUT", `/ruxstar/staff/${admin.userId}`, admin.token, { title: "Myself", permissions: ["kyc.view"] })).statusCode).toBe(403);
      const hire = await person("Second Hire");
      expect((await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, { title: "Bad", permissions: ["staff.manage"] })).statusCode).toBe(400);
      expect((await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, { title: "None", permissions: [] })).statusCode).toBe(400);
    });

    it("lets a department head look after their own team, with no more than their own access", async () => {
      const head = await person("Dept Head");
      const put = (by: User, who: User, body: object) => call("PUT", `/ruxstar/staff/${who.userId}`, by.token, body);
      await put(admin, head, { title: "Head of support", permissions: ["support.view", "support.manage"], leads: true, onlyModules: ["pod", "shop"] });
      const other = await person("Other Team");
      await put(admin, other, { title: "Reviewer", permissions: ["kyc.view"] });

      const hire = await person("Team Hire");
      expect((await put(head, hire, { title: "Agent", permissions: ["kyc.view"] })).statusCode).toBe(403);
      expect((await put(head, hire, { title: "Agent", permissions: ["support.view"], onlyModules: ["turf"] })).statusCode).toBe(403);
      expect((await put(head, hire, { title: "Agent", permissions: ["support.view"], leads: true })).statusCode).toBe(403);
      const direct = await put(head, hire, { title: "Agent", permissions: ["support.view"] });
      expect(direct.statusCode).toBe(403);
      expect(direct.json().error.code).toBe("APPROVAL_NEEDED");
      expect(await stack.db.ruxstarStaff.countDocuments({ userId: hire.userId })).toBe(0);
      const asked = await call("POST", "/ruxstar/approvals", head.token, { kind: "staff", target: hire.userId.toHexString(), change: { title: "Agent", permissions: ["support.view"] }, reason: "New support agent" });
      expect(asked.statusCode, asked.body).toBe(200);
      expect((await call("POST", `/ruxstar/approvals/${asked.json().data.id}/decide`, head.token, { approve: true })).statusCode).toBe(403);
      const yes = await call("POST", `/ruxstar/approvals/${asked.json().data.id}/decide`, admin.token, { approve: true });
      expect(yes.statusCode, yes.body).toBe(200);
      const added = (await call("GET", "/ruxstar/staff", admin.token)).json().data.find((m: { user: { id: string } }) => m.user.id === hire.userId.toHexString());
      expect(added).toMatchObject({ manager: { id: head.userId.toHexString() }, leads: false, onlyModules: ["pod", "shop"] });

      expect((await call("GET", "/ruxstar/staff", head.token)).json().data.map((s: { user: { id: string } }) => s.user.id)).toEqual([hire.userId.toHexString()]);
      expect((await call("GET", "/ruxstar/staff", hire.token)).statusCode).toBe(403);
      expect((await put(head, other, { title: "Mine now", permissions: ["support.view"] })).statusCode).toBe(403);
      expect((await call("DELETE", `/ruxstar/staff/${other.userId}`, head.token)).statusCode).toBe(403);
      expect((await put(head, head, { title: "Boss", permissions: ["support.view"] })).statusCode).toBe(403);
      // Nobody can end up below themselves.
      expect((await put(admin, head, { title: "Head of support", permissions: ["support.view"], managerId: hire.userId.toHexString() })).statusCode).toBe(400);

      // An older app saves without the new fields: they stay.
      const saved = (await put(admin, head, { title: "Head of support", permissions: ["support.view"] })).json().data;
      expect(saved).toMatchObject({ leads: true, onlyModules: ["pod", "shop"] });

      expect((await call("DELETE", `/ruxstar/staff/${head.userId}`, admin.token)).statusCode).toBe(200);
      expect((await call("GET", "/ruxstar/staff", head.token)).statusCode).toBe(403);
      expect((await stack.db.ruxstarStaff.findOne({ userId: hire.userId }))?.managerId ?? null).toBeNull();
    });

    it("keeps limited staff to their modules and cities on lists, single records and settings", async () => {
      const vendor = await person("Limits Vendor", { vendor: true });
      const shop = async (module: string, city: string) => {
        const _id = new ObjectId();
        await stack.db.businesses.insertOne({ _id, ownerId: vendor.userId, module, type: module, name: `${module} ${city}`, description: null, phone: "9876543210", pod: null, gstin: null, photos: [], open: true, publishedAt: new Date(), status: "live", location: { state: "Telangana", city, doorNo: null, building: null, street: null, area: null, pincode: null, point: null }, ...stamp() } as never);
        return _id.toHexString();
      };
      const [printHyd, printPune, turfHyd] = [await shop("pod", "Hyderabad"), await shop("pod", "Pune"), await shop("turf", "hyderabad ")];
      const ground = new ObjectId();
      await stack.db.turfGrounds.insertOne({ _id: ground, businessId: new ObjectId(turfHyd), vendorId: vendor.userId, businessName: "Turf", name: "G", description: null, city: "hyderabad", venue: { address: "Road 1", city: "Hyderabad" }, photos: [], amenities: [], sports: [], priceFrom: null, status: "live", ...stamp() } as never);

      const limited = await person("Limited Staff");
      const all = ["businesses.view", "businesses.manage", "orders.view", "modules.view", "modules.manage", "users.view", "payouts.view", "audit.view"];
      const set = async (body: object) => expect((await call("PUT", `/ruxstar/staff/${limited.userId}`, admin.token, { title: "Limited", permissions: all, ...body })).statusCode).toBe(200);
      const code = async (url: string) => (await call("GET", `/ruxstar${url}`, limited.token)).statusCode;
      const names = async () => (await call("GET", "/ruxstar/businesses?limit=50", limited.token)).json().data.map((b: { business: { id: string } }) => b.business.id).filter((id: string) => [printHyd, printPune, turfHyd].includes(id)).sort();

      await set({});
      expect(await names()).toEqual([printHyd, printPune, turfHyd].sort());
      expect(await code("/payouts")).toBe(200);

      await set({ onlyModules: ["pod"] });
      expect(await names()).toEqual([printHyd, printPune].sort());
      expect(await code(`/businesses/${turfHyd}`)).toBe(403);
      expect(await code(`/turf/grounds/${ground}`)).toBe(403);
      expect((await call("GET", "/ruxstar/modules", limited.token)).json().data.map((m: { module: string }) => m.module)).toEqual(["pod"]);
      expect(await code("/users")).toBe(200);
      for (const closed of ["/payouts", "/audit", "/refunds"]) expect(await code(closed), closed).toBe(403);
      expect((await call("GET", "/ruxstar/stats", limited.token)).json().data.modules.map((m: { module: string }) => m.module)).toEqual(["pod"]);

      await set({ onlyModules: [], onlyCities: [" Hyderabad "] });
      expect(await names()).toEqual([printHyd, turfHyd].sort());
      expect(await code(`/businesses/${printPune}`)).toBe(403);
      expect(await code(`/businesses/${printHyd}`)).toBe(200);
      expect((await call("POST", `/ruxstar/businesses/${printPune}/suspend`, limited.token, { reason: "Not my city" })).statusCode).toBe(403);
      for (const closed of ["/modules", "/users", "/payouts"]) expect(await code(closed), closed).toBe(403);
      for (const open of ["/pod-orders", "/deliveries", "/reports/orders", "/store/orders"]) expect([200, 404], open).toContain(await code(open));

      await set({ onlyModules: ["turf"], onlyCities: ["hyderabad"] });
      expect(await names()).toEqual([turfHyd]);
      expect((await call("GET", "/ruxstar/turf/grounds", limited.token)).json().data.map((g: { id: string }) => g.id)).toEqual([ground.toHexString()]);
      expect((await call("GET", "/ruxstar/access", limited.token)).json().data).toMatchObject({ onlyModules: ["turf"], onlyCities: ["hyderabad"] });
      await stack.db.turfGrounds.deleteOne({ _id: ground });
      await stack.db.businesses.deleteMany({ ownerId: vendor.userId });
    });

    it("holds sensitive changes for a second person, and applies each once", async () => {
      const [asker, second, viewer] = [await staffWith("modules.view", "modules.manage"), await staffWith("modules.manage", "approvals.decide"), await staffWith("modules.view", "approvals.decide")];
      const patch = (user: User, body: object, module = "pod") =>
        stack.app.inject({ method: "PATCH", url: `/v1/ruxstar/modules/${module}`, headers: web(user.token, { "idempotency-key": randomUUID() }), payload: body });
      const bps = async () => (await stack.db.moduleSettings.findOne({ module: "pod" }))!.commissionBps;
      const ask = (user: User, change: object, reason = "Agreed with finance") => call("POST", "/ruxstar/approvals", user.token, { kind: "module", target: "pod", change, reason });
      const decide = (user: User, id: string, body: object) => call("POST", `/ruxstar/approvals/${id}/decide`, user.token, body);
      const start = await bps();

      const blocked = await patch(asker, { commissionBps: start + 100 });
      expect(blocked.json().error.code).toBe("APPROVAL_NEEDED");
      expect(await bps()).toBe(start);
      // An unchanged price sent along with something harmless is fine.
      expect((await patch(asker, { signupsOpen: true, commissionBps: start })).statusCode).toBe(200);
      expect((await ask(asker, { signupsOpen: false })).statusCode).toBe(400);

      const id = (await ask(asker, { commissionBps: start + 100 })).json().data.id as string;
      expect((await ask(asker, { commissionBps: start + 200 })).statusCode).toBe(409);
      expect((await decide(asker, id, { approve: true })).statusCode).toBe(403);
      expect((await decide(viewer, id, { approve: true })).statusCode).toBe(403);
      expect((await decide(second, id, { approve: false })).statusCode).toBe(400);
      const waiting = (await call("GET", "/ruxstar/approvals", second.token)).json().data;
      expect(waiting[0]).toMatchObject({ id, reason: "Agreed with finance", canDecide: true, changes: [{ field: "commissionBps", from: start, to: start + 100 }] });
      expect((await call("GET", "/ruxstar/approvals", asker.token)).json().data[0]).toMatchObject({ id, canDecide: false });
      expect((await call("GET", "/ruxstar/approvals", viewer.token)).json().data).toEqual([]);

      const both = await Promise.all([decide(second, id, { approve: true }), decide(admin, id, { approve: true })]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await bps()).toBe(start + 100);
      expect(await stack.db.auditLogs.countDocuments({ action: "approval.approve", "target.id": new ObjectId(id) })).toBe(1);

      const no = (await ask(asker, { commissionBps: start })).json().data.id as string;
      expect((await decide(second, no, { approve: false, note: "Not this month" })).json().data).toMatchObject({ status: "rejected", note: "Not this month" });
      expect(await bps()).toBe(start + 100);

      // Changed meanwhile, or the asker lost their access: it can't be approved any more.
      const stale = (await ask(asker, { commissionBps: start })).json().data.id as string;
      await patch(admin, { commissionBps: start + 300 });
      expect((await decide(second, stale, { approve: true })).statusCode).toBe(409);
      expect(await bps()).toBe(start + 300);
      await decide(second, stale, { approve: false, note: "Out of date" });
      const gone = (await ask(asker, { commissionBps: start })).json().data.id as string;
      await call("DELETE", `/ruxstar/staff/${asker.userId}`, admin.token);
      expect((await decide(second, gone, { approve: true })).statusCode).toBe(409);
      await decide(second, gone, { approve: false, note: "They left" });
      await patch(admin, { commissionBps: start });
    });

    it("has a second person approve staff corrections to a business, and tells the vendor", async () => {
      const vendor = await person("Moved Vendor", { vendor: true });
      const home = { state: "Telangana", city: "Hyderabad", doorNo: null, building: null, street: "Old Road", area: null, pincode: "500081", point: { lat: 17.4, lng: 78.4 } };
      const pod = { products: [], serveAll: false, cities: ["hyderabad"], turnaroundDays: 2, minOrder: 0, notes: null, prices: [] };
      const _id = new ObjectId();
      await stack.db.businesses.insertOne({ _id, ownerId: vendor.userId, module: "pod", type: "print_shop", name: "Moved Prints", description: null, phone: "9876543210", pod, gstin: null, photos: [], location: home, status: "draft", open: false, publishedAt: null, ...stamp() } as never);
      const id = _id.toHexString();
      const [asker, second] = [await staffWith("businesses.view", "businesses.manage"), await staffWith("businesses.manage", "approvals.decide")];
      const patch = (user: User, change: object) =>
        stack.app.inject({ method: "PATCH", url: `/v1/ruxstar/businesses/${id}`, headers: web(user.token, { "idempotency-key": randomUUID() }), payload: { change, reason: "The vendor called us" } });
      const ask = (user: User, change: object) => call("POST", "/ruxstar/approvals", user.token, { kind: "business", target: id, change, reason: "The vendor called us" });
      const now = async () => (await stack.db.businesses.findOne({ _id }))!;
      const told = () => stack.db.notifications.find({ userId: vendor.userId, type: "business.updated" }).toArray();

      expect((await patch(asker, { phone: "9876500000" })).json().error.code).toBe("APPROVAL_NEEDED");
      expect((await patch(asker, { prices: [] })).statusCode).toBe(400);
      expect((await ask(asker, { phone: "9876543210" })).statusCode).toBe(400);
      const asked = await ask(asker, { phone: "9876500000", cities: ["Hyderabad", "Warangal"], location: { state: "Telangana", city: "Warangal", street: "New Road", pincode: "506002" } });
      expect(asked.statusCode, asked.body).toBe(200);
      expect(asked.json().data.changes.map((c: { field: string }) => c.field).sort()).toEqual(["cities", "location", "phone"]);
      expect((await now()).phone).toBe("9876543210");
      expect(await told()).toHaveLength(0);

      const yes = await call("POST", `/ruxstar/approvals/${asked.json().data.id}/decide`, second.token, { approve: true });
      expect(yes.statusCode, yes.body).toBe(200);
      const after = await now();
      expect(after).toMatchObject({ phone: "9876500000", location: { city: "Warangal", street: "New Road", pincode: "506002" }, pod: { cities: ["hyderabad", "warangal"] } });
      // The old map point belongs to the old address.
      expect(after.location!.point).toBeNull();
      const notes = await told();
      expect(notes.map((n) => [n.title, n.link])).toEqual([["Ruxstar updated Moved Prints", { screen: "business", id }]]);
      expect(notes[0]!.body).toBe("Phone, service area and address changed. The vendor called us");

      // An admin's goes straight through; staff limited to another city can't even ask.
      expect((await patch(admin, { phone: "9876511111" })).statusCode).toBe(200);
      expect((await now()).phone).toBe("9876511111");
      await stack.db.ruxstarStaff.updateOne({ userId: asker.userId }, { $set: { onlyCities: ["pune"] } });
      expect((await ask(asker, { phone: "9876522222" })).statusCode).toBe(403);
      await stack.db.businesses.deleteOne({ _id });
    });

    it("gives waiting cases to a reviewer and tells a senior person once when they are late", async () => {
      const author = await person("Late Author");
      const postId = await livePost(author, "Something reported");
      const reporter = await person("Late Reporter");
      await call("POST", `/social/posts/${postId}/report`, reporter.token, { reason: "abuse" });
      const [boss, reviewer, viewer] = [await staffWith("reports.view", "reports.act"), await staffWith("reports.view", "reports.act"), await staffWith("reports.view")];
      await stack.db.ruxstarStaff.updateOne({ userId: reviewer.userId }, { $set: { managerId: boss.userId } });
      const url = `/ruxstar/cases/post/${postId}`;
      const give = (user: User, to: ObjectId | null) => call("PUT", `${url}/assignee`, user.token, { assigneeId: to?.toHexString() ?? null });
      const work = async () => (await call("GET", `/ruxstar/cases/post?ids=${postId}`, viewer.token)).json().data[0];

      expect(await work()).toMatchObject({ assignee: null, severity: "high", late: false });
      expect((await give(viewer, reviewer.userId)).statusCode).toBe(403);
      expect((await give(boss, viewer.userId)).statusCode).toBe(400);
      const people = (await call("GET", `${url}/reviewers`, boss.token)).json().data.map((p: { id: string }) => p.id);
      expect(people).toEqual(expect.arrayContaining([admin.userId.toHexString(), boss.userId.toHexString(), reviewer.userId.toHexString()]));
      expect(people).not.toContain(viewer.userId.toHexString());
      expect((await give(boss, reviewer.userId)).json().data.assignee.id).toBe(reviewer.userId.toHexString());
      await give(boss, reviewer.userId);
      expect(await stack.db.auditLogs.countDocuments({ action: "case.assign", "target.id": new ObjectId(postId) })).toBe(1);
      const mine = async (user: User) => (await call("GET", "/ruxstar/reports?assignee=me", user.token)).json().data.map((r: { postId: string }) => r.postId);
      expect(await mine(reviewer)).toEqual([postId]);
      expect(await mine(boss)).toEqual([]);

      const sweep = () => stack.app.inject({ method: "POST", url: "/jobs/orders", headers: { authorization: `Bearer ${JOB_TOKEN}` } });
      const alerts = (user: User) => stack.db.notifications.countDocuments({ userId: user.userId, type: "console.late", "link.id": "post" });
      await sweep();
      expect(await alerts(boss)).toBe(0);
      await stack.db.reports.updateMany({ "target.id": new ObjectId(postId) }, { $set: { createdAt: new Date(Date.now() - 25 * 60 * 60_000) } });
      expect((await work()).late).toBe(true);
      await Promise.all([sweep(), sweep()]);
      await sweep();
      expect([await alerts(boss), await alerts(reviewer), await alerts(admin)]).toEqual([1, 1, 0]);

      await call("POST", `/ruxstar/reports/${postId}/keep`, admin.token);
      expect((await give(boss, null)).statusCode).toBe(409);
    });

    it("downloads the audit log with its filters, and records the download", async () => {
      const reader = await staffWith("audit.view");
      const res = await call("GET", "/ruxstar/audit/export?action=approval.reject", reader.token);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/csv");
      const lines = res.body.trim().split("\r\n");
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.slice(1).every((l: string) => l.includes('"approval.reject"'))).toBe(true);
      expect(await stack.db.auditLogs.countDocuments({ action: "audit.export", "actor.id": reader.userId })).toBe(1);
      expect((await call("GET", "/ruxstar/audit/export", (await staffWith("users.view")).token)).statusCode).toBe(403);
    });

    it("audits a save that changes nothing only once", async () => {
      const hire = await person("Same Again");
      const body = { title: "Support", permissions: ["support.view"] };
      await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, body);
      const again = await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, body);
      expect(again.statusCode).toBe(200);
      expect(again.json().data).toMatchObject({ title: "Support", status: "active", permissions: ["support.view"] });
      const actions = async () => (await stack.db.auditLogs.find({ "target.id": hire.userId }).sort({ _id: 1 }).toArray()).map((e) => e.action);
      expect(await actions()).toEqual(["staff.grant"]);

      await call("DELETE", `/ruxstar/staff/${hire.userId}`, admin.token);
      await call("PUT", `/ruxstar/staff/${hire.userId}`, admin.token, body);
      expect(await actions()).toEqual(["staff.grant", "staff.revoke", "staff.grant"]);
    });
  });

  describe("audit log", () => {
    it("lists entries with filters", async () => {
      const target = await person("Audited Person");
      await call("POST", `/ruxstar/users/${target.userId}/suspend`, admin.token, { reason: "For the audit test" });

      const res = await call("GET", `/ruxstar/audit?target=${target.userId}`, admin.token);
      expect(res.statusCode).toBe(200);
      expect(res.json().data[0]).toMatchObject({
        action: "user.suspend",
        module: "account",
        actor: { id: admin.userId.toHexString(), kind: "admin" },
        target: { type: "user", id: target.userId.toHexString() },
        diff: { status: { from: "active", to: "locked" } },
      });
      const byAction = (await call("GET", "/ruxstar/audit?action=user.suspend", admin.token)).json().data;
      expect(byAction.every((e: { action: string }) => e.action === "user.suspend")).toBe(true);

      const support = await staffWith("users.view");
      expect((await call("GET", "/ruxstar/audit", support.token)).statusCode).toBe(403);
    });

    it("filters by time: from is included, to is not, with the other filters and paging", async () => {
      const [a, b] = [new ObjectId(), new ObjectId()];
      const hour = (h: number) => new Date(Date.UTC(2026, 0, 1, h));
      const entry = (actor: ObjectId, h: number) => ({
        _id: new ObjectId(),
        actor: { id: actor, kind: "staff" as const },
        scope: { module: "range_test" },
        action: "range_test.touch",
        target: { type: "user", id: actor },
        diff: {},
        ip: null,
        at: hour(h),
        ...stamp(hour(h)),
      });
      await stack.db.auditLogs.insertMany([entry(a, 0), entry(a, 1), entry(a, 2), entry(b, 1)]);
      const list = async (query: string) => {
        const res = await call("GET", `/ruxstar/audit?module=range_test&${query}`, admin.token);
        expect(res.statusCode, res.body).toBe(200);
        return res.json() as { data: { at: string; actor: { id: string } }[]; meta: { nextCursor: string | null } };
      };
      const times = async (query: string) => (await list(query)).data.map((e) => e.at);
      const iso = (h: number) => hour(h).toISOString();

      expect(await times(`actor=${a}&from=${iso(1)}`)).toEqual([iso(2), iso(1)]);
      expect(await times(`actor=${a}&to=${iso(1)}`)).toEqual([iso(0)]);
      expect(await times(`actor=${a}&from=${iso(0)}&to=${iso(2)}`)).toEqual([iso(1), iso(0)]);
      expect(await times(`actor=${a}&from=${encodeURIComponent("2026-01-01T06:30:00+05:30")}`)).toEqual([iso(2), iso(1)]);
      const both = (await list(`from=${iso(1)}&to=${iso(2)}`)).data;
      expect(both.map((e) => e.actor.id).sort()).toEqual([a.toHexString(), b.toHexString()].sort());
      expect(await times(`actor=${b}&action=range_test.touch&from=${iso(0)}&to=${iso(3)}`)).toEqual([iso(1)]);

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const pageOf: Awaited<ReturnType<typeof list>> = await list(`actor=${a}&from=${iso(0)}&to=${iso(3)}&limit=1${cursor ? `&cursor=${cursor}` : ""}`);
        seen.push(...pageOf.data.map((e) => e.at));
        cursor = pageOf.meta.nextCursor;
      } while (cursor);
      expect(seen).toEqual([iso(2), iso(1), iso(0)]);

      for (const query of [`from=${iso(1)}&to=${iso(1)}`, `from=${iso(2)}&to=${iso(1)}`]) {
        const bad = await call("GET", `/ruxstar/audit?${query}`, admin.token);
        expect(bad.statusCode).toBe(400);
        expect(bad.json().error).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "querystring/to" }] });
      }
      const notTime = await call("GET", "/ruxstar/audit?from=yesterday", admin.token);
      expect(notTime.json().error).toMatchObject({ code: "VALIDATION_FAILED", details: [{ path: "querystring/from" }] });
    });
  });
});
