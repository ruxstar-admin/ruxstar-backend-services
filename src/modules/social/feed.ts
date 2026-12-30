import type { ObjectId, WithId } from "mongodb";
import type { BusinessModule, Database, PostDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { DEFAULT_LIMIT, MAX_LIMIT, findPage } from "../../platform/pagination.js";

/** For you ranks the last week's posts; older ones follow, newest first. */
const WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAX_RANKED = 300;
const FOLLOWED_BOOST = 2;
const HOUR_MS = 60 * 60_000;

/** How much each thing counts in For you. Changing one changes the order. */
export const WEIGHTS = {
  followed: FOLLOWED_BOOST,
  /** About something you picked as an interest. */
  interest: 1.6,
  /** A new creator's post in its first two days, so people without followers get seen too. */
  newCreator: 3,
  /** Someone whose post you said you're not interested in. */
  lessOf: 0.3,
};
/** New here for this long, and a post counts as fresh for this long. */
const NEW_CREATOR_MS = 30 * 24 * HOUR_MS;
const FRESH_MS = 48 * HOUR_MS;

export interface Taste {
  interest?: boolean;
  newCreator?: boolean;
  lessOf?: boolean;
}

/**
 * Likes and comments, newer posts first: (1 + likes + 2 × comments) / (hours old + 2)^1.5, doubled for
 * people you follow, and raised or lowered by `Taste`. The same ranking every time for the same moment, so a page never repeats or skips.
 */
export function score(post: Pick<PostDoc, "counts" | "createdAt">, at: number, followed: boolean, taste: Taste = {}, weights: typeof WEIGHTS = WEIGHTS): number {
  const hours = Math.max(0, at - post.createdAt.getTime()) / 3_600_000;
  const engagement = 1 + Math.max(0, post.counts.likes) + 2 * Math.max(0, post.counts.comments);
  const boost =
    (followed ? weights.followed : 1) * (taste.interest ? weights.interest : 1) * (taste.newCreator && hours * HOUR_MS <= FRESH_MS ? weights.newCreator : 1) * (taste.lessOf ? weights.lessOf : 1);
  return (engagement / Math.pow(hours + 2, 1.5)) * boost;
}

/** What someone said they aren't interested in: those posts, and who wrote them. `before` keeps later pages in step with the first. */
export async function dismissed(db: Database, userId: ObjectId, before: Date): Promise<{ posts: ObjectId[]; authors: Set<string> }> {
  const hides = await db.postReactions
    .find({ userId, kind: "hide", createdAt: { $lte: before } }, { projection: { postId: 1 } })
    .sort({ createdAt: -1, _id: -1 })
    .limit(MAX_RANKED)
    .toArray();
  if (!hides.length) return { posts: [], authors: new Set() };
  const posts = hides.map((h) => h.postId);
  const authors = await db.posts.distinct("authorId", { _id: { $in: posts } });
  return { posts, authors: new Set(authors.map((a) => a.toHexString())) };
}

/** Which of these posts match someone's interests, and which are by people new to Ruxstar. */
async function tasteOf(db: Database, posts: WithId<PostDoc>[], interests: BusinessModule[], at: number) {
  const businessIds = interests.length ? posts.flatMap((p) => p.businessId ?? []) : [];
  const [shops, fresh] = await Promise.all([
    businessIds.length ? db.businesses.find({ _id: { $in: businessIds }, module: { $in: interests } }, { projection: { _id: 1 } }).toArray() : [],
    posts.length
      ? db.users.find({ _id: { $in: posts.map((p) => p.authorId) }, createdAt: { $gt: new Date(at - NEW_CREATOR_MS) } }, { projection: { _id: 1 } }).toArray()
      : [],
  ]);
  const matching = new Set(shops.map((s) => s._id.toHexString()));
  const newcomers = new Set(fresh.map((u) => u._id.toHexString()));
  return (post: PostDoc): Taste => ({
    interest: (!!post.businessId && matching.has(post.businessId.toHexString())) || (!!post.eventId && interests.includes("events")),
    newCreator: newcomers.has(post.authorId.toHexString()),
  });
}

/** `a` is the moment the first page was ranked at. Ranked pages carry `o`, the offset; older pages carry `b`, where they start. */
interface ForYouCursor {
  a: number;
  o?: number;
  b?: number;
  c?: string;
}

const encode = (cursor: ForYouCursor) => Buffer.from(JSON.stringify(cursor)).toString("base64url");

function decode(cursor: string | undefined): ForYouCursor | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as ForYouCursor;
    const number = (n: unknown) => n === undefined || (typeof n === "number" && Number.isFinite(n) && n >= 0);
    if (!value.a || !number(value.a) || !number(value.o) || !number(value.b) || (value.c !== undefined && typeof value.c !== "string")) throw new Error();
    return value;
  } catch {
    throw new AppError("VALIDATION_FAILED", undefined, [{ path: "querystring/cursor", message: "Invalid cursor" }]);
  }
}

export async function forYouPage(
  db: Database,
  options: { hidden: ObjectId[]; followed: Set<string>; communities?: ObjectId[]; viewer?: ObjectId; interests?: BusinessModule[]; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ items: WithId<PostDoc>[]; nextCursor: string | null }> {
  const limit = Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const cursor = decode(options.cursor);
  const at = cursor?.a ?? Date.now();
  const gone = options.viewer ? await dismissed(db, options.viewer, new Date(at)) : { posts: [], authors: new Set<string>() };
  // Posts made in a community show in the feeds of its members, and on its page for everyone else.
  const visible = { communityId: options.communities?.length ? { $in: [null, ...options.communities] } : null, ...(options.hidden.length ? { authorId: { $nin: options.hidden } } : {}), ...(gone.posts.length ? { _id: { $nin: gone.posts } } : {}) };

  if (cursor?.b === undefined) {
    const ranked = await db.posts
      .find({ status: "live", createdAt: { $gt: new Date(at - WINDOW_MS), $lte: new Date(at) }, ...visible })
      .sort({ createdAt: -1, _id: -1 })
      .limit(MAX_RANKED)
      .toArray();
    const taste = await tasteOf(db, ranked, options.interests ?? [], at);
    const order = ranked
      .map((post) => {
        const author = post.authorId.toHexString();
        return { post, score: score(post, at, options.followed.has(author), { ...taste(post), lessOf: gone.authors.has(author) }) };
      })
      .sort((x, y) => y.score - x.score || (y.post._id.toHexString() > x.post._id.toHexString() ? 1 : -1));
    const offset = cursor?.o ?? 0;
    const items = order.slice(offset, offset + limit).map((r) => r.post);
    if (offset + limit < order.length) return { items, nextCursor: encode({ a: at, o: offset + limit }) };
    // Older posts start where the ranked ones stop: the week's edge, or just before the oldest ranked post when there were too many.
    const edge = ranked.length === MAX_RANKED ? ranked.at(-1)!.createdAt.getTime() - 1 : at - WINDOW_MS;
    const older = await db.posts.findOne({ status: "live", createdAt: { $lte: new Date(edge) }, ...visible }, { projection: { _id: 1 } });
    return { items, nextCursor: older ? encode({ a: at, b: edge }) : null };
  }

  const page = await findPage(db.posts, {
    filter: { status: "live", createdAt: { $lte: new Date(cursor.b) }, ...visible },
    sortField: "createdAt",
    cursor: cursor.c,
    limit,
  });
  return { items: page.items, nextCursor: page.nextCursor ? encode({ a: at, b: cursor.b, c: page.nextCursor }) : null };
}
