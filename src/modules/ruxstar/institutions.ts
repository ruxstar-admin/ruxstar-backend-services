import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { InstitutionDoc, InstitutionPayoutDoc, InstitutionRepDoc, LedgerEntryDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { unseal } from "../../platform/sealed.js";
import { notifyInstitution } from "../notifications/notify.js";
import { rupees } from "../pod/orders.js";
import { escapeRegex } from "../pod/shops.js";
import { syncPerson } from "../social/college-sync.js";
import { ensureCollegeCommunity } from "../social/communities.js";
import { institutionOf, peopleOf, photoView, verifiedReps } from "../social/institution-access.js";
import {
  BankFull,
  ConsoleInstitutionList,
  ConsoleInstitutionQuery,
  ConsoleInstitutionResult,
  ConsoleRepList,
  ConsoleRepQuery,
  ConsoleRepResult,
  InstitutionMonthParams,
  InstitutionParams,
  InstitutionPayoutList,
  InstitutionPayoutResult,
  MarkPaidBody,
  ReasonBody,
  RunResult,
  SharePatch,
  Statement,
  StatementMonthList,
  type ConsoleRep,
} from "../social/institution-contracts.js";
import { balancesOf, institutionAccount, runInstitutionShares, statementMonths, statementOf } from "../social/institution-shares.js";
import { cardView, institutionView, repViews } from "../social/institutions.js";
import { ensureWelcomeKit } from "../social/welcome-kits.js";
import { Page } from "../social/contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const RepParams = InstitutionParams;

/** Institution pages and their representatives for the Ruxstar team: verification, the share, statements and payouts. */
const institutions: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  /** Representatives with their proof. Those whose institution is gone are left out: it has no status to show. */
  async function consoleReps(reps: InstitutionRepDoc[]): Promise<ConsoleRep[]> {
    const [views, found] = await Promise.all([
      repViews(db(), reps),
      db()
        .institutions.find({ _id: { $in: reps.map((r) => r.institutionId) } }, { projection: { name: 1, status: 1 } })
        .toArray(),
    ]);
    return reps.flatMap((r, i) => {
      const institution = found.find((x) => x._id.equals(r.institutionId));
      if (!institution) return [];
      return [
        {
          ...views[i]!,
          institution: { id: r.institutionId.toHexString(), name: institution.name, status: institution.status },
          proof: r.proof,
          proofPhotos: r.proofPhotos.map((p) => photoView(p)!),
          decidedAt: r.decidedAt?.toISOString() ?? null,
        },
      ];
    });
  }

  async function detail(i: InstitutionDoc) {
    const [view, person, balance, reps] = await Promise.all([
      institutionView(db(), i, null),
      peopleOf(db(), [i.createdBy]),
      balancesOf(db(), i._id),
      db().institutionReps.find({ institutionId: i._id }).sort({ createdAt: 1 }).limit(100).toArray(),
    ]);
    return {
      ...view,
      createdBy: person(i.createdBy),
      verifiedAt: i.verifiedAt?.toISOString() ?? null,
      balance,
      sharePercent: i.sharePercent,
      windowDays: i.windowDays,
      bank: i.bank ? { holderName: i.bank.holderName, last4: i.bank.last4, ifsc: i.bank.ifsc } : null,
      representatives: await consoleReps(reps),
    };
  }

  /** Tells the institution's verified representatives, linking its page. */
  async function tellReps(
    actor: ObjectId,
    institution: InstitutionDoc,
    type: "institution.suspended" | "institution.restored" | "institution.paid_out",
    title: string,
    body: string,
  ) {
    const reps = await verifiedReps(db(), institution._id);
    await notifyInstitution(db(), app.log, {
      actor,
      type,
      title,
      body,
      to: reps.map((r) => ({ userId: r.userId, link: { screen: "institution", id: institution._id.toHexString() } })),
    });
  }

  /**
   * Makes the institution's college community if it has none yet, and returns the institution as it is now. A failure is
   * logged, not returned: the decision is saved, and the next start's migration makes the community.
   */
  async function collegeFor(institution: InstitutionDoc): Promise<InstitutionDoc> {
    if (institution.communityId) return institution;
    try {
      await ensureCollegeCommunity(db(), institution);
      return await institutionOf(db(), institution._id);
    } catch (err) {
      app.log.error({ err: (err as Error).message, institutionId: institution._id.toHexString() }, "College community not made");
      return institution;
    }
  }

  /** Moves an institution to `to`, only from one of `from`, audited, and returns it as it is now. */
  async function move(
    request: Parameters<typeof actorOf>[0],
    id: string,
    from: InstitutionDoc["status"][],
    to: InstitutionDoc["status"],
    reason: string | null,
    action: string,
  ): Promise<WithId<InstitutionDoc>> {
    const before = await institutionOf(db(), new ObjectId(id));
    if (!from.includes(before.status)) throw new AppError("CONFLICT", `This institution is ${before.status}.`);
    const now = new Date();
    const spans = before.verifiedSpans.map((s) => (s.to === null && to !== "verified" ? { ...s, to: now } : s));
    if (to === "verified") spans.push({ from: now, to: null });
    return db().transaction(async (session) => {
      const after = await db().institutions.findOneAndUpdate(
        { _id: before._id, status: before.status },
        {
          $set: {
            status: to,
            reason,
            verifiedSpans: spans,
            ...(to === "verified" && !before.verifiedAt ? { verifiedAt: now } : {}),
            updatedAt: now,
          },
        },
        { session, returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT");
      await writeAudit(
        db(),
        {
          actor: actorOf(request),
          scope: { module: "institutions" },
          action,
          target: { type: "institution", id: before._id },
          diff: { status: { from: before.status, to }, ...(reason ? { reason: { from: before.reason, to: reason } } : {}) },
          ip: request.ip,
        },
        session,
      );
      return after;
    });
  }

  app.get(
    "/institutions",
    {
      preHandler: requireRuxstar("institutions.view", "list"),
      schema: {
        tags: ["ruxstar"],
        summary: "Institutions by status, newest first: the verification queue by default. Filter by the start of the name or the city.",
        querystring: ConsoleInstitutionQuery,
        response: { 200: ConsoleInstitutionList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { status = "pending", q, city, cursor, limit } = request.query;
      const filter: Filter<InstitutionDoc> = {
        status,
        ...(q?.trim() ? { nameKey: { $regex: `^${escapeRegex(q.trim().toLowerCase())}` } } : {}),
        ...(city?.trim() ? { city: city.trim().toLowerCase() } : {}),
      };
      if (request.staffLimits?.cities.length) Object.assign(filter, { $and: [{ city: { $in: request.staffLimits.cities.map((c) => new RegExp(`^\\s*${escapeRegex(c)}\\s*$`, "i")) } }] });
      const { items, nextCursor } = await findPage(db().institutions, { filter, sortField: "createdAt", cursor, limit });
      return page(
        request,
        items.map((i) => ({ ...cardView(i), createdAt: i.createdAt.toISOString() })),
        nextCursor,
      );
    },
  );

  app.get(
    "/institutions/:id",
    {
      preHandler: requireRuxstar("institutions.view", { in: "institutions" }),
      schema: {
        tags: ["ruxstar"],
        summary: "An institution with its representatives and their proof, its share settings and balances",
        params: InstitutionParams,
        response: { 200: ConsoleInstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await detail(await institutionOf(db(), new ObjectId(request.params.id)))),
  );

  app.post(
    "/institutions/:id/verify",
    {
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Verify a waiting institution: it becomes public, takes students and earns a share",
        description:
          "Its representatives are checked one by one in the representatives queue. Its college community is made, with its verified " +
          "representatives as admins and linked students as members, and its welcome kit drafted. Audited; the person who asked is told.",
        params: InstitutionParams,
        response: { 200: ConsoleInstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const verified = await move(request, request.params.id, ["pending"], "verified", null, "institution.verify");
      const after = await collegeFor(verified);
      // Logged, not returned: the console makes the kit on first look if this failed.
      await ensureWelcomeKit(app, db(), after).catch((err: unknown) => app.log.error({ err: (err as Error).message, institutionId: after._id.toHexString() }, "Welcome kit not made"));
      await notifyInstitution(db(), app.log, {
        actor: request.auth!.userId,
        type: "institution.verified",
        title: `${after.name} is verified`,
        body: "Its page is public now. Students can ask to join once you are verified as its representative.",
        to: [{ userId: after.createdBy, link: { screen: "institution", id: after._id.toHexString() } }],
      });
      return ok(request, await detail(after));
    },
  );

  app.post(
    "/institutions/:id/reject",
    {
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Turn down a waiting institution, with the reason its asker sees",
        description: "They can change the page and it comes back to the queue. Audited.",
        params: InstitutionParams,
        body: ReasonBody,
        response: { 200: ConsoleInstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const reason = request.body.reason.trim();
      const after = await move(request, request.params.id, ["pending"], "rejected", reason, "institution.reject");
      await notifyInstitution(db(), app.log, {
        actor: request.auth!.userId,
        type: "institution.rejected",
        title: `${after.name} wasn't verified`,
        body: reason,
        to: [{ userId: after.createdBy, link: { screen: "institution", id: after._id.toHexString() } }],
      });
      return ok(request, await detail(after));
    },
  );

  app.post(
    "/institutions/:id/suspend",
    {
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Put a verified institution on hold",
        description:
          "It leaves the public list, takes no students, and purchases while it is on hold earn no share. Its college community stays, " +
          "showing the hold, but no one joins it or its clubs and no clubs start. Audited; its verified representatives are told the reason.",
        params: InstitutionParams,
        body: ReasonBody,
        response: { 200: ConsoleInstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const reason = request.body.reason.trim();
      const after = await move(request, request.params.id, ["verified"], "suspended", reason, "institution.suspend");
      await tellReps(request.auth!.userId, after, "institution.suspended", `${after.name} is on hold`, reason);
      return ok(request, await detail(after));
    },
  );

  app.post(
    "/institutions/:id/restore",
    {
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Lift an institution's hold",
        description: "Audited; its verified representatives are told.",
        params: InstitutionParams,
        response: { 200: ConsoleInstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const after = await collegeFor(await move(request, request.params.id, ["suspended"], "verified", null, "institution.restore"));
      await tellReps(request.auth!.userId, after, "institution.restored", `${after.name} is back`, "Its page is public again and it takes students.");
      return ok(request, await detail(after));
    },
  );

  app.patch(
    "/institutions/:id/share",
    {
      preHandler: [requireRuxstar("institutions.manage", { in: "institutions" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Change the institution's share of Ruxstar's commission, or how long after a student's first link it is earned",
        description: "Applies to shares booked from now on; booked ones keep theirs. Audited.",
        params: InstitutionParams,
        body: SharePatch,
        response: { 200: ConsoleInstitutionResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const before = await institutionOf(db(), new ObjectId(request.params.id));
      const { sharePercent, windowDays } = request.body;
      const after = await db().transaction(async (session) => {
        const after = await db().institutions.findOneAndUpdate(
          { _id: before._id },
          { $set: { ...(sharePercent !== undefined ? { sharePercent } : {}), ...(windowDays !== undefined ? { windowDays } : {}), updatedAt: new Date() } },
          { session, returnDocument: "after" },
        );
        await writeAudit(
          db(),
          {
            actor: actorOf(request),
            scope: { module: "institutions" },
            action: "institution.share",
            target: { type: "institution", id: before._id },
            diff: {
              ...(sharePercent !== undefined ? { sharePercent: { from: before.sharePercent, to: sharePercent } } : {}),
              ...(windowDays !== undefined ? { windowDays: { from: before.windowDays, to: windowDays } } : {}),
            },
            ip: request.ip,
          },
          session,
        );
        return after!;
      });
      return ok(request, await detail(after));
    },
  );

  app.get(
    "/institutions/:id/bank",
    {
      preHandler: requireRuxstar("payouts.manage"),
      schema: {
        tags: ["ruxstar"],
        summary: "The institution's full bank account, to pay it. Every look is audited.",
        params: InstitutionParams,
        response: { 200: BankFull, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), new ObjectId(request.params.id));
      const key = app.config.payoutKey;
      if (!institution.bank) throw new AppError("NOT_FOUND", "The institution hasn't set a bank account.");
      if (!key) throw new AppError("PAYOUTS_UNAVAILABLE");
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module: "institutions" },
        action: "institution.bank.view",
        target: { type: "institution", id: institution._id },
        ip: request.ip,
      });
      return ok(request, { holderName: institution.bank.holderName, accountNumber: unseal(institution.bank.number, key), ifsc: institution.bank.ifsc });
    },
  );

  app.get(
    "/institutions/:id/statements",
    {
      preHandler: requireRuxstar("institutions.view", { in: "institutions" }),
      schema: { tags: ["ruxstar"], summary: "The institution's monthly statements, newest first", params: InstitutionParams, response: { 200: StatementMonthList, ...Errors }, security },
    },
    async (request) => {
      const institution = await institutionOf(db(), new ObjectId(request.params.id));
      return page(request, await statementMonths(db(), institution._id), null);
    },
  );

  app.get(
    "/institutions/:id/statements/:month",
    {
      preHandler: requireRuxstar("institutions.view", { in: "institutions" }),
      schema: {
        tags: ["ruxstar"],
        summary: "One month's shares and clawbacks, with the students who bought",
        params: InstitutionMonthParams,
        response: { 200: Statement, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), new ObjectId(request.params.id));
      return ok(request, await statementOf(db(), institution._id, request.params.month, true));
    },
  );

  const payoutView = (p: InstitutionPayoutDoc) => ({ id: p._id.toHexString(), amount: p.amount, utr: p.utr, note: p.note, paidAt: p.paidAt.toISOString() });

  app.get(
    "/institutions/:id/payouts",
    {
      preHandler: requireRuxstar("institutions.view", { in: "institutions" }),
      schema: {
        tags: ["ruxstar"],
        summary: "What Ruxstar has paid the institution, newest first",
        params: InstitutionParams,
        querystring: Page,
        response: { 200: InstitutionPayoutList, ...Errors },
        security,
      },
    },
    async (request) => {
      const institution = await institutionOf(db(), new ObjectId(request.params.id));
      const { items, nextCursor } = await findPage(db().institutionPayouts, {
        filter: { institutionId: institution._id },
        sortField: "paidAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      return page(request, items.map(payoutView), nextCursor);
    },
  );

  app.post(
    "/institutions/:id/payouts",
    {
      preHandler: [requireRuxstar("payouts.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Mark a bank transfer to the institution as paid",
        description:
          "Ruxstar sends institutions their share by bank transfer itself, then records it here with its UTR. It comes out of the available " +
          "balance, which must cover it. Audited; its verified representatives are told.",
        params: InstitutionParams,
        body: MarkPaidBody,
        response: { 201: InstitutionPayoutResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const institution = await institutionOf(db(), new ObjectId(request.params.id));
      if (!institution.bank) throw new AppError("PAYOUT_METHOD_REQUIRED", "The institution hasn't set a bank account.");
      const { amount, utr, note } = request.body;
      const now = new Date();
      const payout: InstitutionPayoutDoc = { _id: new ObjectId(), institutionId: institution._id, amount, utr: utr.trim(), note: note?.trim() || null, by: request.auth!.userId, paidAt: now };
      const account = institutionAccount(institution._id);
      await db().transaction(async (session) => {
        const [row] = await db()
          .ledgerEntries.aggregate<{ total: number }>([{ $match: { accountId: account, bucket: "withdrawable" } }, { $group: { _id: null, total: { $sum: "$signedPaise" } } }], { session })
          .toArray();
        const available = row?.total ?? 0;
        if (amount > available) {
          throw new AppError("VALIDATION_FAILED", `That's more than the institution's available balance of ${rupees(available)}.`, [
            { path: "body/amount", message: "More than the available balance" },
          ]);
        }
        await db().institutionPayouts.insertOne(payout, { session });
        const txnId = `inst-payout:${payout._id.toHexString()}`;
        const lines: LedgerEntryDoc[] = [
          { txnId, kind: "inst_payout", accountId: account, bucket: "withdrawable", signedPaise: -amount, source: { type: "institution", id: institution._id }, at: now },
          { txnId, kind: "inst_payout", accountId: "gateway", bucket: "withdrawable", signedPaise: amount, source: { type: "institution", id: institution._id }, at: now },
        ];
        for (const line of lines) await db().ledgerEntries.insertOne(line, { session });
        await writeAudit(
          db(),
          {
            actor: actorOf(request),
            scope: { module: "institutions" },
            action: "institution.payout",
            target: { type: "institution", id: institution._id },
            diff: { paid: { from: null, to: { amount, utr: payout.utr } } },
            ip: request.ip,
          },
          session,
        );
      });
      await tellReps(
        request.auth!.userId,
        institution,
        "institution.paid_out",
        `Ruxstar paid ${institution.name}`,
        `${rupees(amount)} sent to the account ending ${institution.bank.last4}. UTR ${payout.utr}.`,
      );
      return reply.status(201).send(ok(request, payoutView(payout)));
    },
  );

  app.post(
    "/institutions/shares/run",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Run the daily institution share job now",
        description: "Books shares on releases since the last run, clawbacks after refunds, and closes past months. Safe to repeat.",
        response: { 200: RunResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await runInstitutionShares(app, db())),
  );

  // Representatives.

  app.get(
    "/institution-reps",
    {
      preHandler: requireRuxstar("institutions.view", "people"),
      schema: {
        tags: ["ruxstar"],
        summary: "Representatives by status, newest first, with their proof: the verification queue by default",
        querystring: ConsoleRepQuery,
        response: { 200: ConsoleRepList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { status = "pending", cursor, limit } = request.query;
      const { items, nextCursor } = await findPage(db().institutionReps, { filter: { status }, sortField: "createdAt", cursor, limit });
      return page(request, await consoleReps(items), nextCursor);
    },
  );

  async function decideRep(
    request: Parameters<typeof actorOf>[0] & { auth: { userId: ObjectId } | null },
    id: string,
    from: InstitutionRepDoc["status"],
    to: InstitutionRepDoc["status"],
    reason: string | null,
  ) {
    const before = await db().institutionReps.findOne({ _id: new ObjectId(id) });
    if (!before) throw new AppError("NOT_FOUND", "That representative isn't here.");
    if (before.status !== from) throw new AppError("CONFLICT", `This representative is ${before.status}.`);
    const institution = await institutionOf(db(), before.institutionId);
    const now = new Date();
    const after = await db().transaction(async (session) => {
      const after = await db().institutionReps.findOneAndUpdate(
        { _id: before._id, status: from },
        { $set: { status: to, reason, decidedBy: request.auth!.userId, decidedAt: now, updatedAt: now } },
        { session, returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT");
      await writeAudit(
        db(),
        {
          actor: actorOf(request),
          scope: { module: "institutions" },
          action: `institution_rep.${to === "verified" ? "verify" : to === "rejected" ? "reject" : "revoke"}`,
          target: { type: "institution_rep", id: before._id },
          diff: { status: { from, to }, ...(reason ? { reason: { from: before.reason, to: reason } } : {}) },
          ip: request.ip,
        },
        session,
      );
      return after;
    });
    await syncPerson(db(), after.institutionId, after.userId).catch((err: unknown) => app.log.warn({ err: (err as Error).message }, "College community not synced"));
    const name = institution.name;
    await notifyInstitution(db(), app.log, {
      actor: request.auth!.userId,
      type: to === "verified" ? "institution.rep_verified" : to === "rejected" ? "institution.rep_rejected" : "institution.rep_revoked",
      title: to === "verified" ? `You represent ${name}` : to === "rejected" ? `You weren't verified for ${name}` : `You no longer represent ${name}`,
      body: to === "verified" ? "You can manage its page, clubs and students now." : (reason ?? "Contact support to know more."),
      to: [{ userId: after.userId, link: { screen: "institution", id: after.institutionId.toHexString() } }],
    });
    return (await consoleReps([after]))[0]!;
  }

  app.post(
    "/institution-reps/:id/verify",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Verify a waiting representative: they manage the institution's page, clubs and students",
        description: "Audited; they are told.",
        params: RepParams,
        response: { 200: ConsoleRepResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await decideRep(request, request.params.id, "pending", "verified", null)),
  );

  app.post(
    "/institution-reps/:id/reject",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Turn down a waiting representative, with the reason they see",
        description: "They can send their proof again. Audited.",
        params: RepParams,
        body: ReasonBody,
        response: { 200: ConsoleRepResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await decideRep(request, request.params.id, "pending", "rejected", request.body.reason.trim())),
  );

  app.post(
    "/institution-reps/:id/revoke",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Take a verified representative's access away",
        description: "Audited; they are told.",
        params: RepParams,
        body: ReasonBody,
        response: { 200: ConsoleRepResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await decideRep(request, request.params.id, "verified", "revoked", request.body.reason.trim())),
  );
};

export default institutions;
