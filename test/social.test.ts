import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mentionsIn } from "../src/modules/notifications/notify-posts.js";
import type { UserRoles } from "../src/platform/db.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
}, 120_000);
afterAll(async () => {
  await stack?.stop();
});

let seq = 0;
async function person(name: string, roles: UserRoles = {}) {
  const who = await signIn(stack, roles);
  const username = `${name.split(" ")[0]!.toLowerCase()}.${Date.now().toString(36)}${seq++}`;
  await stack.db.users.updateOne({ _id: who.userId }, { $set: { name, username } });
  return { ...who, name, username, id: who.userId.toHexString() };
}
type Person = Awaited<ReturnType<typeof person>>;

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, who?: Person, payload?: object) =>
  stack.app.inject({ method, url: `/v1${url}`, headers: web(who?.token), ...(payload ? { payload } : {}) });

const jpeg = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#32b2fa" } })
    .withExif({ IFD0: { Make: "TestCam" } })
    .jpeg()
    .toBuffer();

const upload = async (who: Person, width = 1200, height = 900) =>
  stack.app.inject({
    method: "POST",
    url: "/v1/social/media",
    headers: { ...web(who.token), "content-type": "image/jpeg" },
    payload: await jpeg(width, height),
  });

const makePost = async (who: Person, body: object) => {
  const res = await call("POST", "/social/posts", who, body);
  expect(res.statusCode).toBe(201);
  return res.json().data as { id: string; media: { url: string; width: number; height: number }[] };
};

describe("posts", () => {
  it("posts text and photos, shrinks and strips the photos, and refuses empty or borrowed ones", async () => {
    const asha = await person("Asha Rao");
    const ravi = await person("Ravi Kumar");

    const first = await upload(asha, 3000, 2000);
    expect(first.statusCode).toBe(201);
    const photo = first.json().data;
    expect(photo).toMatchObject({ width: 1440, height: 960 });
    const key = (photo.url as string).replace("https://media.test/", "");
    expect(key).toMatch(new RegExp(`^post-media/dev/${asha.id}/[\\w-]+\\.webp$`));
    const meta = await sharp(stack.media.get(key)!).metadata();
    expect(meta).toMatchObject({ format: "webp", width: 1440, height: 960 });
    expect(meta.exif).toBeUndefined();
    expect(photo.smaller).toEqual([
      { url: photo.url.replace(".webp", "-320w.webp"), width: 320, height: 213 },
      { url: photo.url.replace(".webp", "-640w.webp"), width: 640, height: 427 },
    ]);
    const small = await sharp(stack.media.get(key.replace(".webp", "-320w.webp"))!).metadata();
    expect(small).toMatchObject({ format: "webp", width: 320, height: 213 });

    const tall = (await upload(asha, 600, 2000)).json().data;
    expect(tall.width / tall.height).toBeCloseTo(0.8, 2);
    expect(tall.smaller.map((s: { width: number }) => s.width)).toEqual([320]);

    const post = await makePost(asha, { text: "  First batch of mugs.\n\n\n\nGlazed today.  ", mediaIds: [photo.id, tall.id] });
    expect(post).toMatchObject({ text: "First batch of mugs.\n\nGlazed today.", kind: "personal", mine: true, likedByMe: false });
    expect(post.media.map((m) => m.url)).toEqual([photo.url, tall.url]);
    expect(post.media[0]).toEqual({ url: photo.url, width: 1440, height: 960, smaller: photo.smaller });

    expect((await call("POST", "/social/posts", asha, { text: "again", mediaIds: [photo.id] })).json().error.code).toBe("VALIDATION_FAILED");
    const ravisPhoto = (await upload(ravi)).json().data;
    expect((await call("POST", "/social/posts", asha, { text: "mine?", mediaIds: [ravisPhoto.id] })).statusCode).toBe(400);
    expect((await call("POST", "/social/posts", asha, { text: "   " })).statusCode).toBe(400);
    expect((await call("POST", "/social/posts", undefined, { text: "hi" })).statusCode).toBe(401);
    expect((await call("POST", "/social/posts", asha, { text: "x".repeat(501) })).statusCode).toBe(400);
    expect((await upload(asha, 100, 100)).json().error.code).toBe("PHOTO_INVALID");
  });

  it("lets only vendors post to their business tab, and shows each tab to anyone", async () => {
    const shop = await person("Meera Prints", { vendor: true });
    const fan = await person("Kiran Patel");
    expect((await call("POST", "/social/posts", fan, { text: "My shop", kind: "business" })).statusCode).toBe(403);
    await makePost(shop, { text: "Weekend offer on posters", kind: "business" });
    await makePost(shop, { text: "Off to the hills" });

    const business = await call("GET", `/social/users/${shop.username}/posts?kind=business`);
    expect(business.statusCode).toBe(200);
    expect(business.headers["cache-control"]).toBe("public, max-age=30");
    expect(business.json().data.map((p: { text: string }) => p.text)).toEqual(["Weekend offer on posters"]);
    expect(business.json().data[0].author).toMatchObject({ name: "Meera Prints", username: shop.username, vendor: true });
    const personal = await call("GET", `/social/users/${shop.id}/posts`, fan);
    expect(personal.json().data.map((p: { text: string }) => p.text)).toEqual(["Off to the hills"]);
    expect(personal.headers["cache-control"]).toBe("private, no-store");
    expect(personal.headers.vary).toContain("Cookie");
    expect((await call("GET", "/social/users/no.such.person/posts")).statusCode).toBe(404);
  });

  it("pages the feed newest first and needs sign-in", async () => {
    const writer = await person("Arjun Rao");
    for (let i = 1; i <= 5; i++) await makePost(writer, { text: `Feed post ${i}` });
    expect((await call("GET", "/social/feed")).statusCode).toBe(401);
    const first = (await call("GET", "/social/feed?limit=3", writer)).json();
    expect(first.data.map((p: { text: string }) => p.text)).toEqual(["Feed post 5", "Feed post 4", "Feed post 3"]);
    expect(first.meta.nextCursor).toEqual(expect.any(String));
    const second = (await call("GET", `/social/feed?limit=3&cursor=${first.meta.nextCursor}`, writer)).json();
    expect(second.data[0].text).toBe("Feed post 2");
  });

  it("edits and deletes only your own posts, and deleting removes its photos, comments and counts", async () => {
    const owner = await person("Sana Sheikh");
    const other = await person("Rahul Verma");
    const photo = (await upload(owner)).json().data;
    const post = await makePost(owner, { text: "Draft", mediaIds: [photo.id] });
    expect((await call("PATCH", `/social/posts/${post.id}`, other, { text: "Hacked" })).statusCode).toBe(403);
    const edited = (await call("PATCH", `/social/posts/${post.id}`, owner, { text: "Final words" })).json().data;
    expect(edited.text).toBe("Final words");
    expect(edited.editedAt).toEqual(expect.any(String));

    await call("PUT", `/social/posts/${post.id}/like`, other);
    await call("POST", `/social/posts/${post.id}/comments`, other, { text: "Nice" });
    expect((await call("GET", `/account/profiles/${owner.username}`)).json().data.stats).toMatchObject({ posts: 1, engagements: 2 });

    expect((await call("DELETE", `/social/posts/${post.id}`, other)).statusCode).toBe(403);
    expect((await call("DELETE", `/social/posts/${post.id}`, owner)).json().data.done).toBe(true);
    for (const { url } of [photo, ...photo.smaller]) expect(stack.media.has(url.replace("https://media.test/", ""))).toBe(false);
    expect((await call("GET", `/social/posts/${post.id}`)).json().error.code).toBe("NOT_FOUND");
    expect((await call("GET", `/account/profiles/${owner.username}`)).json().data.stats).toMatchObject({ posts: 0, engagements: 0 });
  });

  it("hides the posts of a deleted account", async () => {
    const leaving = await person("Gone Soon");
    const post = await makePost(leaving, { text: "Bye" });
    await stack.db.users.updateOne({ _id: leaving.userId }, { $set: { status: "deleted" } });
    expect((await call("GET", `/social/posts/${post.id}`)).statusCode).toBe(404);
  });
});

describe("likes, saves, comments and reports", () => {
  it("counts a like once however often it is sent, and tells the author once", async () => {
    const author = await person("Priya Nair");
    const fan = await person("Dev Shah");
    const post = await makePost(author, { text: "Clay day" });

    for (let i = 0; i < 2; i++) expect((await call("PUT", `/social/posts/${post.id}/like`, fan)).json().data).toEqual({ likes: 1, likedByMe: true });
    expect((await call("GET", `/social/posts/${post.id}`, fan)).json().data).toMatchObject({ likedByMe: true, counts: { likes: 1 } });
    expect((await call("GET", `/social/posts/${post.id}`)).json().data.likedByMe).toBe(false);
    expect((await call("DELETE", `/social/posts/${post.id}/like`, fan)).json().data).toEqual({ likes: 0, likedByMe: false });
    expect((await call("DELETE", `/social/posts/${post.id}/like`, fan)).json().data).toEqual({ likes: 0, likedByMe: false });
    await call("PUT", `/social/posts/${post.id}/like`, fan);
    await call("PUT", `/social/posts/${post.id}/like`, author);

    await new Promise((resolve) => setTimeout(resolve, 50));
    const inbox = (await call("GET", "/notifications", author)).json().data;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ type: "post.like", body: "Dev Shah liked your post.", read: false, link: { screen: "post", id: post.id } });
  });

  it("keeps a saved list, most recently saved first", async () => {
    const author = await person("Nisha Iyer");
    const reader = await person("Om Prakash");
    const a = await makePost(author, { text: "Save me first" });
    const b = await makePost(author, { text: "Save me second" });
    expect((await call("PUT", `/social/posts/${a.id}/save`, reader)).json().data).toEqual({ savedByMe: true });
    await call("PUT", `/social/posts/${b.id}/save`, reader);
    const saved = (await call("GET", "/social/saved", reader)).json().data;
    expect(saved.map((p: { id: string; savedByMe: boolean }) => [p.id, p.savedByMe])).toEqual([[b.id, true], [a.id, true]]);
    await call("DELETE", `/social/posts/${b.id}/save`, reader);
    expect((await call("GET", "/social/saved", reader)).json().data.map((p: { id: string }) => p.id)).toEqual([a.id]);
  });

  it("adds, lists and deletes comments, and notifies the author", async () => {
    const author = await person("Tara Menon");
    const guest = await person("Vik Rao");
    const post = await makePost(author, { text: "Ask me anything" });
    const added = await call("POST", `/social/posts/${post.id}/comments`, guest, { text: "  How long did it take?  " });
    expect(added.statusCode).toBe(201);
    const comment = added.json().data;
    expect(comment).toMatchObject({ text: "How long did it take?", mine: true, author: { name: "Vik Rao" } });
    await call("POST", `/social/posts/${post.id}/comments`, author, { text: "Two weeks" });
    expect((await call("POST", `/social/posts/${post.id}/comments`, guest, { text: "   " })).statusCode).toBe(400);

    const list = (await call("GET", `/social/posts/${post.id}/comments`)).json().data;
    expect(list.map((c: { text: string }) => c.text)).toEqual(["Two weeks", "How long did it take?"]);
    expect((await call("GET", `/social/posts/${post.id}`)).json().data.counts.comments).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 50));
    const inbox = (await call("GET", "/notifications", author)).json().data;
    expect(inbox.map((n: { body: string }) => n.body)).toEqual(["Vik Rao: How long did it take?"]);

    expect(comment.editedAt).toBeNull();
    expect((await call("PATCH", `/social/comments/${comment.id}`, author, { text: "Not mine to change" })).statusCode).toBe(403);
    expect((await call("PATCH", `/social/comments/${comment.id}`, guest, { text: "   " })).statusCode).toBe(400);
    const changed = (await call("PATCH", `/social/comments/${comment.id}`, guest, { text: " How long did it take, start to finish? " })).json().data;
    expect(changed).toMatchObject({ id: comment.id, text: "How long did it take, start to finish?", editedAt: expect.any(String) });
    expect((await call("GET", `/social/posts/${post.id}/comments`)).json().data[1].text).toBe("How long did it take, start to finish?");

    const stranger = await person("Other Person");
    expect((await call("DELETE", `/social/comments/${comment.id}`, stranger)).statusCode).toBe(403);
    expect((await call("DELETE", `/social/comments/${comment.id}`, author)).json().data.done).toBe(true);
    expect((await call("GET", `/social/posts/${post.id}`)).json().data.counts.comments).toBe(1);
  });

  it("files one report per person per post", async () => {
    const author = await person("Spammy Seller");
    const reporter = await person("Careful User");
    const post = await makePost(author, { text: "Buy now" });
    const sent = [];
    for (let i = 0; i < 2; i++) sent.push(await call("POST", `/social/posts/${post.id}/report`, reporter, { reason: "spam" }));
    expect(sent.map((r) => r.statusCode)).toEqual([200, 200]);
    const { reference } = sent[0]!.json().data;
    expect(reference).toMatch(/^RP-[0-9A-F]{8}$/);
    expect(sent[1]!.json().data).toEqual({ done: true, reference });
    const cases = (await call("GET", "/ruxstar/reports", await person("Mod Erator", { admin: true }))).json().data;
    expect(cases.find((c: { postId: string }) => c.postId === post.id)?.references).toEqual([reference]);
    expect(await stack.db.notifications.countDocuments({ userId: author.userId, actorId: reporter.userId })).toBe(0);
    expect(await stack.db.reports.countDocuments({ "target.id": { $exists: true }, userId: reporter.userId })).toBe(1);
    expect((await call("POST", `/social/posts/${post.id}/report`, reporter, { reason: "rude" })).statusCode).toBe(400);
  });
});

describe("mentions and new posts", () => {
  async function onPhone(who: Person) {
    const pushToken = randomUUID();
    await stack.db.sessions.insertOne({
      _id: new ObjectId(),
      userId: who.userId,
      client: "app",
      pushToken,
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      schemaVersion: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return pushToken;
  }
  const mentions = async (who: Person) =>
    (await stack.db.notifications.find({ userId: who.userId, type: "post.mention" }).toArray()).map((n) => [n.title, n.body, n.link]);

  it("keeps a kind of alert off the phone once it is turned off, still listing it, and never turns orders off", async () => {
    const author = await person("Isha Roy");
    const follower = await person("Om Jain");
    await stack.db.follows.insertOne({ followerId: follower.userId, followeeId: author.userId, createdAt: new Date() });
    const phone = await onPhone(follower);
    const url = "/notifications/preferences";
    expect((await call("GET", url, follower)).json().data).toEqual({ community: true, messages: true, offers: true, orders: true });
    expect((await call("PATCH", url, follower, { orders: false })).statusCode).toBe(400);
    expect((await call("PATCH", url, follower, { offers: false })).json().data).toEqual({ community: true, messages: true, offers: false, orders: true });
    const sent = () => stack.pushes.sent.filter((p) => p.to === phone).map((p) => p.title);

    await makePost(author, { text: "Quiet one" });
    await makePost(author, { text: `Hello @${follower.username}` });
    await vi.waitFor(() => expect(sent()).toEqual(["You were mentioned"]));
    expect((await call("PATCH", url, follower, { offers: true, messages: false })).json().data).toMatchObject({ offers: true, messages: false });
    await makePost(author, { text: "Loud one" });
    await vi.waitFor(() => expect(sent()).toEqual(["You were mentioned", "Isha Roy posted"]));
    expect((await call("GET", url)).statusCode).toBe(401);
  });

  it("finds each @username once, not inside emails, and drops a trailing dot", () => {
    expect(mentionsIn("Thanks @Asha.Rao and @asha.rao. Mail me at sam@shop.in, @ab is too short, @ravi_k.")).toEqual(["asha.rao", "ravi_k"]);
  });

  it("tells the people mentioned, never the author or anyone blocked, and pushes new posts to the other followers", async () => {
    const author = await person("Mira Shah");
    const friend = await person("Neel Das");
    const blocked = await person("Kabir Sen");
    const follower = await person("Lata Rao");
    for (const who of [friend, blocked, follower]) await stack.db.follows.insertOne({ followerId: who.userId, followeeId: author.userId, createdAt: new Date() });
    await stack.db.blocks.insertOne({ blockerId: blocked.userId, blockedId: author.userId, createdAt: new Date() });
    const [friendPhone, blockedPhone, followerPhone] = await Promise.all([onPhone(friend), onPhone(blocked), onPhone(follower)]);

    const text = `Hi @${friend.username} @${blocked.username} @${author.username}`;
    const post = await makePost(author, { text });
    await vi.waitFor(() => expect(stack.pushes.sent.filter((p) => p.to === followerPhone || p.to === friendPhone)).toHaveLength(2));
    expect(await mentions(friend)).toEqual([["You were mentioned", `Mira Shah: ${text}`, { screen: "post", id: post.id }]]);
    expect(await mentions(blocked)).toEqual([]);
    expect(await mentions(author)).toEqual([]);
    const sent = (token: string) => stack.pushes.sent.filter((p) => p.to === token).map((p) => p.title);
    expect(sent(friendPhone)).toEqual(["You were mentioned"]);
    expect(sent(followerPhone)).toEqual(["Mira Shah posted"]);
    expect(sent(blockedPhone)).toEqual([]);

    const comment = (await call("POST", `/social/posts/${post.id}/comments`, friend, { text: `@${author.username} @${follower.username} look` })).json().data;
    await vi.waitFor(async () => expect(await mentions(follower)).toHaveLength(1));
    expect(await mentions(author)).toEqual([]);

    const late = await person("Ravi Late");
    await call("PATCH", `/social/posts/${post.id}`, author, { text: `${text} @${late.username}` });
    await vi.waitFor(async () => expect(await mentions(late)).toHaveLength(1));
    expect(await mentions(friend)).toHaveLength(1);

    const edited = await call("PATCH", `/social/comments/${comment.id}`, friend, { text: `@${follower.username} @${late.username} look again` });
    expect(edited.json().data).toMatchObject({ text: `@${follower.username} @${late.username} look again`, editedAt: expect.any(String), mine: true });
    await vi.waitFor(async () => expect(await mentions(late)).toHaveLength(2));
    expect(await mentions(follower)).toHaveLength(1);
  });
});

describe("notifications", () => {
  it("counts unread ones and marks one or all read", async () => {
    const author = await person("Busy Creator");
    const fans = await Promise.all([person("Fan One"), person("Fan Two")]);
    const post = await makePost(author, { text: "Hello" });
    for (const fan of fans) await call("PUT", `/social/posts/${post.id}/like`, fan);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await call("GET", "/notifications/unread-count", author)).json().data.count).toBe(2);
    const [newest] = (await call("GET", "/notifications", author)).json().data;
    await call("POST", "/notifications/read", author, { id: newest.id });
    expect((await call("GET", "/notifications/unread-count", author)).json().data.count).toBe(1);
    await call("POST", "/notifications/read", author, {});
    expect((await call("GET", "/notifications/unread-count", author)).json().data.count).toBe(0);
    expect((await call("GET", "/notifications", fans[0])).json().data).toEqual([]);
  });
});
