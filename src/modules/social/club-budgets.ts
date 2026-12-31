import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Errors, PageQuery, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type ClubMoneyDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { kindOf } from "./college-sync.js";
import { liveCommunity } from "./communities.js";
import { ClubBudgetResult, ClubMoneyBody, ClubMoneyList, ClubMoneyParams, CommunityParams, type ClubMoney } from "./community-contracts.js";
import { canJoinClub, institutionOf, peopleOf, repOf } from "./institution-access.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const idOf = (hex: string) => new ObjectId(hex);

/** A club's budget: its college's representatives give money, its heads write down what they spend. A record only; no money moves. */
const clubBudgets: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  /** The club, for its own college's verified representatives and its heads who still belong to the college. */
  async function clubFor(clubId: string, me: ObjectId) {
    const club = await liveCommunity(db(), idOf(clubId));
    if (kindOf(club) !== "club" || !club.institutionId) throw new AppError("NOT_FOUND", "Only a club has a budget.");
    const institution = await institutionOf(db(), club.institutionId);
    const rep = (await repOf(db(), institution._id, me))?.status === "verified";
    const head = !rep && !!(await db().communityMembers.findOne({ communityId: club._id, userId: me, role: "admin" }, { projection: { _id: 1 } })) && (await canJoinClub(db(), institution._id, me));
    if (!rep && !head) throw new AppError("FORBIDDEN", "Only the club's heads and its college's representatives see its budget.");
    return { club, institution, rep };
  }

  async function views(rows: ClubMoneyDoc[], me: ObjectId, rep: boolean): Promise<ClubMoney[]> {
    const person = await peopleOf(db(), rows.map((r) => r.by));
    return rows.map((r) => ({
      id: r._id.toHexString(),
      kind: r.kind,
      amount: r.amount,
      note: r.note,
      by: person(r.by),
      at: r.createdAt.toISOString(),
      canRemove: rep || (r.kind === "spent" && r.by.equals(me)),
    }));
  }

  async function totals(clubId: ObjectId, rep: boolean) {
    const rows = await db()
      .clubMoney.aggregate<{ _id: ClubMoneyDoc["kind"]; amount: number }>([{ $match: { clubId, removedAt: null } }, { $group: { _id: "$kind", amount: { $sum: "$amount" } } }])
      .toArray();
    const sum = (kind: ClubMoneyDoc["kind"]) => rows.find((r) => r._id === kind)?.amount ?? 0;
    return { budget: sum("budget"), spent: sum("spent"), left: sum("budget") - sum("spent"), canGive: rep };
  }

  app.get(
    "/communities/:id/budget",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "A club's budget: what its college gave, what was spent and what is left. Its heads and its college's representatives only.",
        params: CommunityParams,
        response: { 200: ClubBudgetResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { club, rep } = await clubFor(request.params.id, request.auth!.userId);
      return ok(request, await totals(club._id, rep));
    },
  );

  app.get(
    "/communities/:id/budget/entries",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "The lines behind a club's budget, newest first",
        params: CommunityParams,
        querystring: Strict(PageQuery),
        response: { 200: ClubMoneyList, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { club, rep } = await clubFor(request.params.id, me);
      const { cursor, limit } = request.query;
      const { items, nextCursor } = await findPage(db().clubMoney, { filter: { clubId: club._id, removedAt: null }, sortField: "createdAt", cursor, limit });
      return page(request, await views(items, me, rep), nextCursor);
    },
  );

  app.post(
    "/communities/:id/budget/entries",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["social"],
        summary: "Add to a club's budget (representatives), or write down what it spent (its heads too)",
        description: "Only a record: no money moves through Ruxstar. Spending more than is left is allowed and shows as below zero. Audited.",
        params: CommunityParams,
        body: ClubMoneyBody,
        response: { 200: ClubBudgetResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { club, institution, rep } = await clubFor(request.params.id, me);
      const { kind, amount } = request.body;
      const note = request.body.note.trim();
      if (kind === "budget" && !rep) throw new AppError("FORBIDDEN", "Only the college's representatives add to the budget.");
      if (institution.status !== "verified") throw new AppError("CONFLICT", "The college is on hold.");
      if (note.length < 3) throw new AppError("VALIDATION_FAILED", "Say what it is for.", [{ path: "body/note", message: "Too short" }]);
      const doc: ClubMoneyDoc = { _id: new ObjectId(), clubId: club._id, institutionId: institution._id, kind, amount, note, by: me, removedAt: null, removedBy: null, ...stamp() };
      await db().transaction(async (session) => {
        await db().clubMoney.insertOne(doc, { session });
        await writeAudit(
          db(),
          { actor: actorOf(request), scope: { module: "institutions" }, action: `club_budget.${kind}`, target: { type: "community", id: club._id }, diff: { amount: { from: null, to: amount }, note: { from: null, to: note } }, ip: request.ip },
          session,
        );
      });
      return ok(request, await totals(club._id, rep));
    },
  );

  app.delete(
    "/communities/:id/budget/entries/:entryId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["social"],
        summary: "Take a line off a club's budget: your own spending, or any line if you represent the college",
        description: "Audited. Taking it off again changes nothing.",
        params: ClubMoneyParams,
        response: { 200: ClubBudgetResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const me = request.auth!.userId;
      const { club, rep } = await clubFor(request.params.id, me);
      const found = await db().clubMoney.findOne({ _id: idOf(request.params.entryId), clubId: club._id });
      if (!found) throw new AppError("NOT_FOUND", "That line isn't here.");
      if (!rep && !(found.kind === "spent" && found.by.equals(me))) throw new AppError("FORBIDDEN", "Only the person who added it or the college's representatives can take it off.");
      const now = new Date();
      await db().transaction(async (session) => {
        const { modifiedCount } = await db().clubMoney.updateOne({ _id: found._id, removedAt: null }, { $set: { removedAt: now, removedBy: me, updatedAt: now } }, { session });
        if (!modifiedCount) return;
        await writeAudit(
          db(),
          { actor: actorOf(request), scope: { module: "institutions" }, action: "club_budget.remove", target: { type: "community", id: club._id }, diff: { [found.kind]: { from: found.amount, to: null }, note: { from: found.note, to: null } }, ip: request.ip },
          session,
        );
      });
      return ok(request, await totals(club._id, rep));
    },
  );
};

export default clubBudgets;
