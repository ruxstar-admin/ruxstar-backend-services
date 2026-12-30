import type { FastifyBaseLogger } from "fastify";
import { ObjectId } from "mongodb";
import type { Database, NotificationDoc, PostDoc } from "../../platform/db.js";
import { USERNAME } from "../account/usernames.js";
import { audienceOf } from "../social/post-access.js";
import { blockedAround } from "../social/relations.js";
import { clip, save } from "./notify.js";
import { pushTo } from "./push.js";

type Audience = Pick<PostDoc, "communityId" | "visibility">;

/** A new post is pushed to this many of the author's newest followers. The rest see it in their feed. */
export const FOLLOWER_PUSH_LIMIT = 2000;
/** An announcement reaches this many of its community's newest members. The rest see it in the community's announcements. */
export const ANNOUNCEMENT_LIMIT = 5000;
/** Notifications written, and phones told, this many at a time. */
const ANNOUNCEMENT_BATCH = 500;
/** Most people one post or comment can notify by mention. */
const MENTION_LIMIT = 10;

const MENTION = /(?<![a-z0-9_.@])@([a-z0-9_.]{3,20})/gi;

/** The usernames written as `@name` in a text, lowercased, once each. */
export function mentionsIn(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(MENTION)) {
    const name = match[1]!.toLowerCase().replace(/[._]+$/, "");
    if (USERNAME.test(name)) found.add(name);
    if (found.size === MENTION_LIMIT) break;
  }
  return [...found];
}

/**
 * Tells the people @mentioned in a post or comment. Never the author, never anyone blocked either way, never someone in
 * `skip` (they were told another way), and only the community's members when the post is members-only. After an edit,
 * `before` is the old text: only names it didn't have are told. Answers who was told. Logged, never thrown: the post is already saved.
 */
export async function notifyMentions(
  db: Database,
  log: FastifyBaseLogger,
  event: { text: string; before?: string; actor: { id: ObjectId; name?: string }; postId: ObjectId; post?: Audience; skip?: ObjectId[] },
): Promise<ObjectId[]> {
  const already = new Set(event.before === undefined ? [] : mentionsIn(event.before));
  const usernames = mentionsIn(event.text).filter((name) => !already.has(name));
  if (usernames.length === 0) return [];
  try {
    const [people, blocked, actor] = await Promise.all([
      db.users.find({ username: { $in: usernames } }, { projection: { _id: 1 } }).toArray(),
      blockedAround(db, event.actor.id),
      event.actor.name === undefined ? db.users.findOne({ _id: event.actor.id }, { projection: { name: 1 } }) : null,
    ]);
    const left = new Set([event.actor.id, ...blocked, ...(event.skip ?? [])].map((id) => id.toHexString()));
    const name = event.actor.name ?? actor?.name ?? "Someone";
    const told: ObjectId[] = [];
    const ids = people.map((p) => p._id);
    for (const userId of event.post ? await audienceOf(db, event.post, ids) : ids) {
      if (left.has(userId.toHexString())) continue;
      await save(db, {
        _id: new ObjectId(),
        userId,
        type: "post.mention",
        actorId: event.actor.id,
        title: "You were mentioned",
        body: `${name}: ${clip(event.text)}`,
        link: { screen: "post", id: event.postId.toHexString() },
        readAt: null,
        createdAt: new Date(),
      });
      told.push(userId);
    }
    return told;
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "post.mention" }, "Notification not saved");
    return [];
  }
}

/**
 * Tells the author's followers about a new post, on their phones only: it would bury the notifications screen for anyone with
 * many followers. Newest followers first, up to `FOLLOWER_PUSH_LIMIT`; never anyone blocked either way or in `skip`, and only
 * the community's members when the post is members-only. Logged, never thrown.
 */
export async function notifyFollowersOfPost(
  db: Database,
  log: FastifyBaseLogger,
  event: { authorId: ObjectId; businessId?: ObjectId | null; postId: ObjectId; post?: Audience; text: string; hasPhotos: boolean; skip?: ObjectId[] },
): Promise<void> {
  try {
    const [followers, blocked, author, business] = await Promise.all([
      db.follows
        .find({ followeeId: event.authorId }, { projection: { followerId: 1 } })
        .sort({ createdAt: -1, _id: -1 })
        .limit(FOLLOWER_PUSH_LIMIT)
        .toArray(),
      blockedAround(db, event.authorId),
      db.users.findOne({ _id: event.authorId }, { projection: { name: 1 } }),
      event.businessId ? db.businesses.findOne({ _id: event.businessId }, { projection: { name: 1 } }) : null,
    ]);
    const left = new Set([...blocked, ...(event.skip ?? [])].map((id) => id.toHexString()));
    const followerIds = followers.map((f) => f.followerId).filter((id) => !left.has(id.toHexString()));
    const to = event.post ? await audienceOf(db, event.post, followerIds) : followerIds;
    await pushTo(to, {
      title: `${business?.name ?? author?.name ?? "Someone you follow"} posted`,
      body: event.text ? clip(event.text, 120) : event.hasPhotos ? "Shared a photo." : "Shared a post.",
      data: { screen: "post", id: event.postId.toHexString() },
      about: "offers",
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "post.published" }, "Followers not told about a post");
  }
}

/**
 * Tells a community's members about an announcement, on their notifications screen and phones: newest members first, up to
 * `ANNOUNCEMENT_LIMIT`, never its author or the admin who marked it, nor anyone blocked either way with its author. Answers
 * who was told. Logged, never thrown: the announcement is already saved.
 */
export async function notifyAnnouncement(
  db: Database,
  log: FastifyBaseLogger,
  event: { actor: ObjectId; authorId: ObjectId; postId: ObjectId; communityId: ObjectId; communityName: string; text: string; hasPhotos: boolean },
): Promise<ObjectId[]> {
  try {
    const [members, blocked] = await Promise.all([
      db.communityMembers
        .find({ communityId: event.communityId }, { projection: { userId: 1 } })
        .sort({ joinedAt: -1, _id: -1 })
        .limit(ANNOUNCEMENT_LIMIT)
        .toArray(),
      blockedAround(db, event.authorId),
    ]);
    const left = new Set([event.actor, event.authorId, ...blocked].map((id) => id.toHexString()));
    const to = members.map((m) => m.userId).filter((id) => !left.has(id.toHexString()));
    const title = `Announcement in ${clip(event.communityName, 40)}`;
    const body = event.text ? clip(event.text, 140) : event.hasPhotos ? "Shared a photo." : "Shared a post.";
    const link = { screen: "post" as const, id: event.postId.toHexString() };
    for (let i = 0; i < to.length; i += ANNOUNCEMENT_BATCH) {
      const batch = to.slice(i, i + ANNOUNCEMENT_BATCH);
      const now = new Date();
      const docs: NotificationDoc[] = batch.map((userId) => ({
        _id: new ObjectId(),
        userId,
        type: "community.announcement",
        actorId: event.actor,
        title,
        body,
        link,
        readAt: null,
        createdAt: now,
      }));
      await db.notifications.insertMany(docs);
      void pushTo(batch, { title, body, data: { screen: link.screen, id: link.id }, about: "community" });
    }
    return to;
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "community.announcement" }, "Members not told about an announcement");
    return [];
  }
}

/**
 * Tells the people who reported a post that the Ruxstar team decided it: taken down, or kept up. One each. Logged, never
 * thrown: the decision is already saved.
 */
export async function notifyReportResolved(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId[]; moderator: ObjectId; postId: ObjectId; outcome: "kept" | "removed" },
): Promise<void> {
  const [title, body] =
    event.outcome === "removed"
      ? ["Thanks for your report", "We reviewed the post you reported and took it down."]
      : ["We reviewed your report", "We looked at the post you reported and it stays up. It doesn't break our rules."];
  for (const userId of new Map(event.to.map((id) => [id.toHexString(), id])).values()) {
    try {
      await save(db, {
        _id: new ObjectId(),
        userId,
        type: "report.resolved",
        actorId: event.moderator,
        title,
        body,
        link: { screen: "post", id: event.postId.toHexString() },
        readAt: null,
        createdAt: new Date(),
      });
    } catch (err) {
      log.warn({ err: (err as Error).message, type: "report.resolved" }, "Notification not saved");
    }
  }
}
