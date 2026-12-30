import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { PostVisitDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { dayOf } from "../coaching/rules.js";
import { teamAccess } from "../team/team.js";
import { purchasesOf } from "../vendor/purchases.js";
import { Offer, OffersQuery, PostStats, SeenBody } from "./offer-contracts.js";
import { offersOf } from "./offers.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Params = Strict({ id: ObjectIdString });
/** An order counts for a post this long after the customer opened its item or shop. */
export const ATTRIBUTION_MS = 7 * 24 * 60 * 60_000;

/** What businesses sell, for tagging posts and showing on profiles, and what each business post led to. */
const postStats: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/businesses/:id/offers",
    {
      schema: {
        tags: ["social"],
        summary: "What a business sells now, up to 60, the newest first",
        description: "No sign-in needed. Empty while the business is closed to customers. Events are linked with `eventId`, so an organiser has none.",
        params: Params,
        querystring: OffersQuery,
        response: { 200: Envelope(Strict({ items: Type.Array(Offer) })), ...Errors },
      },
    },
    async (request) => ok(request, { items: await offersOf(db(), new ObjectId(request.params.id), request.query.q) }),
  );

  app.post(
    "/posts/seen",
    {
      preHandler: signedInIfPossible,
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        tags: ["social"],
        summary: "Count that business posts were seen, or that their item or shop was opened",
        description: "No sign-in needed. `device` is the random code made for this device. The author's own aren't counted, nor are personal posts.",
        body: SeenBody,
        response: { 200: Envelope(Strict({ done: Type.Literal(true) })), ...Errors },
      },
    },
    async (request) => {
      const userId = request.auth?.userId ?? null;
      const { device, what } = request.body;
      const posts = await db()
        .posts.find({ _id: { $in: request.body.posts.map((id) => new ObjectId(id)) }, kind: "business", status: "live", businessId: { $type: "objectId" } }, { projection: { authorId: 1, businessId: 1 } })
        .toArray();
      const counted = posts.filter((p) => !userId?.equals(p.authorId));
      if (counted.length) {
        const now = new Date();
        await db().postVisits.bulkWrite(
          counted.map((p) => ({
            updateOne: {
              filter: { postId: p._id, day: dayOf(now), device },
              update: {
                $inc: { [what]: 1 },
                $set: { at: now, ...(userId ? { userId } : {}) },
                ...(what === "view" ? {} : { $push: { opens: { $each: [now], $slice: -20 } } }),
                $setOnInsert: { _id: new ObjectId(), businessId: p.businessId!, vendorId: p.authorId },
              },
              upsert: true,
            },
          })),
          { ordered: false },
        );
      }
      return ok(request, { done: true as const });
    },
  );

  app.get(
    "/posts/:id/stats",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "What one of your business posts led to",
        description: 'For the owner, and team members with "Post as the business".',
        params: Params,
        response: { 200: Envelope(PostStats), ...Errors },
        security,
      },
    },
    async (request) => {
      const auth = request.auth!;
      const post = await db().posts.findOne({ _id: new ObjectId(request.params.id), kind: "business", status: "live" });
      if (!post?.businessId) throw new AppError("NOT_FOUND", "This post was removed.");
      if (!post.authorId.equals(auth.userId)) await teamAccess(db(), auth, { businessId: post.businessId }, "posts.create");
      const [seen, first] = await Promise.all([
        db().postVisits.find({ postId: post._id }).toArray(),
        db().postVisits.findOne({}, { sort: { at: 1 }, projection: { at: 1 } }),
      ]);
      const people = new Map(seen.filter((v) => v.userId).map((v) => [v.device, v.userId!.toHexString()]));
      const who = (v: PostVisitDoc) => people.get(v.device) ?? v.device;
      const opened = seen.filter((v) => v.opens?.length);
      const openers = new Set(opened.map(who));
      const buyers = opened.flatMap((v) => (v.userId ? [v.userId] : []));
      let orders = 0;
      let earned = 0;
      const bought = new Set<string>();
      if (buyers.length) {
        // Every post of this business they opened, so an order counts for the last one only.
        const [opens, purchases] = await Promise.all([
          db().postVisits.find({ businessId: post.businessId, userId: { $in: buyers }, opens: { $exists: true } }).toArray(),
          purchasesOf(db(), post.authorId, { to: new Date() }, buyers),
        ]);
        for (const p of purchases.filter((x) => x.business === post.businessId!.toHexString())) {
          const last = opens
            .flatMap((o) => (o.userId!.toHexString() === p.customer ? (o.opens ?? []).map((at) => ({ post: o.postId, at: at.getTime() })) : []))
            .filter((o) => o.at <= p.at.getTime() && p.at.getTime() - o.at <= ATTRIBUTION_MS)
            .sort((x, y) => y.at - x.at)[0];
          if (!last?.post.equals(post._id)) continue;
          orders += 1;
          earned += p.earned;
          bought.add(p.customer);
        }
      }
      const start = first && first.at > post.createdAt ? first.at : post.createdAt;
      return ok(request, {
        since: start.toISOString(),
        views: new Set(seen.map(who)).size,
        productClicks: seen.reduce((n, v) => n + (v.product ?? 0), 0),
        shopVisits: seen.reduce((n, v) => n + (v.shop ?? 0), 0),
        orders,
        earned,
        conversion: openers.size ? Math.min(100, Math.round((bought.size / openers.size) * 100)) : null,
      });
    },
  );
};

export default postStats;
