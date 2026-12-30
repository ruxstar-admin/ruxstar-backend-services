import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { GymDoc, GymMembershipDoc, TeamPermission } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { addDays, atTime, DAY_MS, dayOf } from "../coaching/rules.js";
import { signingKey } from "../pod/orders.js";
import { teamAccess } from "../team/team.js";
import {
  CheckinList,
  CheckinResult,
  DeskCheckinsQuery,
  DeskGymList,
  DeskMembershipList,
  DeskMembershipOne,
  DeskStats,
  IdParams,
  MembersQuery,
  OfflineMemberBody,
  OwnerCancelBody,
  ScanBody,
  TrainerBody,
} from "./contracts.js";
import { addOffline, cancelGym, cancellable, checkIn, freshGym, outcome, setTrainer, type By, type CheckinOutcome } from "./orders.js";
import { readPass } from "./rules.js";
import { checkinView, deskMembershipViews } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const tags = ["gym"];
const PERMISSIONS: TeamPermission[] = ["gym.members", "gym.checkin", "gym.cancel"];

/** The gym's desk: its owner, and team members with gym permissions. Members, check-ins, cancellations and numbers. */
const gymDesk: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);
  const byOf = (request: FastifyRequest): By => ({ kind: "vendor", actor: actorOf(request), ip: request.ip });

  async function access(request: FastifyRequest, gymId: ObjectId, permission: TeamPermission): Promise<WithId<GymDoc>> {
    const gym = await db().gyms.findOne({ _id: gymId });
    const business = gym ? await db().businesses.findOne({ _id: gym.businessId }, { projection: { ownerId: 1, suspension: 1 } }) : null;
    if (!gym || !business) throw new AppError("NOT_FOUND", "Gym not found.");
    if (business.ownerId.equals(request.auth!.userId)) {
      if (business.suspension) throw new AppError("BUSINESS_SUSPENDED");
      return gym;
    }
    await teamAccess(db(), request.auth!, { businessId: gym.businessId }, permission);
    return gym;
  }
  async function membershipAccess(request: FastifyRequest, id: string, permission: TeamPermission) {
    const m = await db().gymMemberships.findOne({ _id: new ObjectId(id) });
    if (!m) throw new AppError("NOT_FOUND", "Membership not found.");
    const gym = await access(request, m.gymId, permission);
    return { m, gym };
  }
  const one = async (m: GymMembershipDoc) => (await deskMembershipViews(db(), [m]))[0]!;
  const result = (o: CheckinOutcome) => ({
    result: o.result,
    message: o.message,
    member: o.membership
      ? { membershipId: o.membership._id.toHexString(), orderNo: o.membership.orderNo, name: o.membership.customerName, plan: o.membership.plan.label, endDate: o.membership.endDate, visits: o.membership.visits }
      : null,
    checkedInAt: o.checkedInAt?.toISOString() ?? null,
  });

  app.get(
    "/gyms",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Gyms you run: your own, and those whose team gave you gym permissions",
        description: "Team members need to be verified to see them.",
        response: { 200: DeskGymList, ...Errors },
        security,
      },
    },
    async (request) => {
      const userId = request.auth!.userId;
      const [owned, jobs] = await Promise.all([
        db().businesses.find({ ownerId: userId, module: "gym", suspension: { $exists: false } }, { projection: { _id: 1 } }).toArray(),
        db().employments.find({ userId, status: "active", current: true, permissions: { $in: PERMISSIONS } }, { projection: { businessId: 1, permissions: 1 } }).toArray(),
      ]);
      const held = await db().businesses.find({ _id: { $in: jobs.map((p) => p.businessId) }, suspension: { $exists: true } }, { projection: { _id: 1 } }).toArray();
      const team = request.auth!.kyc.base === "approved" ? jobs.filter((p) => !held.some((h) => h._id.equals(p.businessId))) : [];
      const gyms = await db()
        .gyms.find({ businessId: { $in: [...owned.map((b) => b._id), ...team.map((p) => p.businessId)] } })
        .sort({ createdAt: 1 })
        .limit(100)
        .toArray();
      return page(
        request,
        gyms.map((g) => {
          const mine = owned.some((b) => b._id.equals(g.businessId));
          return {
            id: g._id.toHexString(),
            name: g.name,
            business: { id: g.businessId.toHexString(), name: g.businessName },
            status: g.status,
            owner: mine,
            permissions: mine ? PERMISSIONS : (team.find((t) => t.businessId.equals(g.businessId))?.permissions.filter((x) => x.startsWith("gym.")) ?? []),
          };
        }),
        null,
      );
    },
  );

  app.get(
    "/gyms/:id/members",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "A gym's members: running today, ending soon, starting later, or over",
        description:
          "active and expired: latest ending first, paged. expiring (ending within 7 days): soonest ending first. upcoming: soonest starting first. " +
          "all: paid and cancelled memberships, latest ending first. Team members need gym.members.",
        params: IdParams,
        querystring: MembersQuery,
        response: { 200: DeskMembershipList, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await access(request, new ObjectId(request.params.id), "gym.members");
      const now = new Date();
      const view = request.query.view ?? "active";
      if (view === "expiring" || view === "upcoming") {
        const filter: Filter<GymMembershipDoc> =
          view === "expiring"
            ? { gymId: gym._id, status: "confirmed", endAt: { $gt: now, $lte: new Date(now.getTime() + 7 * DAY_MS) } }
            : { gymId: gym._id, status: "confirmed", startAt: { $gt: now } };
        const docs = await db()
          .gymMemberships.find(filter)
          .sort(view === "expiring" ? { endAt: 1, _id: 1 } : { startAt: 1, _id: 1 })
          .limit(200)
          .toArray();
        return page(request, await deskMembershipViews(db(), await freshGym(app, db(), docs)), null);
      }
      const filter: Filter<GymMembershipDoc> =
        view === "active"
          ? { gymId: gym._id, status: "confirmed", startAt: { $lte: now }, endAt: { $gt: now } }
          : view === "expired"
            ? { gymId: gym._id, status: "confirmed", endAt: { $lte: now } }
            : { gymId: gym._id, status: { $in: ["confirmed", "cancelled"] } };
      const { items, nextCursor } = await findPage(db().gymMemberships, { filter, sortField: "endAt", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, await deskMembershipViews(db(), await freshGym(app, db(), items)), nextCursor);
    },
  );

  app.post(
    "/gyms/:id/members",
    {
      preHandler: [requireAuth, idempotent],
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add a member who paid at the gym",
        description:
          "They get the same pass, check-ins, freezes and reminders. No money goes through Ruxstar, so there's no commission, payout or Ruxstar invoice, and no review. " +
          "Team members need gym.members.",
        params: IdParams,
        body: OfflineMemberBody,
        response: { 201: DeskMembershipOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const gym = await access(request, new ObjectId(request.params.id), "gym.members");
      return reply.status(201).send(ok(request, await one(await addOffline(app, db(), gym, request.body, byOf(request)))));
    },
  );

  app.get(
    "/orders/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "One membership at your gym, with the member's phone",
        description: "Team members need gym.members.",
        params: IdParams,
        response: { 200: DeskMembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { m } = await membershipAccess(request, request.params.id, "gym.members");
      const [fresh] = await freshGym(app, db(), [m]);
      return ok(request, await one(fresh!));
    },
  );

  app.post(
    "/gyms/:id/checkins",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Scan a member's pass to check them in",
        description:
          "Send what the QR code holds. The code must be signed by Ruxstar, fresh (it lasts a minute), for this gym, and the membership must cover today: paid, " +
          "started, not over and not frozen. One check-in per member and day: scanning again says `already`. Refusals come back as a `result`, not an error. " +
          "Team members need gym.checkin.",
        params: IdParams,
        body: ScanBody,
        response: { 200: CheckinResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await access(request, new ObjectId(request.params.id), "gym.checkin");
      const pass = readPass(key, request.body.code);
      if (!pass) return ok(request, result(outcome("invalid", "This isn't a Ruxstar gym pass.")));
      const m = await db().gymMemberships.findOne({ _id: pass.id });
      if (!m) return ok(request, result(outcome("invalid", "This isn't a Ruxstar gym pass.")));
      if (!m.gymId.equals(gym._id)) return ok(request, result(outcome("other_gym", `This pass is for ${m.gymName}.`)));
      if (!pass.fresh) return ok(request, result(outcome("stale", "This code has run out. Ask the member to open their pass again.")));
      return ok(request, result(await checkIn(db(), m, "pass", byOf(request))));
    },
  );

  app.post(
    "/orders/:id/checkin",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Check a member in by hand, without their pass",
        description: "The same checks as a scan, except the code. Recorded against you. Team members need gym.checkin.",
        params: IdParams,
        response: { 200: CheckinResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { m } = await membershipAccess(request, request.params.id, "gym.checkin");
      return ok(request, result(await checkIn(db(), m, "desk", byOf(request))));
    },
  );

  app.get(
    "/gyms/:id/checkins",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "Who checked in on a day, latest first",
        description: "Today in India when `date` is left out. Team members need gym.checkin.",
        params: IdParams,
        querystring: DeskCheckinsQuery,
        response: { 200: CheckinList, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await access(request, new ObjectId(request.params.id), "gym.checkin");
      const day = request.query.date ?? dayOf(new Date());
      const { items, nextCursor } = await findPage(db().gymCheckins, { filter: { gymId: gym._id, day }, sortField: "at", cursor: request.query.cursor, limit: request.query.limit });
      return page(request, items.map(checkinView), nextCursor);
    },
  );

  app.post(
    "/orders/:id/trainer",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Assign or change a member's trainer and training times",
        description: "The member is told. Team members need gym.checkin.",
        params: IdParams,
        body: TrainerBody,
        response: { 200: DeskMembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { m, gym } = await membershipAccess(request, request.params.id, "gym.checkin");
      return ok(request, await one(await setTrainer(app, db(), gym, m, request.body.trainer, { ...byOf(request), kind: "vendor" })));
    },
  );

  app.post(
    "/orders/:id/cancel",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags,
        summary: "Cancel a membership, refunding the member in full",
        description: "The platform fee comes back too. Only before it starts; once it has started the membership runs its course. Team members need gym.cancel.",
        params: IdParams,
        body: OwnerCancelBody,
        response: { 200: DeskMembershipOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { m } = await membershipAccess(request, request.params.id, "gym.cancel");
      if (m.status !== "confirmed") throw new AppError("ORDER_STATE", m.status === "cancelled" ? "This membership is cancelled already." : "This membership isn't paid yet.");
      if (!cancellable(m)) throw new AppError("ORDER_STATE", "This membership has started, so it can't be cancelled.");
      return ok(request, await one(await cancelGym(app, db(), m, byOf(request), { reason: request.body.reason.trim() })));
    },
  );

  app.get(
    "/gyms/:id/stats",
    {
      preHandler: requireAuth,
      schema: {
        tags,
        summary: "A gym's numbers today: members, freezes, renewals due, check-ins and new members",
        description: "Team members need gym.members.",
        params: IdParams,
        response: { 200: DeskStats, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await access(request, new ObjectId(request.params.id), "gym.members");
      const now = new Date();
      const today = dayOf(now);
      const running = { gymId: gym._id, status: "confirmed" as const, startAt: { $lte: now }, endAt: { $gt: now } };
      const monthStart = atTime(`${today.slice(0, 8)}01`, "00:00");
      const [active, frozenToday, expiringIn7Days, upcoming, checkinsToday, checkinsThisWeek, joinedThisMonth] = await Promise.all([
        db().gymMemberships.countDocuments(running),
        db().gymMemberships.countDocuments({ ...running, freezes: { $elemMatch: { days: { $gt: 0 }, from: { $lte: today }, to: { $gte: today } } } }),
        db().gymMemberships.countDocuments({ gymId: gym._id, status: "confirmed", endAt: { $gt: now, $lte: new Date(now.getTime() + 7 * DAY_MS) } }),
        db().gymMemberships.countDocuments({ gymId: gym._id, status: "confirmed", startAt: { $gt: now } }),
        db().gymCheckins.countDocuments({ gymId: gym._id, day: today }),
        db().gymCheckins.countDocuments({ gymId: gym._id, day: { $gte: addDays(today, -6), $lte: today } }),
        db().gymMemberships.countDocuments({
          gymId: gym._id,
          createdAt: { $gte: monthStart },
          $or: [{ "payment.paidAt": { $ne: null } }, { payment: null, status: { $ne: "awaiting_payment" } }],
        }),
      ]);
      return ok(request, { active, frozenToday, expiringIn7Days, upcoming, checkinsToday, checkinsThisWeek, joinedThisMonth });
    },
  );
};

export default gymDesk;
