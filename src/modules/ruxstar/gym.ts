import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { GymDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { ConsoleGymList, ConsoleGymOne, ConsoleGymsQuery, IdParams, SuspendBody, SuspendResult } from "../gym/contracts.js";
import { reinstateGym, suspendGym, type By } from "../gym/orders.js";
import { gymSettings } from "../gym/rules.js";
import { gymCard, vendorGymView } from "../gym/views.js";
import { escapeRegex } from "../pod/shops.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const tags = ["ruxstar"];

/**
 * Gyms in the console, at /gym/gyms. Gyms go live without review; staff can suspend one, which refunds every membership not
 * started yet, and lift the suspension.
 */
const gymConsole: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const byOf = (request: FastifyRequest): By & { kind: "staff" } => ({ kind: "staff", actor: actorOf(request), ip: request.ip });
  const find = async (id: string) => {
    const gym = await db().gyms.findOne({ _id: new ObjectId(id) });
    if (!gym) throw new AppError("NOT_FOUND", "Gym not found.");
    return gym;
  };

  app.get(
    "/gym/gyms",
    {
      preHandler: requireRuxstar("businesses.view", "list"),
      schema: { tags, summary: "Every gym, newest first", querystring: ConsoleGymsQuery, response: { 200: ConsoleGymList, ...Errors }, security },
    },
    async (request) => {
      const { status, q, cursor, limit } = request.query;
      const filter: Filter<GymDoc> = {};
      if (status) filter.status = status;
      if (q?.trim()) {
        const found = { $regex: escapeRegex(q.trim()), $options: "i" };
        filter.$or = [{ name: found }, { businessName: found }];
      }
      Object.assign(filter, await onlyMine(request));
      const { items, nextCursor } = await findPage(db().gyms, { filter, sortField: "createdAt", cursor, limit });
      return page(
        request,
        items.map((g) => ({
          ...gymCard(g),
          status: g.status,
          vendorId: g.vendorId.toHexString(),
          suspension: g.suspension ? { reason: g.suspension.reason, at: g.suspension.at.toISOString() } : null,
          createdAt: g.createdAt.toISOString(),
        })),
        nextCursor,
      );
    },
  );

  app.get(
    "/gym/gyms/:id",
    {
      preHandler: requireRuxstar("businesses.view", { in: "gyms" }),
      schema: { tags, summary: "One gym, with its plans and membership counts", params: IdParams, response: { 200: ConsoleGymOne, ...Errors }, security },
    },
    async (request) => {
      const gym = await find(request.params.id);
      const now = new Date();
      const [view, active, upcoming, total, cancelled] = await Promise.all([
        vendorGymView(db(), gym, await gymSettings(db())),
        db().gymMemberships.countDocuments({ gymId: gym._id, status: "confirmed", startAt: { $lte: now }, endAt: { $gt: now } }),
        db().gymMemberships.countDocuments({ gymId: gym._id, status: "confirmed", startAt: { $gt: now } }),
        db().gymMemberships.countDocuments({ gymId: gym._id, status: { $ne: "awaiting_payment" } }),
        db().gymMemberships.countDocuments({ gymId: gym._id, status: "cancelled" }),
      ]);
      return ok(request, { gym: { ...view, whyNot: gym.status === "suspended" ? "Ruxstar suspended this gym." : "Seen from the console." }, memberships: { active, upcoming, total, cancelled } });
    },
  );

  app.post(
    "/gym/gyms/:id/suspend",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "gyms" }), idempotent],
      schema: {
        tags,
        summary: "Suspend a gym",
        description:
          "It leaves the listings and nobody can join. Memberships not started yet are cancelled and refunded in full, platform fee included; the owner and " +
          "those members are told why. Running memberships carry on. Lift it with /reinstate.",
        params: IdParams,
        body: SuspendBody,
        response: { 200: SuspendResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await find(request.params.id);
      const refunded = await suspendGym(app, db(), gym, byOf(request), request.body.reason.trim());
      const after = (await db().gyms.findOne({ _id: gym._id }))!;
      return ok(request, { gym: await vendorGymView(db(), after, await gymSettings(db())), refunded });
    },
  );

  app.post(
    "/gym/gyms/:id/reinstate",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "gyms" }), idempotent],
      schema: {
        tags,
        summary: "Lift a gym's suspension",
        description: "A gym that was published goes back on the listings; one that wasn't is a draft again. Memberships refunded on suspension stay refunded.",
        params: IdParams,
        response: { 200: SuspendResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await find(request.params.id);
      const after = await reinstateGym(app, db(), gym, byOf(request));
      return ok(request, { gym: await vendorGymView(db(), after, await gymSettings(db())), refunded: 0 });
    },
  );
};

export default gymConsole;
