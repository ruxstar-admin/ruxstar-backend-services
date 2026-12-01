import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;

describe("communities", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([stack.db.communities.deleteMany({}), stack.db.communityMembers.deleteMany({}), stack.db.posts.deleteMany({})]);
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

  it("finds communities by the start of their name", async () => {
    const admin = await signIn(stack);
    await start(admin, "Trail Runners");
    await start(admin, "Trail Walkers");
    await start(admin, "Chess Club");

    const found = await call("GET", "/communities?q=trail");
    expect(found.json().data.map((c: { name: string }) => c.name).sort()).toEqual(["Trail Runners", "Trail Walkers"]);
  });

  it("answers not found for a community that does not exist", async () => {
    const missing = new ObjectId().toHexString();
    expect((await call("GET", `/communities/${missing}`)).json().error.code).toBe("NOT_FOUND");
    expect((await call("GET", `/communities/${missing}/posts`)).json().error.code).toBe("NOT_FOUND");
  });
});
