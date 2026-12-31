import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyReply, FastifyRequest } from "fastify";
import { MongoServerError, ObjectId, type WithId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase, type AuthContext } from "../../platform/context.js";
import type { BusinessDoc, CommunityDoc, Database, PostCommentDoc, PostDoc, PostMediaDoc, PostPhoto } from "../../platform/db.js";
import { stamp } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { findPage } from "../../platform/pagination.js";
import { notifyPostEvent } from "../notifications/notify.js";
import { notifyAnnouncement, notifyFollowersOfPost, notifyMentions } from "../notifications/notify-posts.js";
import { teamAccess } from "../team/team.js";
import {
  CommentCreate,
  CommentPatch,
  CommentList,
  CommentResult,
  Done,
  Reported,
  reportReference,
  FeedQuery,
  IdParams,
  LikeState,
  Page,
  PostBusiness,
  PostCreate,
  PostList,
  PostPatch,
  PostResult,
  ReportBody,
  SaveState,
  HideState,
  INTERESTS,
  Interests,
  InterestsBody,
  UploadResult,
  UserParams,
  UserPostsQuery,
  type Comment,
  type Post,
} from "./contracts.js";
import ambassadors from "./ambassadors.js";
import certificates from "./certificates.js";
import chats from "./chats.js";
import { hiddenFrom } from "../events/rules.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { dismissed, forYouPage } from "./feed.js";
import people from "./people.js";
import { POST_PHOTO_MAX_BYTES, toPostPhoto } from "./photos.js";
import { assertNotBlocked, blockBetween, blockedAround } from "./relations.js";
import { AUTHOR_PROJECTION, authorsOf, authorView, signedInIfPossible, type AuthorFields } from "./shared.js";
import clubBudgets from "./club-budgets.js";
import clubs from "./clubs.js";
import communities, { assertCanPost, isCommunityAdmin } from "./communities.js";
import { CommunityParams } from "./community-contracts.js";
import communityEvents from "./community-events.js";
import institutions from "./institutions.js";
import passport from "./passport.js";
import passportShares from "./passport-shares.js";
import { tagFor, taggedOffers } from "./offers.js";
import { canSeePost, hiddenPostIds } from "./post-access.js";
import postStats from "./post-stats.js";
import { clearPost, keysOf } from "./takedown.js";
import welcomeKits from "./welcome-kits.js";

type Security = Record<string, string[]>[];
const security: Security = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Security = [{}, { bearer: [] }, { cookie: [] }];
const limit = (perMinutes: number, max: number) => ({ rateLimit: { max, timeWindow: perMinutes * 60_000 } });
/** Uploaded photos that never made it into a post are deleted after a day. */
const STALE_UPLOAD_MS = 24 * 60 * 60_000;

const photoView = ({ url, width, height, smaller }: PostPhoto) => ({
  url,
  width,
  height,
  smaller: (smaller ?? []).map((s) => ({ url: s.url, width: s.width, height: s.height })),
});
/** One empty line in a row at most, no spaces at line ends. */
const tidy = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** The businesses business posts are for, and whether each is a print shop customers can order from now. */
const businessesOf = (db: Database, posts: WithId<PostDoc>[]) =>
  businessViews(
    db,
    posts.flatMap((p) => (p.kind === "business" && p.businessId ? [p.businessId] : [])),
  );

async function businessViews(db: Database, ids: ObjectId[]) {
  if (ids.length === 0) return new Map<string, NonNullable<Post["business"]>>();
  const [businesses, pod] = await Promise.all([
    db.businesses.find({ _id: { $in: ids } }, { projection: { name: 1, module: 1, status: 1, suspension: 1 } }).toArray(),
    db.moduleSettings.findOne({ module: "pod" }, { projection: { live: 1 } }),
  ]);
  const listings = await listingsOf(
    db,
    businesses.filter((b) => b.status === "live" && !b.suspension),
  );
  return new Map(
    businesses.map((b) => [
      b._id.toHexString(),
      {
        id: b._id.toHexString(),
        name: b.name,
        module: b.module,
        orderable: b.module === "pod" && b.status === "live" && !b.suspension && !!pod?.live,
        listing: listings.get(b._id.toHexString()) ?? null,
      },
    ]),
  );
}

/** The one public page of each open business, by business id. Shops, groceries and print shops open by their own id; an events business has none. */
async function listingsOf(db: Database, open: Pick<WithId<BusinessDoc>, "_id" | "module">[]) {
  const pages = new Map<string, string>();
  const modules = [...new Set(open.map((b) => b.module))];
  await Promise.all(
    modules.map(async (module) => {
      if (module === "events" || !(await isModuleLive(db, module))) return;
      const ids = open.filter((b) => b.module === module).map((b) => b._id);
      if (module === "pod" || module === "shop" || module === "grocery") {
        for (const id of ids) pages.set(id.toHexString(), id.toHexString());
        return;
      }
      const live = { businessId: { $in: ids }, status: "live" as const };
      const only = { projection: { businessId: 1 } };
      const rows: { _id: ObjectId; businessId: ObjectId }[] = await (module === "coaching"
        ? db.coachingCourses.find(live, only)
        : module === "stays"
          ? db.staysProperties.find(live, only)
          : module === "turf"
            ? db.turfGrounds.find(live, only)
            : module === "gigs"
              ? db.gigs.find(live, only)
              : module === "halls"
                ? db.hallVenues.find(live, only)
                : module === "gym"
                  ? db.gyms.find(live, only)
                  : db.apptPlaces.find(live, only)
      ).toArray();
      for (const id of ids) {
        const mine = rows.filter((r) => r.businessId.equals(id));
        if (mine.length === 1) pages.set(id.toHexString(), mine[0]!._id.toHexString());
      }
    }),
  );
  return pages;
}

/** The live communities someone is in now, whose posts show in their feed. */
async function myCommunities(db: Database, userId: ObjectId): Promise<ObjectId[]> {
  const mine = await db.communityMembers.find({ userId }, { projection: { communityId: 1 } }).toArray();
  if (!mine.length) return [];
  return (await db.communities.find({ _id: { $in: mine.map((m) => m.communityId) }, status: "live" }, { projection: { _id: 1 } }).toArray()).map((c) => c._id);
}

/** The names of the communities posts were made in, and the events they are about as `me` may see them. */
async function linksOf(db: Database, posts: WithId<PostDoc>[], me: ObjectId | null) {
  const communityIds = posts.flatMap((p) => (p.communityId ? [p.communityId] : []));
  const eventIds = posts.flatMap((p) => (p.eventId ? [p.eventId] : []));
  const [communities, events] = await Promise.all([
    communityIds.length ? db.communities.find({ _id: { $in: communityIds } }, { projection: { name: 1 } }).toArray() : [],
    eventIds.length ? db.events.find({ _id: { $in: eventIds }, status: { $ne: "draft" } }).toArray() : [],
  ]);
  const shops = events.flatMap((e) => (e.businessId ? [e.businessId] : []));
  const [hidden, held, moduleOn] = events.length
    ? await Promise.all([
        hiddenFrom(db, events, me),
        shops.length ? db.businesses.find({ _id: { $in: shops }, suspension: { $exists: true } }, { projection: { _id: 1 } }).toArray() : [],
        isModuleLive(db, "events"),
      ])
    : [new Set<string>(), [], false];
  const now = Date.now();
  return {
    community: new Map(communities.map((c) => [c._id.toHexString(), { id: c._id.toHexString(), name: c.name }])),
    event: new Map(
      events
        .filter((e) => moduleOn && !hidden.has(e._id.toHexString()) && !held.some((b) => e.businessId?.equals(b._id)))
        .map((e) => [
          e._id.toHexString(),
          {
            id: e._id.toHexString(),
            title: e.title,
            startsAt: e.startsAt.toISOString(),
            status: e.status === "cancelled" ? ("cancelled" as const) : e.endsAt.getTime() <= now ? ("ended" as const) : e.tiers.every((t) => t.left <= 0) ? ("sold_out" as const) : ("open" as const),
          },
        ]),
    ),
  };
}

/** Three reads for a whole page, whatever its size: the authors, your likes and saves, and linked businesses. Posts by deleted accounts drop out. */
async function present(db: Database, posts: WithId<PostDoc>[], me: ObjectId | null): Promise<Post[]> {
  if (posts.length === 0) return [];
  const [authors, reactions, businesses, links, offers] = await Promise.all([
    authorsOf(db, posts.map((p) => p.authorId)),
    me
      ? db.postReactions.find({ userId: me, postId: { $in: posts.map((p) => p._id) } }, { projection: { postId: 1, kind: 1 } }).toArray()
      : Promise.resolve([]),
    businessesOf(db, posts),
    linksOf(db, posts, me),
    taggedOffers(db, posts),
  ]);
  const mark = new Set(reactions.map((r) => `${r.postId.toHexString()}:${r.kind}`));
  return posts.flatMap((post) => {
    const author = authors.get(post.authorId.toHexString());
    if (!author) return [];
    const id = post._id.toHexString();
    return [
      {
        id,
        author,
        kind: post.kind,
        business: post.kind === "business" && post.businessId ? (businesses.get(post.businessId.toHexString()) ?? null) : null,
        text: post.text,
        media: post.media.map(photoView),
        counts: { likes: post.counts.likes, comments: post.counts.comments },
        createdAt: post.createdAt.toISOString(),
        editedAt: post.editedAt?.toISOString() ?? null,
        likedByMe: mark.has(`${id}:like`),
        savedByMe: mark.has(`${id}:save`),
        mine: !!me && post.authorId.equals(me),
        communityId: post.communityId?.toHexString() ?? null,
        visibility: post.visibility ?? "public",
        announcement: post.announcement ?? false,
        community: post.communityId ? (links.community.get(post.communityId.toHexString()) ?? null) : null,
        event: post.eventId ? (links.event.get(post.eventId.toHexString()) ?? null) : null,
        offer: offers.get(id) ?? null,
      },
    ];
  });
}

async function presentComments(db: Database, comments: WithId<PostCommentDoc>[], me: ObjectId | null): Promise<Comment[]> {
  const authors = await authorsOf(db, comments.map((c) => c.authorId));
  return comments.flatMap((comment) => {
    const author = authors.get(comment.authorId.toHexString());
    if (!author) return [];
    return [
      {
        id: comment._id.toHexString(),
        author,
        text: comment.text,
        createdAt: comment.createdAt.toISOString(),
        editedAt: comment.editedAt?.toISOString() ?? null,
        mine: !!me && comment.authorId.equals(me),
      },
    ];
  });
}

const removed = () => new AppError("NOT_FOUND", "This post was removed.");

async function livePost(db: Database, id: string) {
  const post = await db.posts.findOne({ _id: new ObjectId(id), status: "live" });
  if (!post) throw removed();
  return post;
}

/** A live post the person can see: a members-only one only while they are a member of its community. */
async function visiblePost(db: Database, id: string, me: ObjectId | null) {
  const post = await livePost(db, id);
  if (!(await canSeePost(db, post, me))) throw new AppError("NOT_FOUND", "This post isn't available.");
  return post;
}

const outsideCommunity = (field: "visibility" | "announcement") =>
  new AppError("VALIDATION_FAILED", field === "visibility" ? "Only posts in a community can be for its members only." : "Only posts in a community can be announcements.", [
    { path: `body/${field}`, message: "Not in a community" },
  ]);

const isDuplicate = (err: unknown) => err instanceof MongoServerError && err.code === 11000;

const stillDraft = (name: string) =>
  new AppError("VALIDATION_FAILED", `${name} is still a draft. Finish its setup and publish it before you post for it.`, [{ path: "body/businessId", message: "Still a draft" }]);

/**
 * The business a business post is for, and who it's posted as: the vendor's pick or their only business, or a business whose
 * team the person posts for (with "Post as the business"), posted as its owner so it sits with the owner's other business posts.
 */
async function businessFor(db: Database, auth: AuthContext, picked: string | null | undefined): Promise<{ businessId: ObjectId; authorId: ObjectId } | null> {
  const notYours = () => new AppError("VALIDATION_FAILED", "Pick one of your businesses.", [{ path: "body/businessId", message: "Not your business" }]);
  if (picked) {
    const business = await db.businesses.findOne({ _id: new ObjectId(picked) }, { projection: { _id: 1, ownerId: 1, name: 1, status: 1 } });
    if (!business) throw notYours();
    if (business.ownerId.equals(auth.userId)) {
      if (!auth.roles.vendor) throw new AppError("FORBIDDEN", "Only vendors can post as a business.");
      if (business.status === "draft") throw stillDraft(business.name);
      return { businessId: business._id, authorId: auth.userId };
    }
    await teamAccess(db, auth, { businessId: business._id }, "posts.create").catch((err: unknown) => {
      throw err instanceof AppError && err.code === "NOT_FOUND" ? notYours() : err;
    });
    if (business.status === "draft") throw stillDraft(business.name);
    return { businessId: business._id, authorId: business.ownerId };
  }
  if (!auth.roles.vendor) throw new AppError("FORBIDDEN", "Only vendors can post as a business.");
  const mine = await db.businesses.find({ ownerId: auth.userId }, { projection: { _id: 1, name: 1, status: 1 } }).limit(2).toArray();
  if (mine.length > 1) throw new AppError("VALIDATION_FAILED", "Pick which business this post is for.", [{ path: "body/businessId", message: "Required" }]);
  if (mine[0]?.status === "draft") throw stillDraft(mine[0].name);
  return mine[0] ? { businessId: mine[0]._id, authorId: auth.userId } : null;
}

const social: FastifyPluginAsyncTypebox = async (app) => {
  app.addContentTypeParser(/^image\//, { parseAs: "buffer", bodyLimit: POST_PHOTO_MAX_BYTES }, (_request, body, done) => done(null, body));
  await app.register(people);
  await app.register(postStats);
  await app.register(chats);
  await app.register(communities);
  await app.register(clubs);
  await app.register(clubBudgets);
  await app.register(communityEvents);
  await app.register(institutions);
  await app.register(ambassadors);
  await app.register(welcomeKits);
  await app.register(certificates);
  await app.register(passport);
  await app.register(passportShares);
  const me = (request: FastifyRequest) => request.auth?.userId ?? null;
  // A cached anonymous answer must not be reused once someone signs in: it would show "not liked".
  const publicCache = (request: FastifyRequest, reply: FastifyReply) => {
    const vary = reply.getHeader("vary");
    reply.header("vary", [vary, "Cookie, Authorization"].filter(Boolean).join(", "));
    reply.header("cache-control", request.auth ? "private, no-store" : "public, max-age=30");
  };

  app.get(
    "/feed",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The feed: For you, or Following",
        description:
          "`for_you` (the default) is the last week's posts ranked by likes and comments, newer first, with people you follow, your interests and new creators boosted; older posts follow, newest first. " +
          "`following` is posts by people you follow, and yours, newest first. Both include the posts of communities you are a member of (`community` names it), " +
          "and leave out anyone you blocked or who blocked you, and posts you said you're not interested in.",
        querystring: FeedQuery,
        response: { 200: PostList, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      const { tab = "for_you", cursor, limit } = request.query;
      const [hidden, communities, follows, user, gone] = await Promise.all([
        blockedAround(db, userId),
        myCommunities(db, userId),
        db.follows.find({ followerId: userId }, { projection: { followeeId: 1 } }).toArray(),
        db.users.findOne({ _id: userId }, { projection: { interests: 1 } }),
        tab === "following" ? dismissed(db, userId, new Date()) : null,
      ]);
      const followed = follows.map((f) => f.followeeId);
      const { items, nextCursor } =
        tab === "following"
          ? await findPage(db.posts, { filter: {
                status: "live",
                ...(gone?.posts.length ? { _id: { $nin: gone.posts } } : {}),
                $or: [
                  { communityId: null, authorId: { $in: [userId, ...followed] } },
                  ...(communities.length ? [{ communityId: { $in: communities }, authorId: { $nin: hidden } }] : []),
                ],
              }, sortField: "createdAt", cursor, limit })
          : await forYouPage(db, { hidden, communities, viewer: userId, interests: user?.interests ?? [], followed: new Set(followed.map((id) => id.toHexString())), cursor, limit });
      return page(request, await present(db, items, userId), nextCursor);
    },
  );

  /** A community's posts newest first, members-only ones for its members only, without anyone blocked either way. */
  async function communityPosts(request: FastifyRequest, only: { announcement?: true }) {
    const db = requireDatabase(app.db);
    const viewer = me(request);
    // `params` and `query` are checked by CommunityParams and Page in the route schemas.
    const params = request.params as { id: string };
    const query = request.query as { cursor?: string; limit?: number };
    const community = await db.communities.findOne({ _id: new ObjectId(params.id), status: "live" }, { projection: { _id: 1 } });
    if (!community) throw new AppError("NOT_FOUND", "That community isn't here any more.");
    const [hidden, member] = await Promise.all([
      viewer ? blockedAround(db, viewer) : [],
      viewer ? db.communityMembers.findOne({ communityId: community._id, userId: viewer }, { projection: { _id: 1 } }) : null,
    ]);
    const { items, nextCursor } = await findPage(db.posts, {
      filter: {
        communityId: community._id,
        status: "live",
        ...only,
        ...(member ? {} : { visibility: { $ne: "members" as const } }),
        ...(hidden.length ? { authorId: { $nin: hidden } } : {}),
      },
      sortField: "createdAt",
      cursor: query.cursor,
      limit: query.limit,
    });
    return page(request, await present(db, items, viewer), nextCursor);
  }

  app.get(
    "/communities/:id/posts",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A community's posts, newest first. Anyone can read them, except members-only ones.",
        description: "Members-only posts are listed for its current members only; people waiting to join a college community aren't members yet.",
        params: CommunityParams,
        querystring: Page,
        response: { 200: PostList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => communityPosts(request, {}),
  );

  app.get(
    "/communities/:id/announcements",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A community's announcements, newest first",
        description: "Its posts its admins marked as announcements; members-only ones for its current members only, like its posts.",
        params: CommunityParams,
        querystring: Page,
        response: { 200: PostList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request) => communityPosts(request, { announcement: true }),
  );

  app.get(
    "/users/:ref/posts",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "Someone's posts on one profile tab, newest first",
        description: "No sign-in needed. `kind` is personal (the default) or business; only vendors have business posts. `business` keeps one business's posts.",
        params: UserParams,
        querystring: UserPostsQuery,
        response: { 200: PostList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const ref = request.params.ref.toLowerCase();
      const byId = /^[0-9a-f]{24}$/.test(ref) ? new ObjectId(ref) : null;
      const postsOf = (authorId: ObjectId) =>
        findPage(db.posts, {
          filter: { authorId, kind: request.query.kind ?? "personal", status: "live", communityId: null, ...(request.query.business ? { businessId: new ObjectId(request.query.business) } : {}) },
          sortField: "createdAt",
          cursor: request.query.cursor,
          limit: request.query.limit,
        });
      const findUser = db.users.findOne(
        { ...(byId ? { _id: byId } : { username: ref }), status: { $ne: "deleted" } },
        { projection: { _id: 1, username: 1 } },
      );
      // By id, the posts are read alongside the profile; by username, they need its id first.
      const [user, early] = await Promise.all([findUser, byId ? postsOf(byId) : null]);
      if (!user?.username) throw new AppError("NOT_FOUND", "No one has that username.");
      const block = await blockBetween(db, me(request), user._id);
      if (block === "theirs") throw new AppError("NOT_FOUND", "No one has that username.");
      publicCache(request, reply);
      if (block === "mine") return page(request, [], null);
      const { items, nextCursor } = early ?? (await postsOf(user._id));
      return page(request, await present(db, items, me(request)), nextCursor);
    },
  );

  app.get(
    "/users/:ref/businesses",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "Someone's businesses that are open to customers, the oldest first",
        description: "No sign-in needed. For the Business tab of a profile: what each sells is at GET /businesses/{id}/offers.",
        params: UserParams,
        response: { 200: Envelope(Strict({ items: Type.Array(PostBusiness) })), ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const ref = request.params.ref.toLowerCase();
      const user = await db.users.findOne(
        { ...(/^[0-9a-f]{24}$/.test(ref) ? { _id: new ObjectId(ref) } : { username: ref }), status: { $ne: "deleted" } },
        { projection: { _id: 1, username: 1 } },
      );
      if (!user?.username) throw new AppError("NOT_FOUND", "No one has that username.");
      const block = await blockBetween(db, me(request), user._id);
      if (block === "theirs") throw new AppError("NOT_FOUND", "No one has that username.");
      publicCache(request, reply);
      if (block === "mine") return ok(request, { items: [] });
      const shops = await db.businesses
        .find({ ownerId: user._id, status: "live", suspension: { $exists: false } }, { projection: { module: 1 } })
        .sort({ createdAt: 1 })
        .toArray();
      const on = await Promise.all(shops.map((s) => isModuleLive(db, s.module)));
      const views = await businessViews(db, shops.filter((_, i) => on[i]).map((s) => s._id));
      return ok(request, { items: shops.flatMap((s) => views.get(s._id.toHexString()) ?? []) });
    },
  );

  app.get(
    "/saved",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Posts you saved, most recently saved first",
        querystring: Page,
        response: { 200: PostList, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const { items, nextCursor } = await findPage(db.postReactions, {
        filter: { userId: request.auth!.userId, kind: "save" },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      const hidden = await blockedAround(db, request.auth!.userId);
      const posts = await db.posts
        .find({ _id: { $in: items.map((r) => r.postId) }, status: "live", ...(hidden.length ? { authorId: { $nin: hidden } } : {}) })
        .toArray();
      const unseen = await hiddenPostIds(db, posts, request.auth!.userId);
      const byId = new Map(posts.filter((p) => !unseen.has(p._id.toHexString())).map((p) => [p._id.toHexString(), p]));
      const ordered = items.flatMap((r) => byId.get(r.postId.toHexString()) ?? []);
      return page(request, await present(db, ordered, me(request)), nextCursor);
    },
  );

  app.get(
    "/posts/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "One post",
        description:
          "No sign-in needed. Removed posts, posts by deleted accounts, and members-only posts for anyone not a member of their community now answer NOT_FOUND.",
        params: IdParams,
        response: { 200: PostResult, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const found = await visiblePost(db, request.params.id, me(request));
      if (await blockBetween(db, me(request), found.authorId)) throw new AppError("NOT_FOUND", "This post isn't available.");
      const [post] = await present(db, [found], me(request));
      if (!post) throw removed();
      publicCache(request, reply);
      return ok(request, post);
    },
  );

  app.post(
    "/media",
    {
      preHandler: requireAuth,
      config: limit(60, 60),
      schema: {
        tags: ["social"],
        summary: "Upload one photo for a post you are about to make",
        description:
          "Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. It is saved as WebP, at most " +
          "1440 pixels on its long side, without its metadata, with copies 320 and 640 pixels wide in `smaller`. " +
          "Pass the returned id in `mediaIds` when creating the post. " +
          "Photos not used in a post within a day are deleted.",
        response: { 201: UploadResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      if (!Buffer.isBuffer(request.body) || request.body.length === 0) throw new AppError("PHOTO_INVALID");
      const { full, smaller } = await toPostPhoto(request.body);
      const base = `post-media/${app.config.env}/${userId.toHexString()}/${randomUUID()}`;
      const save = async (file: typeof full, suffix: string) => {
        const key = `${base}${suffix}.webp`;
        return { key, url: await app.media.save(key, file.data), width: file.width, height: file.height };
      };
      const [saved, ...copies] = await Promise.all([save(full, ""), ...smaller.map((file) => save(file, `-${file.width}w`))]);
      const photo: PostPhoto = { ...saved!, smaller: copies };
      const _id = new ObjectId();
      await db.postMedia.insertOne({ _id, userId, postId: null, ...photo, createdAt: new Date() });
      void sweepStaleUploads(db, userId);
      return reply.status(201).send(ok(request, { id: _id.toHexString(), ...photoView(photo) }));
    },
  );

  async function sweepStaleUploads(db: Database, userId: ObjectId) {
    try {
      const stale = await db.postMedia
        .find({ userId, postId: null, createdAt: { $lt: new Date(Date.now() - STALE_UPLOAD_MS) } }, { projection: { key: 1, smaller: 1 } })
        .limit(20)
        .toArray();
      await Promise.all(stale.flatMap(keysOf).map((key) => app.media.remove(key)));
      if (stale.length) await db.postMedia.deleteMany({ _id: { $in: stale.map((m) => m._id) }, postId: null });
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, "Unused post photos not swept");
    }
  }

  app.post(
    "/posts",
    {
      preHandler: requireAuth,
      config: limit(60, 30),
      schema: {
        tags: ["social"],
        summary: "Make a post: text, up to 4 photos, or both",
        description:
          "Upload photos first with POST /media. `kind: business` is for vendors from the vendor portal, and for people on a business's " +
          'team with "Post as the business", from Work; theirs is posted as the owner. In a community, `visibility: members` keeps it ' +
          "for its current members, and its admins can post it as an announcement, which tells up to 5,000 of its newest members " +
          "(a community.announcement notification opening the post). Outside a community both are VALIDATION_FAILED.",
        body: PostCreate,
        response: { 201: PostResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const auth = request.auth!;
      const text = tidy(request.body.text);
      const mediaIds = (request.body.mediaIds ?? []).map((id) => new ObjectId(id));
      const kind = request.body.kind ?? "personal";
      if (!text && mediaIds.length === 0) {
        throw new AppError("VALIDATION_FAILED", "Write something or add a photo.", [{ path: "body/text", message: "Empty post" }]);
      }
      const as = kind === "business" ? await businessFor(db, auth, request.body.businessId) : null;
      const businessId = as?.businessId ?? null;
      const authorId = as?.authorId ?? auth.userId;
      const communityId = request.body.communityId ? new ObjectId(request.body.communityId) : null;
      const visibility = request.body.visibility ?? "public";
      const announcement = request.body.announcement ?? false;
      let community: WithId<CommunityDoc> | null = null;
      if (communityId) {
        if (kind !== "personal") {
          throw new AppError("VALIDATION_FAILED", "Business posts can't go to a community.", [{ path: "body/kind", message: "Business post" }]);
        }
        community = await assertCanPost(db, communityId, authorId);
        if (announcement && !(await isCommunityAdmin(db, communityId, authorId))) {
          throw new AppError("FORBIDDEN", "Only the community's admins can make announcements.");
        }
      } else if (visibility === "members") throw outsideCommunity("visibility");
      else if (announcement) throw outsideCommunity("announcement");
      const eventId = request.body.eventId ? new ObjectId(request.body.eventId) : null;
      if (eventId) {
        const event = await db.events.findOne({ _id: eventId, status: "live" }, { projection: { businessId: 1, community: 1, endsAt: 1 } });
        const same = businessId ? event?.businessId?.equals(businessId) : communityId ? event?.community?.id.equals(communityId) : false;
        if (!event || !same || event.endsAt.getTime() <= Date.now()) {
          throw new AppError("VALIDATION_FAILED", "Pick one of your own events that isn't over.", [{ path: "body/eventId", message: "Not an open event of this business or community" }]);
        }
      }

      const tag = request.body.tag ? await tagFor(db, businessId, request.body.tag) : null;

      const postId = new ObjectId();
      let media: WithId<PostMediaDoc>[] = [];
      if (mediaIds.length) {
        // A photo's files never change once uploaded, so they are read while the claim decides who gets it.
        const [claimed, found] = await Promise.all([
          db.postMedia.updateMany({ _id: { $in: mediaIds }, userId: auth.userId, postId: null }, { $set: { postId } }),
          db.postMedia.find({ _id: { $in: mediaIds }, userId: auth.userId }).toArray(),
        ]);
        if (claimed.modifiedCount !== mediaIds.length) {
          await db.postMedia.updateMany({ postId }, { $set: { postId: null } });
          throw new AppError("VALIDATION_FAILED", "Some photos are no longer available. Add them again.", [
            { path: "body/mediaIds", message: "Unknown or used photo" },
          ]);
        }
        media = found;
      }
      const byId = new Map(media.map((m) => [m._id.toHexString(), m]));
      const now = new Date();
      const doc: PostDoc = {
        _id: postId,
        authorId,
        kind,
        ...(businessId ? { businessId } : {}),
        ...(communityId ? { communityId, visibility } : {}),
        ...(eventId ? { eventId } : {}),
        ...(tag ? { tag } : {}),
        ...(announcement ? { announcement, announcedAt: now } : {}),
        text,
        media: mediaIds.map((id) => {
          const { key, url, width, height, smaller } = byId.get(id.toHexString())!;
          return { key, url, width, height, ...(smaller ? { smaller } : {}) };
        }),
        counts: { likes: 0, comments: 0 },
        status: "live",
        editedAt: null,
        ...stamp(now),
      };
      // The author's details are read while the post is saved; the count only moves once it is.
      const [, [post]] = await Promise.all([
        db.posts.insertOne(doc).then(() => db.users.updateOne({ _id: authorId }, { $inc: { "social.posts": 1 } })),
        present(db, [doc], auth.userId),
      ]);
      if (businessId && !authorId.equals(auth.userId)) {
        await writeAudit(db, {
          actor: actorOf(request),
          scope: { module: "social", businessId },
          action: "post.create",
          target: { type: "post", id: postId },
          ip: request.ip,
        });
      }
      // After the answer: people mentioned hear about it on their notifications screen, then the members of the community an
      // announcement is made in, and then the followers who were not already told.
      const hasPhotos = media.length > 0;
      void (async () => {
        const mentioned = await notifyMentions(db, app.log, { text, actor: { id: authorId }, postId, post: doc });
        const members =
          announcement && community
            ? await notifyAnnouncement(db, app.log, { actor: authorId, authorId, postId, communityId: community._id, communityName: community.name, text, hasPhotos })
            : [];
        await notifyFollowersOfPost(db, app.log, { authorId, businessId, postId, post: doc, text, hasPhotos, skip: [...mentioned, ...members] });
      })();
      return reply.status(201).send(ok(request, post!));
    },
  );

  app.patch(
    "/posts/:id",
    {
      preHandler: requireAuth,
      config: limit(10, 30),
      schema: {
        tags: ["social"],
        summary: "Change the text of your post",
        params: IdParams,
        body: PostPatch,
        response: { 200: PostResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      const post = await visiblePost(db, request.params.id, userId);
      if (!post.authorId.equals(userId)) throw new AppError("FORBIDDEN", "You can only edit your own posts.");
      const text = tidy(request.body.text);
      if (!text && post.media.length === 0) {
        throw new AppError("VALIDATION_FAILED", "Write something, or delete the post.", [{ path: "body/text", message: "Empty post" }]);
      }
      const { visibility } = request.body;
      if (visibility === "members" && !post.communityId) throw outsideCommunity("visibility");
      const now = new Date();
      const updated = await db.posts.findOneAndUpdate(
        { _id: post._id, status: "live" },
        { $set: { text, editedAt: now, updatedAt: now, ...(visibility && post.communityId ? { visibility } : {}) } },
        { returnDocument: "after" },
      );
      if (!updated) throw removed();
      const [view] = await present(db, [updated], userId);
      void notifyMentions(db, app.log, { text, before: post.text, actor: { id: post.authorId }, postId: post._id, post: updated });
      return ok(request, view!);
    },
  );

  app.delete(
    "/posts/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Delete your post, its photos, likes, saves and comments",
        description: "A community's admins can delete any post in their community.",
        params: IdParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      const post = await livePost(db, request.params.id);
      if (!post.authorId.equals(userId) && !(post.communityId && (await isCommunityAdmin(db, post.communityId, userId)))) {
        throw new AppError("FORBIDDEN", "You can only delete your own posts.");
      }
      const gone = await db.posts.findOneAndUpdate(
        { _id: post._id, status: "live" },
        { $set: { status: "deleted", media: [], updatedAt: new Date() } },
        { returnDocument: "before" },
      );
      if (!gone) throw removed();
      await clearPost(app, db, gone);
      return ok(request, { done: true as const });
    },
  );

  // `params` is checked by IdParams in the route schema.
  const react = (kind: "like" | "save", on: boolean) => async (request: FastifyRequest) => {
    const db = requireDatabase(app.db);
    const userId = request.auth!.userId;
    const id = (request.params as { id: string }).id;
    // Taking back a like or a save works on a post you can't see any more.
    const post = on ? await visiblePost(db, id, userId) : await livePost(db, id);
    if (on) await assertNotBlocked(db, userId, post.authorId);
    let changed = false;
    if (on) {
      try {
        await db.postReactions.insertOne({ postId: post._id, userId, kind, createdAt: new Date() });
        changed = true;
      } catch (err) {
        if (!isDuplicate(err)) throw err;
      }
    } else {
      changed = (await db.postReactions.deleteOne({ postId: post._id, userId, kind })).deletedCount === 1;
    }
    if (kind === "save") return ok(request, { savedByMe: on });

    let likes = post.counts.likes;
    if (changed) {
      const step = on ? 1 : -1;
      const [after] = await Promise.all([
        db.posts.findOneAndUpdate({ _id: post._id }, { $inc: { "counts.likes": step } }, { returnDocument: "after", projection: { counts: 1 } }),
        db.users.updateOne({ _id: post.authorId }, { $inc: { "social.engagements": step } }),
      ]);
      likes = after?.counts.likes ?? likes + step;
      if (on && (await canSeePost(db, post, post.authorId))) {
        void notifyPostEvent(db, app.log, { type: "post.like", to: post.authorId, actor: { id: userId }, postId: post._id });
      }
    }
    return ok(request, { likes, likedByMe: on });
  };

  for (const [kind, Result] of [["like", LikeState], ["save", SaveState]] as const) {
    const schema = (summary: string) => ({ tags: ["social"], summary, params: IdParams, response: { 200: Result, ...Errors }, security });
    app.put(`/posts/:id/${kind}`, { preHandler: requireAuth, config: limit(1, 120), schema: schema(kind === "like" ? "Like a post" : "Save a post") }, react(kind, true));
    app.delete(`/posts/:id/${kind}`, { preHandler: requireAuth, config: limit(1, 120), schema: schema(kind === "like" ? "Take back a like" : "Remove from saved") }, react(kind, false));
  }

  // `params` is checked by IdParams in the route schema.
  const hide = (on: boolean) => async (request: FastifyRequest) => {
    const db = requireDatabase(app.db);
    const userId = request.auth!.userId;
    const id = (request.params as { id: string }).id;
    const post = on ? await visiblePost(db, id, userId) : await livePost(db, id);
    if (on && post.authorId.equals(userId)) throw new AppError("FORBIDDEN", "This is your own post.");
    const what = { postId: post._id, userId, kind: "hide" as const };
    if (on) await db.postReactions.updateOne(what, { $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    else await db.postReactions.deleteOne(what);
    return ok(request, { notInterested: on });
  };
  const hideSchema = (summary: string) => ({
    tags: ["social"],
    summary,
    description: "It leaves your feed and you see less from its author. Nobody is told, and it still opens from a link.",
    params: IdParams,
    response: { 200: HideState, ...Errors },
    security,
  });
  app.put("/posts/:id/not-interested", { preHandler: requireAuth, config: limit(1, 120), schema: hideSchema("Not interested in a post") }, hide(true));
  app.delete("/posts/:id/not-interested", { preHandler: requireAuth, config: limit(1, 120), schema: hideSchema("Undo not interested") }, hide(false));

  app.get(
    "/interests",
    {
      preHandler: requireAuth,
      schema: { tags: ["social"], summary: "What you picked to see more of, and what can be picked", response: { 200: Interests, ...Errors }, security },
    },
    async (request) => {
      const user = await requireDatabase(app.db).users.findOne({ _id: request.auth!.userId }, { projection: { interests: 1 } });
      return ok(request, { picked: user?.interests ?? [], options: [...INTERESTS] });
    },
  );

  app.put(
    "/interests",
    {
      preHandler: requireAuth,
      config: limit(1, 60),
      schema: {
        tags: ["social"],
        summary: "Pick what you want to see more of",
        description: "Posts about them come higher in For you. Only you can see your interests.",
        body: InterestsBody,
        response: { 200: Interests, ...Errors },
        security,
      },
    },
    async (request) => {
      const { picked } = request.body;
      await requireDatabase(app.db).users.updateOne({ _id: request.auth!.userId }, { $set: { interests: picked } });
      return ok(request, { picked, options: [...INTERESTS] });
    },
  );

  // `params` is checked by IdParams in the route schema.
  const announce = (on: boolean) => async (request: FastifyRequest) => {
    const db = requireDatabase(app.db);
    const userId = request.auth!.userId;
    const post = await livePost(db, (request.params as { id: string }).id);
    if (!post.communityId) throw new AppError("CONFLICT", "Only posts in a community can be announcements.");
    if (!(await isCommunityAdmin(db, post.communityId, userId))) throw new AppError("FORBIDDEN", "Only the community's admins can make announcements.");
    const now = new Date();
    const updated = await db.posts.findOneAndUpdate({ _id: post._id, status: "live" }, { $set: { announcement: on, updatedAt: now } }, { returnDocument: "after" });
    if (!updated) throw removed();
    // Its members are told the first time it is marked, however often it is marked again.
    if (on && (await db.posts.updateOne({ _id: post._id, announcedAt: { $exists: false } }, { $set: { announcedAt: now } })).modifiedCount) {
      const community = await db.communities.findOne({ _id: post.communityId }, { projection: { name: 1 } });
      void notifyAnnouncement(db, app.log, {
        actor: userId,
        authorId: post.authorId,
        postId: post._id,
        communityId: post.communityId,
        communityName: community?.name ?? "your community",
        text: post.text,
        hasPhotos: post.media.length > 0,
      });
    }
    const [view] = await present(db, [updated], userId);
    if (!view) throw removed();
    return ok(request, view);
  };
  const announcementSchema = (summary: string) => ({
    tags: ["social"],
    summary,
    description:
      "Its community's admins only; in a club, its heads. The first time a post is marked, up to 5,000 of the community's newest members are told " +
      "(community.announcement, opening the post), never its author or you. A post outside a community is a CONFLICT.",
    params: IdParams,
    response: { 200: PostResult, ...Errors },
    security,
  });
  app.put("/posts/:id/announcement", { preHandler: requireAuth, config: limit(1, 30), schema: announcementSchema("Make a post in your community an announcement") }, announce(true));
  app.delete("/posts/:id/announcement", { preHandler: requireAuth, config: limit(1, 30), schema: announcementSchema("Make an announcement a plain post again") }, announce(false));

  app.get(
    "/posts/:id/comments",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags: ["social"],
        summary: "A post's comments, newest first",
        description: "No sign-in needed, except for a members-only post: only its community's current members read its comments.",
        params: IdParams,
        querystring: Page,
        response: { 200: CommentList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const post = await visiblePost(db, request.params.id, me(request));
      if (await blockBetween(db, me(request), post.authorId)) throw new AppError("NOT_FOUND", "This post isn't available.");
      const hidden = await blockedAround(db, me(request));
      const { items, nextCursor } = await findPage(db.postComments, {
        filter: { postId: post._id, status: "live", ...(hidden.length ? { authorId: { $nin: hidden } } : {}) },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      publicCache(request, reply);
      return page(request, await presentComments(db, items, me(request)), nextCursor);
    },
  );

  app.post(
    "/posts/:id/comments",
    {
      preHandler: requireAuth,
      config: limit(10, 40),
      schema: {
        tags: ["social"],
        summary: "Comment on a post",
        params: IdParams,
        body: CommentCreate,
        response: { 201: CommentResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      const text = tidy(request.body.text);
      if (!text) throw new AppError("VALIDATION_FAILED", "Write a comment first.", [{ path: "body/text", message: "Empty comment" }]);
      const post = await visiblePost(db, request.params.id, userId);
      await assertNotBlocked(db, userId, post.authorId);
      const doc: PostCommentDoc = { _id: new ObjectId(), postId: post._id, authorId: userId, text, status: "live", ...stamp() };
      const [, [comment]] = await Promise.all([
        db.postComments.insertOne(doc).then(() =>
          Promise.all([
            db.posts.updateOne({ _id: post._id }, { $inc: { "counts.comments": 1 } }),
            db.users.updateOne({ _id: post.authorId }, { $inc: { "social.engagements": 1 } }),
          ]),
        ),
        presentComments(db, [doc], userId),
      ]);
      if (await canSeePost(db, post, post.authorId)) {
        void notifyPostEvent(db, app.log, { type: "post.comment", to: post.authorId, actor: { id: userId, name: comment!.author.name }, postId: post._id, excerpt: text });
      }
      void notifyMentions(db, app.log, { text, actor: { id: userId, name: comment!.author.name }, postId: post._id, post, skip: [post.authorId] });
      return reply.status(201).send(ok(request, comment!));
    },
  );

  app.patch(
    "/comments/:id",
    {
      preHandler: requireAuth,
      config: limit(10, 30),
      schema: {
        tags: ["social"],
        summary: "Change the text of your comment",
        description: "Only the person who wrote it. People newly @mentioned are told; those already in it aren't told again.",
        params: IdParams,
        body: CommentPatch,
        response: { 200: CommentResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      const text = tidy(request.body.text);
      if (!text) throw new AppError("VALIDATION_FAILED", "Write a comment, or delete it.", [{ path: "body/text", message: "Empty comment" }]);
      const comment = await db.postComments.findOne({ _id: new ObjectId(request.params.id), status: "live" });
      if (!comment) throw new AppError("NOT_FOUND", "This comment was removed.");
      if (!comment.authorId.equals(userId)) throw new AppError("FORBIDDEN", "You can only edit your own comments.");
      const post = await visiblePost(db, comment.postId.toHexString(), userId);
      const now = new Date();
      const updated = await db.postComments.findOneAndUpdate(
        { _id: comment._id, status: "live" },
        { $set: { text, editedAt: now, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!updated) throw new AppError("NOT_FOUND", "This comment was removed.");
      const [view] = await presentComments(db, [updated], userId);
      void notifyMentions(db, app.log, { text, before: comment.text, actor: { id: userId, name: view!.author.name }, postId: post._id, post, skip: [post.authorId] });
      return ok(request, view!);
    },
  );

  app.delete(
    "/comments/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Delete a comment: your own, or any on your post",
        params: IdParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const userId = request.auth!.userId;
      const comment = await db.postComments.findOne({ _id: new ObjectId(request.params.id), status: "live" });
      if (!comment) throw new AppError("NOT_FOUND", "This comment was removed.");
      const post = await db.posts.findOne({ _id: comment.postId }, { projection: { authorId: 1, status: 1 } });
      if (!comment.authorId.equals(userId) && !post?.authorId.equals(userId)) throw new AppError("FORBIDDEN", "You can only delete your own comments.");
      const result = await db.postComments.updateOne({ _id: comment._id, status: "live" }, { $set: { status: "deleted", updatedAt: new Date() } });
      if (result.modifiedCount === 1 && post?.status === "live") {
        await Promise.all([
          db.posts.updateOne({ _id: comment.postId }, { $inc: { "counts.comments": -1 } }),
          db.users.updateOne({ _id: post.authorId }, { $inc: { "social.engagements": -1 } }),
        ]);
      }
      return ok(request, { done: true as const });
    },
  );

  app.post(
    "/posts/:id/report",
    {
      preHandler: requireAuth,
      config: limit(60, 30),
      schema: {
        tags: ["social"],
        summary: "Report a post to Ruxstar",
        description: "Reporting the same post again changes nothing and answers the same reference. The author is never told who reported it.",
        params: IdParams,
        body: ReportBody,
        response: { 200: Reported, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const post = await visiblePost(db, request.params.id, request.auth!.userId);
      const report = await db.reports.findOneAndUpdate(
        { "target.id": post._id, userId: request.auth!.userId },
        {
          $setOnInsert: {
            "target.type": "post",
            reason: request.body.reason as never,
            status: "open",
            createdAt: new Date(),
          },
        },
        { upsert: true, returnDocument: "after" },
      );
      return ok(request, { done: true as const, reference: reportReference(report!._id) });
    },
  );
};

export default social;
