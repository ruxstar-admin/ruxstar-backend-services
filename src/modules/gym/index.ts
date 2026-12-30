import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { publicCache, requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { Database, GymDoc, GymMembershipDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { findPage } from "../../platform/pagination.js";
import { dayOf } from "../coaching/rules.js";
import { checkCode, offersFor } from "../coupons/coupons.js";
import { safeReturn, signingKey } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { ratingOf } from "../reviews/reviews.js";
import { reviewRoutes } from "../reviews/routes.js";
import { gymCheckoutUrl } from "./checkout.js";
import {
  CancelBody,
  CheckinList,
  CheckinsQuery,
  CheckoutLinkOne,
  FacilityList,
  FreezeBody,
  GymList,
  GymOne,
  GymsQuery,
  IdParams,
  JoinBody,
  Joined,
  MembershipList,
  MembershipOne,
  MyMembershipsQuery,
  OffersBody,
  OffersOne,
  PassOne,
  PayBody,
  RulesOne,
  TrainerBody,
} from "./contracts.js";
import gymDesk from "./desk.js";
import { cancelGym, freezeMembership, freshGym, joinGym, refusalOf, setTrainer, syncGymPayment, unfreezeMembership, linkOffline } from "./orders.js";
import { FACILITIES, gymSettings, PASS_SECONDS, passCode, planOf } from "./rules.js";
import { checkinView, gymCard, gymDetail, gymReviewable, membershipViews, stateOf } from "./views.js";
import { assertNotPending } from "../payments/track.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const signedInOrNot: Record<string, string[]>[] = [{}, { bearer: [] }, { cookie: [] }];
const tags = ["gym"];

/** A gym's page is public while it's live and its business isn't suspended; drafts and suspended gyms aren't. */
async function publicGym(db: Database, id: ObjectId): Promise<boolean> {
  const gym = await db.gyms.findOne({ _id: id }, { projection: { status: 1, businessId: 1 } });
  if (!gym || gym.status !== "live") return false;
  return !(await db.businesses.findOne({ _id: gym.businessId, suspension: { $exists: true } }, { projection: { _id: 1 } }));
}

/**
 * Gyms and fitness centres for customers, at /v1/gym: finding gyms, buying a plan and paying, freezing, the pass shown at
 * the desk, check-ins and reviews. The gym's own work is under /desk.
 */
const gym: FastifyPluginAsyncTypebox = async (app) => {
  await app.register(gymDesk, { prefix: "/desk" });
  await app.register(
    reviewRoutes({
      module: "gym",
      tag: "gym",
      noun: "membership",
      rule: "Once you've checked in at the gym at least once, until 30 days after the membership ends; memberships not cancelled.",
      order: async (_app, db, userId, id) => {
        const m = await db.gymMemberships.findOne({ _id: new ObjectId(id), customerId: userId });
        if (!m) throw new AppError("NOT_FOUND", "Membership not found.");
        return gymReviewable(m);
      },
      listing: { type: "gym", label: "gym", visible: publicGym },
    }),
  );
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  async function mine(userId: ObjectId, id: string) {
    const doc = await db().gymMemberships.findOne({ _id: new ObjectId(id), customerId: userId });
    if (!doc) throw new AppError("NOT_FOUND", "Membership not found.");
    return doc;
  }
  /** A gym customers can join now. */
  async function joinable(id: string) {
    const doc = await db().gyms.findOne({ _id: new ObjectId(id) });
    if (!doc || doc.status !== "live") throw new AppError("NOT_FOUND", "This gym isn't taking members.");
    if (!(await isModuleLive(db(), "gym"))) throw new AppError("MODULE_OFF");
    const business = await db().businesses.findOne({ _id: doc.businessId }, { projection: { suspension: 1 } });
    if (business?.suspension) throw new AppError("BUSINESS_SUSPENDED");
    return doc;
  }
  const one = async (m: GymMembershipDoc) => (await membershipViews(db(), [m]))[0]!;
  const withoutHeld = async <T extends WithId<GymDoc>>(gyms: T[]) => {
    const held = await db()
      .businesses.find({ _id: { $in: gyms.map((g) => g.businessId) }, suspension: { $exists: true } }, { projection: { _id: 1 } })
      .toArray();
    return gyms.filter((g) => !held.some((h) => h._id.equals(g.businessId)));
  };

  app.get(
    "/rules",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "Ruxstar's rules for gyms: hold time, how far ahead a membership can start, freezes, trials, reminders and fees",
        description: "No sign-in needed.",
        response: { 200: RulesOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      const { live: _live, ...rules } = await gymSettings(db());
      return ok(request, rules);
    },
  );

  app.get(
    "/facilities",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "What gyms can list they have, for filters and setup",
        description: "No sign-in needed. The list is fixed.",
        response: { 200: FacilityList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      return page(request, [...FACILITIES], null);
    },
  );

  app.get(
    "/",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "Gyms taking members: newest first, or nearest first around a point",
        description:
          "No sign-in needed. Filter by city, words in the name, women-only and a facility (a key from /facilities). With `lat` and `lng`, gyms within " +
          "`radiusKm` of the point, nearest first, in one page (no `nextCursor`). Empty while Ruxstar has the module switched off.",
        querystring: GymsQuery,
        response: { 200: GymList, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      publicCache(request, reply);
      if (!(await isModuleLive(db(), "gym"))) return page(request, [], null);
      const { city, q, womenOnly, facility, lat, lng, radiusKm, cursor, limit } = request.query;
      if ((lat === undefined) !== (lng === undefined)) {
        throw new AppError("VALIDATION_FAILED", "Send both `lat` and `lng`, or neither.", [{ path: lat === undefined ? "querystring/lat" : "querystring/lng", message: "Missing" }]);
      }
      const filters: Filter<GymDoc>[] = [{ status: "live" }];
      if (city) filters.push({ city: city.trim().toLowerCase() });
      if (womenOnly !== undefined) filters.push({ womenOnly });
      if (facility) filters.push({ facilities: facility });
      if (q?.trim()) {
        const found = { $regex: escapeRegex(q.trim()), $options: "i" };
        filters.push({ $or: [{ name: found }, { businessName: found }] });
      }
      if (lat !== undefined && lng !== undefined) {
        const near = await db()
          .gyms.aggregate<WithId<GymDoc> & { distance: number }>([
            {
              $geoNear: {
                near: { type: "Point", coordinates: [lng, lat] },
                distanceField: "distance",
                maxDistance: (radiusKm ?? 10) * 1000,
                spherical: true,
                query: { $and: filters },
              },
            },
            { $limit: limit ?? 20 },
          ])
          .toArray();
        const shown = await withoutHeld(near);
        return page(
          request,
          shown.map((g) => gymCard(g, g.distance / 1000)),
          null,
        );
      }
      const { items, nextCursor } = await findPage(db().gyms, { filter: { $and: filters }, sortField: "publishedAt", cursor, limit });
      return page(request, (await withoutHeld(items)).map((g) => gymCard(g)), nextCursor);
    },
  );

  app.get(
    "/orders",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Your gym memberships: current ones soonest first, or past ones newest first",
        description: "Current: unpaid, or paid and not over. Past: everything else.",
        querystring: MyMembershipsQuery,
        response: { 200: MembershipList, ...Errors },
        security,
      },
    },
    async (request) => {
      const customerId = request.auth!.userId;
      await linkOffline(db(), customerId);
      const now = new Date();
      if ((request.query.view ?? "current") === "current") {
        const docs = await db()
          .gymMemberships.find({ customerId, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: now } })
          .sort({ startAt: 1, _id: 1 })
          .limit(100)
          .toArray();
        const fresh = (await freshGym(app, db(), docs)).filter((m) => m.status !== "cancelled");
        return page(request, await membershipViews(db(), fresh), null);
      }
      const { items, nextCursor } = await findPage(db().gymMemberships, {
        filter: { customerId, $or: [{ endAt: { $lte: now } }, { status: "cancelled" }] },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, await membershipViews(db(), await freshGym(app, db(), items)), nextCursor);
    },
  );

  app.get(
    "/orders/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "One membership: plan, dates, freezes, visits, what cancelling gives back, refunds and invoices",
        description: "While it waits for payment, Cashfree is asked whether it was paid.",
        params: IdParams,
        response: { 200: MembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const m = await syncGymPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      const [fresh] = await freshGym(app, db(), [m]);
      return ok(request, await one(fresh!));
    },
  );

  app.post(
    "/orders/:id/pay",
    {
      preHandler: requireAuth,
      schema: { tags, summary: "A fresh checkout link for a membership waiting for payment", params: IdParams, body: PayBody, response: { 200: CheckoutLinkOne, ...Errors }, security },
    },
    async (request) => {
      const back = safeReturn(app, request.body.returnTo);
      const m = await syncGymPayment(app, db(), await mine(request.auth!.userId, request.params.id));
      if (m.status !== "awaiting_payment") throw new AppError("ORDER_STATE", m.status === "confirmed" ? "This is paid." : "This was cancelled.");
      assertNotPending(m.payment);
      return ok(request, { checkoutUrl: gymCheckoutUrl(app, request, m, back) });
    },
  );

  app.post(
    "/orders/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Cancel a membership",
        description: "Unpaid: dropped. Paid: only before the start date, refunded in full except the platform fee (see `refundIfCancelled`). Not once it has started.",
        params: IdParams,
        body: CancelBody,
        response: { 200: MembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const m = await mine(request.auth!.userId, request.params.id);
      const done = await cancelGym(app, db(), m, { kind: "customer", actor: actorOf(request), ip: request.ip }, {
        reason: request.body.reason?.trim() || (m.status === "confirmed" ? "You cancelled it." : "You cancelled before paying."),
      });
      return ok(request, await one(done));
    },
  );

  app.post(
    "/orders/:id/trainer",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Pick, change or drop your trainer and training times",
        description: "Until the membership ends. The gym is told, and can change it too.",
        params: IdParams,
        body: TrainerBody,
        response: { 200: MembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const m = await mine(request.auth!.userId, request.params.id);
      const doc = await db().gyms.findOne({ _id: m.gymId });
      if (!doc) throw new AppError("NOT_FOUND", "Gym not found.");
      return ok(request, await one(await setTrainer(app, db(), doc, m, request.body.trainer, { kind: "customer", actor: actorOf(request) })));
    },
  );

  app.post(
    "/orders/:id/freeze",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Freeze a membership for some days; the end moves back as many",
        description:
          "From a day at least the rules' `freezeLeadDays` ahead (and not before it starts), for days in a row up to the freeze days left on the plan " +
          "(`freezeDaysLeft`). One freeze at a time. Plans with no freeze days can't be frozen.",
        params: IdParams,
        body: FreezeBody,
        response: { 200: MembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const m = await mine(request.auth!.userId, request.params.id);
      return ok(request, await one(await freezeMembership(db(), m, request.body, await gymSettings(db()))));
    },
  );

  app.post(
    "/orders/:id/unfreeze",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "End a freeze early, or call off one still to come",
        description: "You can check in again from today. Days not used go back to the plan, and the end moves forward by as many.",
        params: IdParams,
        response: { 200: MembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const m = await mine(request.auth!.userId, request.params.id);
      return ok(request, await one(await unfreezeMembership(db(), m, await gymSettings(db()))));
    },
  );

  app.get(
    "/orders/:id/pass",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Your pass for today: a code to show as a QR at the desk",
        description: `The code is signed and lasts ${PASS_SECONDS} seconds; ask again before \`expiresAt\`. Only while the membership covers today (paid, started, not over, not frozen).`,
        params: IdParams,
        response: { 200: PassOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const m = await mine(request.auth!.userId, request.params.id);
      const now = new Date();
      const today = dayOf(now);
      const refusal = refusalOf(m, today);
      if (refusal) throw new AppError("ORDER_STATE", refusal.message.replace("This membership", "Your membership"));
      const exp = Math.floor(now.getTime() / 1000) + PASS_SECONDS;
      const visited = await db().gymCheckins.findOne({ gymId: m.gymId, customerId: m.customerId, day: today }, { projection: { _id: 1 } });
      return ok(request, {
        code: passCode(key, m._id, exp),
        expiresAt: new Date(exp * 1000).toISOString(),
        refreshIn: PASS_SECONDS - 10,
        state: stateOf(m, now),
        checkedInToday: Boolean(visited),
      });
    },
  );

  app.get(
    "/orders/:id/checkins",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "The days you checked in on this membership, newest first",
        params: IdParams,
        querystring: CheckinsQuery,
        response: { 200: CheckinList, ...Errors },
        security,
      },
    },
    async (request) => {
      const m = await mine(request.auth!.userId, request.params.id);
      const { items, nextCursor } = await findPage(db().gymCheckins, { filter: { membershipId: m._id }, sortField: "at", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, items.map(checkinView), nextCursor);
    },
  );

  app.post(
    "/:id/offers",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Coupons that work on a plan, best first",
        description: "Send the plan you're about to buy; with `code`, that code is checked too.",
        params: IdParams,
        body: OffersBody,
        response: { 200: OffersOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const doc = await joinable(request.params.id);
      const plan = planOf(doc.plans, request.body.plan);
      if (!plan) throw new AppError("ORDER_INVALID", `${doc.name} doesn't sell this plan right now.`, [{ path: "body/plan", message: "Not on sale" }]);
      const ctx = { module: "gym" as const, shop: { id: doc.businessId, name: doc.businessName }, customerId: request.auth!.userId, items: plan.price };
      const [offers, check] = await Promise.all([offersFor(db(), ctx), request.body.code ? checkCode(db(), request.body.code, ctx) : null]);
      return ok(request, {
        offers,
        checked: check ? { code: request.body.code!.trim().toUpperCase(), discount: check.discount, problem: check.problem } : null,
      });
    },
  );

  app.post(
    "/:id/join",
    {
      preHandler: [requireAuth, idempotent],
      config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Buy a plan at a gym, from a start date",
        description:
          "Paid in full up front. The start date is today up to the rules' `startAheadDays` ahead. Returns a checkout link; the membership is held for the " +
          "rules' `holdMinutes` while you pay. A free trial is yours at once, with no checkout link. One trial per gym. A membership overlapping one you " +
          "have at the gym gets a CONFLICT; renew from the day after it ends.",
        params: IdParams,
        body: JoinBody,
        response: { 201: Joined, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const back = safeReturn(app, request.body.returnTo);
      const doc = await joinable(request.params.id);
      const customer = await db().users.findOne({ _id: request.auth!.userId }, { projection: { phone: 1, name: 1, gender: 1 } });
      if (!customer) throw new AppError("UNAUTHENTICATED");
      const m = await joinGym(app, db(), { gym: doc, customer, body: request.body });
      return reply.status(201).send(ok(request, { membership: await one(m), checkoutUrl: m.status === "awaiting_payment" ? gymCheckoutUrl(app, request, m, back) : null }));
    },
  );

  app.get(
    "/:id",
    {
      preHandler: signedInIfPossible,
      schema: {
        tags,
        summary: "One gym: photos, hours, facilities, trainers and plans with prices",
        description: "No sign-in needed; drafts are only found by their owner, and suspended gyms only signed in.",
        params: IdParams,
        response: { 200: GymOne, ...Errors },
        security: signedInOrNot,
      },
    },
    async (request, reply) => {
      const userId = request.auth?.userId ?? null;
      const doc = await db().gyms.findOne({ _id: new ObjectId(request.params.id) });
      const own = Boolean(userId && doc?.vendorId.equals(userId));
      const missing = () => new AppError("NOT_FOUND", "This gym isn't on Ruxstar.");
      if (!doc || (doc.status === "draft" && !own) || (doc.status === "suspended" && !userId)) throw missing();
      const business = await db().businesses.findOne({ _id: doc.businessId }, { projection: { suspension: 1, rating: 1 } });
      if (business?.suspension && !own) throw missing();
      const [settings, live] = await Promise.all([gymSettings(db()), isModuleLive(db(), "gym")]);
      const whyNot =
        doc.status === "suspended"
          ? "Ruxstar suspended this gym."
          : doc.status === "draft"
            ? "This is your draft. Publish it to take members."
            : !live
              ? "Ruxstar isn't taking gym memberships right now."
              : own
                ? "This is your gym."
                : !doc.plans.some((p) => p.enabled)
                  ? "Nothing is on sale right now."
                  : null;
      publicCache(request, reply);
      return ok(request, { ...gymDetail(doc, settings, { canJoin: whyNot === null, whyNot }), rating: ratingOf(business ?? {}) });
    },
  );
};

export default gym;
