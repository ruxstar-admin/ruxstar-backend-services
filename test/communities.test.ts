import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signIn, startStack, web, type Stack } from "./helpers.js";
import { stamp } from "../src/platform/db.js";

type User = Awaited<ReturnType<typeof signIn>>;

describe("communities", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.communities.deleteMany({}),
      stack.db.communityMembers.deleteMany({}),
      stack.db.posts.deleteMany({}),
      stack.db.notifications.deleteMany({ type: "community.announcement" }),
    ]);
  });

  /** Writes carry an Idempotency-Key, as the apps send them. */
  const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token?: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1/social${url}`,
      headers: { ...web(token), ...(method === "GET" ? {} : { "idempotency-key": randomUUID() }) },
      payload,
    });

  const start = async (owner: User, name: string) => {
    const res = await call("POST", "/communities", owner.token, { name });
    expect(res.statusCode).toBe(201);
    return res.json().data as { id: string; slug: string; memberCount: number; myRole: string | null };
  };

  it("makes its creator the admin, and refuses a name that reads the same as another community's", async () => {
    const owner = await signIn(stack);
    const made = await start(owner, "Hyderabad Startups");
    expect(made).toMatchObject({ slug: "hyderabad-startups", memberCount: 1, myRole: "admin" });

    const again = await call("POST", "/communities", owner.token, { name: "hyderabad  startups!" });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("COMMUNITY_NAME_TAKEN");
  });

  it("lets anyone read a community and its posts, and only admins and granted posters post", async () => {
    const admin = await signIn(stack);
    const member = await signIn(stack);
    const outsider = await signIn(stack);
    const { id } = await start(admin, "Photo Walks");

    expect((await call("GET", `/communities/${id}`)).statusCode).toBe(200);
    expect((await call("GET", `/communities/${id}/posts`)).json().data).toEqual([]);

    expect((await call("POST", "/posts", outsider.token, { text: "Hi", communityId: id })).statusCode).toBe(403);

    const joined = await call("POST", `/communities/${id}/join`, member.token);
    expect(joined.json().data).toMatchObject({ myRole: "member", memberCount: 2 });
    expect((await call("POST", `/communities/${id}/join`, member.token)).json().data.memberCount).toBe(2);

    expect((await call("POST", "/posts", member.token, { text: "Me too", communityId: id })).statusCode).toBe(403);

    expect((await call("PUT", `/communities/${id}/members/${member.userId}/role`, admin.token, { role: "poster" })).statusCode).toBe(200);
    expect((await call("POST", "/posts", member.token, { text: "Sunday walk at 6", communityId: id })).statusCode).toBe(201);

    const feed = await call("GET", `/communities/${id}/posts`);
    expect(feed.json().data.map((p: { text: string }) => p.text)).toEqual(["Sunday walk at 6"]);
  });

  it("keeps posts in a community out of other communities' feeds", async () => {
    const admin = await signIn(stack);
    const a = await start(admin, "Chess Club");
    const b = await start(admin, "Book Club");
    await call("POST", "/posts", admin.token, { text: "Chess night", communityId: a.id });
    await call("POST", "/posts", admin.token, { text: "Reading list", communityId: b.id });

    const feed = await call("GET", `/communities/${b.id}/posts`);
    expect(feed.json().data.map((p: { text: string }) => p.text)).toEqual(["Reading list"]);
  });

  it("hides a community's posts from people who have blocked their author, and no one else", async () => {
    const admin = await signIn(stack);
    const author = await signIn(stack);
    const reader = await signIn(stack);
    const bystander = await signIn(stack);
    const { id } = await start(admin, "Trail Runners");
    await call("POST", `/communities/${id}/join`, author.token);
    await call("PUT", `/communities/${id}/members/${author.userId}/role`, admin.token, { role: "poster" });
    await call("POST", "/posts", author.token, { text: "Hill repeats", communityId: id });

    await stack.db.blocks.insertOne({ blockerId: reader.userId, blockedId: author.userId, createdAt: new Date() });

    const texts = async (token?: string) =>
      (await call("GET", `/communities/${id}/posts`, token)).json().data.map((p: { text: string }) => p.text);
    expect(await texts(reader.token)).toEqual([]);
    expect(await texts(bystander.token)).toEqual(["Hill repeats"]);
  });

  it("keeps at least one admin, and only admins change the community or its roles", async () => {
    const admin = await signIn(stack);
    const member = await signIn(stack);
    const { id } = await start(admin, "Trail Runners");
    await call("POST", `/communities/${id}/join`, member.token);

    expect((await call("PATCH", `/communities/${id}`, member.token, { about: "Mine now" })).statusCode).toBe(403);
    expect((await call("PUT", `/communities/${id}/members/${admin.userId}/role`, member.token, { role: "member" })).statusCode).toBe(403);

    expect((await call("POST", `/communities/${id}/leave`, admin.token)).json().error.code).toBe("CONFLICT");
    expect((await call("PUT", `/communities/${id}/members/${admin.userId}/role`, admin.token, { role: "member" })).json().error.code).toBe("CONFLICT");

    expect((await call("PUT", `/communities/${id}/members/${member.userId}/role`, admin.token, { role: "admin" })).statusCode).toBe(200);
    const left = await call("POST", `/communities/${id}/leave`, admin.token);
    expect(left.json().data).toMatchObject({ myRole: null, memberCount: 1 });
  });

  it("lets admins remove members, and keeps the count right", async () => {
    const admin = await signIn(stack);
    const member = await signIn(stack);
    const { id } = await start(admin, "Cricket Crew");
    await call("POST", `/communities/${id}/join`, member.token);

    const members = await call("GET", `/communities/${id}/members`, admin.token);
    expect(members.json().data.map((m: { role: string }) => m.role)).toEqual(["member", "admin"]);

    expect((await call("DELETE", `/communities/${id}/members/${member.userId}`, admin.token)).statusCode).toBe(200);
    expect((await call("GET", `/communities/${id}`, member.token)).json().data).toMatchObject({ myRole: null, memberCount: 1 });
    expect((await call("DELETE", `/communities/${id}/members/${admin.userId}`, admin.token)).json().error.code).toBe("VALIDATION_FAILED");
  });

  it("closes a community when its last member, an admin, leaves", async () => {
    const admin = await signIn(stack);
    const later = await signIn(stack);
    const { id } = await start(admin, "Night Owls");

    const left = await call("POST", `/communities/${id}/leave`, admin.token);
    expect(left.statusCode).toBe(200);
    expect(left.json().data).toMatchObject({ myRole: null, memberCount: 0 });
    expect((await call("GET", `/communities/${id}`)).json().error.code).toBe("NOT_FOUND");
    expect((await call("POST", `/communities/${id}/join`, later.token)).json().error.code).toBe("NOT_FOUND");
    expect((await call("POST", "/communities", later.token, { name: "Night Owls" })).json().error.code).toBe("COMMUNITY_NAME_TAKEN");
  });

  it("lets a community's admins delete any post in it, and no one else's posts", async () => {
    const admin = await signIn(stack);
    const poster = await signIn(stack);
    const member = await signIn(stack);
    const { id } = await start(admin, "Food Walks");
    await call("POST", `/communities/${id}/join`, poster.token);
    await call("PUT", `/communities/${id}/members/${poster.userId}/role`, admin.token, { role: "poster" });
    await call("POST", `/communities/${id}/join`, member.token);

    const inCommunity = (await call("POST", "/posts", poster.token, { text: "Buy my course", communityId: id })).json().data.id as string;
    const onProfile = (await call("POST", "/posts", poster.token, { text: "My own page" })).json().data.id as string;

    expect((await call("DELETE", `/posts/${inCommunity}`, member.token)).statusCode).toBe(403);
    expect((await call("DELETE", `/posts/${onProfile}`, admin.token)).statusCode).toBe(403);
    expect((await call("DELETE", `/posts/${inCommunity}`, admin.token)).statusCode).toBe(200);
    expect((await call("GET", `/communities/${id}/posts`)).json().data).toEqual([]);
  });

  it("shows community posts in the feeds of its members only, naming the community, and never on profiles", async () => {
    const admin = await signIn(stack);
    const member = await signIn(stack);
    const outsider = await signIn(stack);
    await stack.db.users.updateOne({ _id: admin.userId }, { $set: { username: `gardener${Date.now()}` } });
    const { id } = await start(admin, "Garden Club");
    await call("POST", "/posts", admin.token, { text: "In the club", communityId: id });
    await call("POST", "/posts", admin.token, { text: "On my profile" });

    await call("POST", `/communities/${id}/join`, member.token);

    const texts = async (url: string, who = admin) => (await call("GET", url, who.token)).json().data.map((p: { text: string }) => p.text);
    for (const feed of ["/feed", "/feed?tab=following"]) expect((await texts(feed)).sort()).toEqual(["In the club", "On my profile"]);
    // A member needn't follow whoever posted; someone outside sees it on the community's page only.
    expect(await texts("/feed?tab=following", member)).toEqual(["In the club"]);
    expect(await texts("/feed", member)).toContain("In the club");
    expect(await texts("/feed", outsider)).toEqual(["On my profile"]);
    const seen = (await call("GET", "/feed?tab=following", member.token)).json().data[0];
    expect(seen).toMatchObject({ community: { id, name: "Garden Club" }, event: null });

    await call("POST", `/communities/${id}/leave`, member.token);
    expect(await texts("/feed?tab=following", member)).toEqual([]);
    await stack.db.blocks.insertOne({ blockerId: outsider.userId, blockedId: admin.userId, createdAt: new Date() });
    await call("POST", `/communities/${id}/join`, outsider.token);
    for (const feed of ["/feed", "/feed?tab=following"]) expect(await texts(feed, outsider)).toEqual([]);
    await stack.db.blocks.deleteMany({ blockerId: outsider.userId });

    expect(await texts(`/users/${admin.userId}/posts`)).toEqual(["On my profile"]);
    expect(await texts(`/communities/${id}/posts`)).toEqual(["In the club"]);
  });

  it("lists the communities someone is in, the one joined last first, with their role", async () => {
    const admin = await signIn(stack);
    const member = await signIn(stack);
    const a = await start(admin, "Morning Swims");
    const b = await start(admin, "Board Games");
    await start(admin, "Not Joined");
    await call("POST", `/communities/${a.id}/join`, member.token);
    await call("POST", `/communities/${b.id}/join`, member.token);
    await call("PUT", `/communities/${b.id}/members/${member.userId}/role`, admin.token, { role: "poster" });

    const mine = await call("GET", "/communities/mine", member.token);
    expect(mine.json().data.map((c: { name: string; myRole: string }) => [c.name, c.myRole])).toEqual([
      ["Board Games", "poster"],
      ["Morning Swims", "member"],
    ]);
    expect((await call("GET", "/communities/mine")).statusCode).toBe(401);
  });

  it("finds communities by the start of their name", async () => {
    const admin = await signIn(stack);
    await start(admin, "Trail Runners");
    await start(admin, "Trail Walkers");
    await start(admin, "Chess Club");

    const found = await call("GET", "/communities?q=trail");
    expect(found.json().data.map((c: { name: string }) => c.name).sort()).toEqual(["Trail Runners", "Trail Walkers"]);
  });

  it("finds communities of one kind, counting those made before kinds", async () => {
    const admin = await signIn(stack);
    const made = await start(admin, "Trail Runners");
    expect(made).toMatchObject({ kind: "general", parent: null, college: null, institutionId: null });
    const old = { about: "", createdBy: admin.userId, memberCount: 0, status: "live" as const, ...stamp() };
    await stack.db.communities.insertMany([
      { ...old, _id: new ObjectId(), name: "Trail Old", nameKey: "trail old", slug: "trail-old" },
      { ...old, _id: new ObjectId(), name: "Trail Club", nameKey: "trail club", slug: "trail-club", institutionId: new ObjectId() },
      { ...old, _id: new ObjectId(), name: "Trail College", nameKey: "trail college", slug: "trail-college", kind: "college", institutionId: new ObjectId(), parentId: null },
    ]);

    const names = async (query: string) => (await call("GET", `/communities${query}`)).json().data.map((c: { name: string }) => c.name).sort();
    expect(await names("?kind=general")).toEqual(["Trail Old", "Trail Runners"]);
    expect(await names("?kind=club&q=trail")).toEqual(["Trail Club"]);
    expect(await names("?kind=college")).toEqual(["Trail College"]);
    expect(await names("?q=trail")).toHaveLength(4);
    expect((await call("GET", "/communities?kind=school")).statusCode).toBe(400);
    expect((await call("GET", `/communities/${made.id}/clubs`)).json().error.code).toBe("NOT_FOUND");
  });

  describe("members-only posts", () => {
    const texts = async (id: string, token?: string) =>
      (await call("GET", `/communities/${id}/posts`, token)).json().data.map((p: { text: string }) => p.text);

    it("shows them to the community's members only, checked every time, so leaving or being removed takes them away", async () => {
      const admin = await signIn(stack);
      const member = await signIn(stack);
      const leaver = await signIn(stack);
      const outsider = await signIn(stack);
      const { id } = await start(admin, "Study Group");
      for (const who of [member, leaver]) await call("POST", `/communities/${id}/join`, who.token);

      const open = (await call("POST", "/posts", admin.token, { text: "Open day", communityId: id })).json().data;
      expect(open).toMatchObject({ communityId: id, visibility: "public", announcement: false });
      const made = await call("POST", "/posts", admin.token, { text: "Answer key", communityId: id, visibility: "members" });
      expect(made.statusCode).toBe(201);
      const secret = made.json().data as { id: string };
      expect(made.json().data).toMatchObject({ communityId: id, visibility: "members" });

      expect(await texts(id)).toEqual(["Open day"]);
      expect(await texts(id, outsider.token)).toEqual(["Open day"]);
      expect(await texts(id, member.token)).toEqual(["Answer key", "Open day"]);

      const hidden = async (token?: string) => {
        for (const [method, url] of [
          ["GET", `/posts/${secret.id}`],
          ["GET", `/posts/${secret.id}/comments`],
          ["PUT", `/posts/${secret.id}/like`],
          ["PUT", `/posts/${secret.id}/save`],
          ["POST", `/posts/${secret.id}/report`],
        ] as const) {
          const res = await call(method, url, token, method === "POST" ? { reason: "spam" } : undefined);
          expect([res.statusCode, res.json().error?.code], `${method} ${url}`).toEqual([404, "NOT_FOUND"]);
        }
        expect((await call("POST", `/posts/${secret.id}/comments`, token, { text: "Me too" })).statusCode).toBe(404);
      };
      await hidden(outsider.token);
      expect((await call("GET", `/posts/${secret.id}`)).statusCode).toBe(404);

      expect((await call("GET", `/posts/${secret.id}`, member.token)).json().data.text).toBe("Answer key");
      expect((await call("PUT", `/posts/${secret.id}/like`, member.token)).statusCode).toBe(200);
      expect((await call("PUT", `/posts/${secret.id}/save`, member.token)).statusCode).toBe(200);
      expect((await call("POST", `/posts/${secret.id}/comments`, member.token, { text: "Thanks" })).statusCode).toBe(201);
      expect((await call("GET", "/saved", member.token)).json().data.map((p: { id: string }) => p.id)).toEqual([secret.id]);

      await call("PUT", `/posts/${secret.id}/like`, leaver.token);
      expect((await call("POST", `/communities/${id}/leave`, leaver.token)).statusCode).toBe(200);
      await hidden(leaver.token);
      expect(await texts(id, leaver.token)).toEqual(["Open day"]);
      // Taking back a like needs no access.
      expect((await call("DELETE", `/posts/${secret.id}/like`, leaver.token)).json().data).toMatchObject({ likedByMe: false, likes: 1 });

      expect((await call("DELETE", `/communities/${id}/members/${member.userId}`, admin.token)).statusCode).toBe(200);
      await hidden(member.token);
      expect((await call("GET", "/saved", member.token)).json().data).toEqual([]);
      expect(await texts(id, member.token)).toEqual(["Open day"]);

      expect((await call("POST", `/communities/${id}/join`, member.token)).statusCode).toBe(200);
      expect((await call("GET", `/posts/${secret.id}`, member.token)).statusCode).toBe(200);
    });

    it("can be made members-only or public again by editing, and only in a community", async () => {
      const admin = await signIn(stack);
      const outsider = await signIn(stack);
      const { id } = await start(admin, "Quiz Club");

      const outside = await call("POST", "/posts", admin.token, { text: "On my profile", visibility: "members" });
      expect([outside.statusCode, outside.json().error.code, outside.json().error.details[0].path]).toEqual([400, "VALIDATION_FAILED", "body/visibility"]);
      const announced = await call("POST", "/posts", admin.token, { text: "On my profile", announcement: true });
      expect([announced.statusCode, announced.json().error.details[0].path]).toEqual([400, "body/announcement"]);
      const profile = (await call("POST", "/posts", admin.token, { text: "On my profile" })).json().data;
      expect(profile).toMatchObject({ communityId: null, visibility: "public" });
      expect((await call("PATCH", `/posts/${profile.id}`, admin.token, { text: "Still mine", visibility: "members" })).statusCode).toBe(400);

      const post = (await call("POST", "/posts", admin.token, { text: "Round one", communityId: id })).json().data;
      const edited = await call("PATCH", `/posts/${post.id}`, admin.token, { text: "Round one", visibility: "members" });
      expect(edited.json().data.visibility).toBe("members");
      expect((await call("GET", `/posts/${post.id}`, outsider.token)).statusCode).toBe(404);
      await call("PATCH", `/posts/${post.id}`, admin.token, { text: "Round one", visibility: "public" });
      expect((await call("GET", `/posts/${post.id}`, outsider.token)).statusCode).toBe(200);
    });
  });

  describe("announcements", () => {
    const told = async (who: User) => {
      // Members are told after the answer.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return (await stack.db.notifications.find({ userId: who.userId, type: "community.announcement" }).toArray()).map((n) => [n.title, n.link]);
    };
    const announcements = async (id: string, token?: string) =>
      (await call("GET", `/communities/${id}/announcements`, token)).json().data.map((p: { text: string }) => p.text);

    it("are made by admins only, listed newest first for those who may see them, and told to the members but their author", async () => {
      const admin = await signIn(stack);
      const poster = await signIn(stack);
      const member = await signIn(stack);
      const outsider = await signIn(stack);
      const { id } = await start(admin, "Hostel Block C");
      for (const who of [poster, member]) await call("POST", `/communities/${id}/join`, who.token);
      await call("PUT", `/communities/${id}/members/${poster.userId}/role`, admin.token, { role: "poster" });

      const refused = await call("POST", "/posts", poster.token, { text: "Read me", communityId: id, announcement: true });
      expect([refused.statusCode, refused.json().error.code]).toEqual([403, "FORBIDDEN"]);

      const water = await call("POST", "/posts", admin.token, { text: "No water till 4pm", communityId: id, announcement: true });
      expect(water.statusCode).toBe(201);
      const waterId = water.json().data.id as string;
      expect(water.json().data).toMatchObject({ announcement: true, visibility: "public" });
      const link = { screen: "post", id: waterId };
      expect(await told(member)).toEqual([["Announcement in Hostel Block C", link]]);
      expect(await told(poster)).toEqual([["Announcement in Hostel Block C", link]]);
      expect(await told(admin)).toEqual([]);
      expect(await told(outsider)).toEqual([]);

      await call("POST", "/posts", admin.token, { text: "Mess menu", communityId: id });
      await call("POST", "/posts", admin.token, { text: "Fees due Friday", communityId: id, visibility: "members", announcement: true });
      expect(await announcements(id, member.token)).toEqual(["Fees due Friday", "No water till 4pm"]);
      expect(await announcements(id, outsider.token)).toEqual(["No water till 4pm"]);
      expect(await announcements(id)).toEqual(["No water till 4pm"]);
      expect((await call("GET", `/communities/${new ObjectId().toHexString()}/announcements`)).statusCode).toBe(404);
    });

    it("can be marked and unmarked later, telling the members the first time only", async () => {
      const admin = await signIn(stack);
      const poster = await signIn(stack);
      const member = await signIn(stack);
      const { id } = await start(admin, "Final Years");
      for (const who of [poster, member]) await call("POST", `/communities/${id}/join`, who.token);
      await call("PUT", `/communities/${id}/members/${poster.userId}/role`, admin.token, { role: "poster" });
      const post = (await call("POST", "/posts", poster.token, { text: "Farewell on the 12th", communityId: id })).json().data as { id: string };
      expect(await told(member)).toEqual([]);

      expect((await call("PUT", `/posts/${post.id}/announcement`, poster.token)).json().error.code).toBe("FORBIDDEN");
      const marked = await call("PUT", `/posts/${post.id}/announcement`, admin.token);
      expect(marked.statusCode).toBe(200);
      expect(marked.json().data).toMatchObject({ id: post.id, announcement: true });
      expect(await told(member)).toHaveLength(1);
      expect(await told(poster)).toEqual([]);
      expect(await announcements(id)).toEqual(["Farewell on the 12th"]);

      expect((await call("DELETE", `/posts/${post.id}/announcement`, admin.token)).json().data.announcement).toBe(false);
      expect(await announcements(id)).toEqual([]);
      await call("PUT", `/posts/${post.id}/announcement`, admin.token);
      expect(await announcements(id)).toEqual(["Farewell on the 12th"]);
      expect(await told(member)).toHaveLength(1);

      const profile = (await call("POST", "/posts", admin.token, { text: "Mine" })).json().data as { id: string };
      expect((await call("PUT", `/posts/${profile.id}/announcement`, admin.token)).json().error.code).toBe("CONFLICT");
    });
  });

  it("answers not found for a community that does not exist", async () => {
    const missing = new ObjectId().toHexString();
    expect((await call("GET", `/communities/${missing}`)).json().error.code).toBe("NOT_FOUND");
    expect((await call("GET", `/communities/${missing}/posts`)).json().error.code).toBe("NOT_FOUND");
  });
});
