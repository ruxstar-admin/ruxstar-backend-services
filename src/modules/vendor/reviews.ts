import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireDatabase } from "../../platform/context.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { findPage } from "../../platform/pagination.js";
import { BusinessReviewParams, ReplyBody, ShopReviewList, ShopReviewOne, ShopReviewsQuery } from "../reviews/contracts.js";
import { authorsOf, removeReply, replyTo, shopReview, shopReviewView } from "../reviews/reviews.js";
import { BusinessParams } from "./contracts.js";
import { ownedBy, requireVendor } from "./businesses.js";
import { BusinessQuery } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

const Summary = { average: Type.Union([Type.Number(), Type.Null()]), count: Type.Integer(), unanswered: Type.Integer() };

/** What customers said about a vendor's businesses of every kind, and the business's replies. */
const reviews: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function owned(request: FastifyRequest, id: string, { editing = true } = {}) {
    const doc = await db().businesses.findOne(ownedBy(new ObjectId(id), request.auth!.userId));
    if (!doc) throw new AppError("NOT_FOUND", "Business not found.");
    if (editing && doc.suspension) throw new AppError("BUSINESS_SUSPENDED");
    return doc;
  }

  const answer = async (id: ObjectId) => {
    const doc = (await db().reviews.findOne({ _id: id }))!;
    return shopReviewView(doc, await authorsOf(db(), [doc]));
  };

  app.get(
    "/reviews/summary",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Your rating over all reviews, and how many have no reply yet",
        description: "The average is over every review, not over each business's average.",
        querystring: BusinessQuery,
        response: { 200: Envelope(Strict({ ...Summary, businesses: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), ...Summary })) })), ...Errors },
        security,
      },
    },
    async (request) => {
      const { business } = request.query;
      const shops = await db()
        .businesses.find({ ownerId: request.auth!.userId, ...(business ? { _id: new ObjectId(business) } : {}) }, { projection: { name: 1 } })
        .toArray();
      const rows = await db()
        .reviews.aggregate<{ _id: ObjectId; count: number; sum: number; unanswered: number }>([
          { $match: { shopId: { $in: shops.map((b) => b._id) }, status: "live" } },
          { $group: { _id: "$shopId", count: { $sum: 1 }, sum: { $sum: "$rating" }, unanswered: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$reply", null] }, null] }, 1, 0] } } } },
        ])
        .toArray();
      const view = (list: typeof rows) => {
        const count = list.reduce((n, r) => n + r.count, 0);
        return {
          average: count ? Math.round((list.reduce((n, r) => n + r.sum, 0) / count) * 10) / 10 : null,
          count,
          unanswered: list.reduce((n, r) => n + r.unanswered, 0),
        };
      };
      return ok(request, {
        ...view(rows),
        businesses: shops.flatMap((b) => {
          const row = rows.filter((r) => r._id.equals(b._id));
          return row.length ? [{ id: b._id.toHexString(), name: b.name, ...view(row) }] : [];
        }),
      });
    },
  );

  app.get(
    "/businesses/:id/reviews",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Your shop's reviews, newest first",
        description: "Reviews Ruxstar removed aren't listed. The rating is on the business.",
        params: BusinessParams,
        querystring: Strict({ ...ShopReviewsQuery.properties, unanswered: Type.Optional(Type.Boolean({ description: "Only those you haven't replied to" })) }),
        response: { 200: ShopReviewList, ...Errors },
        security,
      },
    },
    async (request) => {
      const shop = await owned(request, request.params.id, { editing: false });
      const { items, nextCursor } = await findPage(db().reviews, {
        filter: { shopId: shop._id, status: "live", ...(request.query.unanswered ? { reply: null } : {}) },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      const people = await authorsOf(db(), items);
      return page(
        request,
        items.map((r) => shopReviewView(r, people)),
        nextCursor,
      );
    },
  );

  app.put(
    "/businesses/:id/reviews/:reviewId/reply",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags: ["vendor"],
        summary: "Reply to a review, or change your reply",
        description: "Everyone sees the reply under the review. The customer is told the first time.",
        params: BusinessReviewParams,
        body: ReplyBody,
        response: { 200: ShopReviewOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const shop = await owned(request, request.params.id);
      const review = await shopReview(db(), shop._id, request.params.reviewId);
      await replyTo(db(), review, request.body.text, {
        actor: actorOf(request),
        ip: request.ip,
        log: request.log,
        by: request.auth!.userId,
        shopName: shop.name,
      });
      return ok(request, await answer(review._id));
    },
  );

  app.delete(
    "/businesses/:id/reviews/:reviewId/reply",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Take down your reply to a review",
        params: BusinessReviewParams,
        response: { 200: ShopReviewOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const shop = await owned(request, request.params.id);
      const review = await shopReview(db(), shop._id, request.params.reviewId);
      await removeReply(db(), review, { actor: actorOf(request), ip: request.ip });
      return ok(request, await answer(review._id));
    },
  );
};

export default reviews;
