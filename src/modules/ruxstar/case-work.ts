import type { FastifyInstance } from "fastify";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type WithId } from "mongodb";
import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type CaseKind, type Database, type SupportTicketDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { onlyMine, type Reach } from "../../platform/staff-scope.js";
import { notifyLate } from "../notifications/notify.js";
import { ticketNumber } from "../support/tickets.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const HOUR_MS = 60 * 60_000;
/** Hours a case may wait before a senior person is told. */
export const LATE_HOURS = { high: 24, normal: 48 } as const;
type Severity = keyof typeof LATE_HOURS;
/** This many people reporting the same thing makes it serious whatever they picked. */
const MANY_REPORTS = 5;
const SERIOUS = ["abuse", "fake", "scam"];
/** The most cases or tickets one sweep tells people about. */
const SWEEP_MAX = 200;

interface Kind {
  view: string;
  act: string;
  module: string;
  reach: Reach;
  /** What a late alert calls it. */
  label: string;
}
export const CASE_KINDS: Record<CaseKind, Kind> = {
  kyc: { view: "kyc.view", act: "kyc.review", module: "kyc", reach: "people", label: "A verification" },
  post: { view: "reports.view", act: "reports.act", module: "social", reach: "people", label: "A reported post" },
  person: { view: "reports.view", act: "reports.act", module: "social", reach: "people", label: "A reported person" },
  review: { view: "reports.view", act: "reports.act", module: "social", reach: "people", label: "A reported review" },
  objection: { view: "orders.view", act: "orders.manage", module: "stays", reach: { in: "staysReservations" }, label: "A tenant's objection" },
};

interface Waiting {
  id: ObjectId;
  since: Date;
  severity: Severity;
  /** A delivery partner's verification, which has its own list. */
  delivery?: boolean;
}

/** The cases of one kind waiting for a decision: these ones, or every one waiting since before `before`, oldest first. */
async function waiting(db: Database, kind: CaseKind, only: { ids: ObjectId[] } | { before: Date }): Promise<Waiting[]> {
  const ids = "ids" in only ? { $in: only.ids } : null;
  if (kind === "kyc") {
    const docs = await db.kycCases
      .find(
        { status: "submitted", track: { $in: ["base", "delivery"] }, ...(ids ? { _id: ids } : { submittedAt: { $lt: (only as { before: Date }).before } }) },
        { projection: { submittedAt: 1, updatedAt: 1, track: 1 } },
      )
      .sort({ submittedAt: 1 })
      .limit(1000)
      .toArray();
    return docs.map((d) => ({ id: d._id, since: d.submittedAt ?? d.updatedAt, severity: "normal", delivery: d.track === "delivery" }));
  }
  if (kind === "objection") {
    const docs = await db.staysReservations
      .find({ "objection.status": "open", ...(ids ? { _id: ids } : { "objection.at": { $lt: (only as { before: Date }).before } }) }, { projection: { objection: 1 } })
      .limit(1000)
      .toArray();
    // The owner's money waits on it.
    return docs.map((d) => ({ id: d._id, since: d.objection!.at, severity: "high" }));
  }
  const [from, key] = kind === "post" ? (["reports", "target.id"] as const) : kind === "person" ? (["userReports", "userId"] as const) : (["reviewReports", "reviewId"] as const);
  const rows = await db[from]
    .aggregate<{ _id: ObjectId; since: Date; reasons: string[] }>([
      { $match: { status: "open", ...(ids ? { [key]: ids } : {}) } },
      { $group: { _id: `$${key}`, since: { $min: "$createdAt" }, reasons: { $push: "$reason" } } },
      ...(ids ? [] : [{ $match: { since: { $lt: (only as { before: Date }).before } } }]),
      { $sort: { since: 1 } },
      { $limit: 1000 },
    ])
    .toArray();
  return rows.map((r) => ({ id: r._id, since: r.since, severity: r.reasons.length >= MANY_REPORTS || r.reasons.some((x) => SERIOUS.includes(x)) ? "high" : "normal" }));
}

const dueOf = (w: Waiting) => new Date(w.since.getTime() + LATE_HOURS[w.severity] * HOUR_MS);

/** The cases of one kind given to someone, for a queue's "mine" filter. */
export async function casesOf(db: Database, kind: CaseKind, userId: ObjectId): Promise<ObjectId[]> {
  return db.caseWork.distinct("caseId", { kind, assigneeId: userId });
}

const admins = (db: Database) => db.users.find({ "roles.admin": true, status: "active" }, { projection: { name: 1 } }).toArray();

/** Everyone who may decide a case of this kind: admins, and staff with the permission whose limits don't shut them out. */
async function reviewers(db: Database, kind: CaseKind, caseId: ObjectId) {
  const spec = CASE_KINDS[kind];
  const [bosses, grants] = await Promise.all([admins(db), db.ruxstarStaff.find({ status: "active", permissions: spec.act }).toArray()]);
  let city = "";
  if (kind === "objection" && grants.some((g) => g.onlyCities?.length)) {
    const stay = await db.staysReservations.findOne({ _id: caseId }, { projection: { businessId: 1 } });
    const business = stay && (await db.businesses.findOne({ _id: stay.businessId }, { projection: { location: 1 } }));
    city = business?.location?.city?.trim().toLowerCase() ?? "";
  }
  const fit = grants.filter((g) =>
    kind === "objection"
      ? (!g.onlyModules?.length || g.onlyModules.includes("stays")) && (!g.onlyCities?.length || g.onlyCities.includes(city))
      : !g.onlyCities?.length,
  );
  const people = await db.users.find({ _id: { $in: fit.map((g) => g.userId) }, status: "active" }, { projection: { name: 1, username: 1 } }).toArray();
  return [
    ...bosses.map((u) => ({ id: u._id.toHexString(), name: u.name || "Admin", title: "Admin" })),
    ...fit.flatMap((g) => {
      const u = people.find((p) => p._id.equals(g.userId));
      return u && !bosses.some((b) => b._id.equals(u._id)) ? [{ id: u._id.toHexString(), name: u.name || u.username || "Staff", title: g.title }] : [];
    }),
  ];
}

const Person = Strict({ id: ObjectIdString, name: Type.String() });
const Work = Strict({
  id: ObjectIdString,
  assignee: Nullable(Person),
  severity: Nullable(Type.Union([Type.Literal("high"), Type.Literal("normal")], { description: "High for abuse, fakes and scams, five or more reports, and objections that hold money" })),
  waitingSince: Nullable(DateTime),
  dueAt: Nullable(DateTime),
  late: Type.Boolean({ description: "Waiting past `dueAt`. A senior person has been told, or will be within minutes." }),
});
type Work = Static<typeof Work>;
const WorkList = Envelope(Type.Array(Work));
const WorkOne = Envelope(Work);
const Reviewers = Envelope(Type.Array(Strict({ id: ObjectIdString, name: Type.String(), title: Type.String() })));
const WorkQuery = Strict({ ids: Type.String({ pattern: "^[0-9a-f]{24}(,[0-9a-f]{24}){0,99}$", description: "Up to 100 case ids, separated by commas" }) });
const IdParams = Strict({ id: ObjectIdString });
const AssignBody = Strict({ assigneeId: Nullable(ObjectIdString) });

/** Who is on each case waiting for review, how serious it is and whether it is late: verification, reports and tenants' objections. */
const caseWork: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function work(kind: CaseKind, ids: ObjectId[]): Promise<Work[]> {
    const [open, given] = await Promise.all([waiting(db(), kind, { ids }), db().caseWork.find({ kind, caseId: { $in: ids } }).toArray()]);
    const people = await db()
      .users.find({ _id: { $in: given.flatMap((g) => (g.assigneeId ? [g.assigneeId] : [])) } }, { projection: { name: 1 } })
      .toArray();
    const now = new Date();
    return ids.map((id) => {
      const w = open.find((o) => o.id.equals(id));
      const who = given.find((g) => g.caseId.equals(id))?.assigneeId;
      const due = w ? dueOf(w) : null;
      return {
        id: id.toHexString(),
        assignee: who ? { id: who.toHexString(), name: people.find((p) => p._id.equals(who))?.name || "Former staff" } : null,
        severity: w?.severity ?? null,
        waitingSince: w?.since.toISOString() ?? null,
        dueAt: due?.toISOString() ?? null,
        late: !!due && due < now,
      };
    });
  }

  for (const [kind, spec] of Object.entries(CASE_KINDS) as [CaseKind, Kind][]) {
    app.get(
      `/cases/${kind}`,
      {
        preHandler: requireRuxstar(spec.view, kind === "objection" ? "list" : spec.reach),
        schema: { tags: ["ruxstar"], summary: "Who is on these cases and whether they are late", querystring: WorkQuery, response: { 200: WorkList, ...Errors }, security },
      },
      async (request) => {
        let ids = [...new Set(request.query.ids.split(","))].map((id) => new ObjectId(id));
        const limits = request.staffLimits;
        if (kind === "objection" && limits) {
          const own = await db().staysReservations.find({ _id: { $in: ids }, ...(await onlyMine(request)) }, { projection: { _id: 1 } }).toArray();
          ids = own.map((o) => o._id);
        }
        return ok(request, await work(kind, ids));
      },
    );

    app.get(
      `/cases/${kind}/:id/reviewers`,
      {
        preHandler: requireRuxstar(spec.act, spec.reach),
        schema: { tags: ["ruxstar"], summary: "People this case can be given to", params: IdParams, response: { 200: Reviewers, ...Errors }, security },
      },
      async (request) => ok(request, await reviewers(db(), kind, new ObjectId(request.params.id))),
    );

    app.put(
      `/cases/${kind}/:id/assignee`,
      {
        preHandler: [requireRuxstar(spec.act, spec.reach), idempotent],
        schema: {
          tags: ["ruxstar"],
          summary: "Give a case to someone, or to nobody",
          description: "Anyone who may decide the case still can. Audited.",
          params: IdParams,
          body: AssignBody,
          response: { 200: WorkOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const caseId = new ObjectId(request.params.id);
        const to = request.body.assigneeId;
        if (!(await waiting(db(), kind, { ids: [caseId] })).length) throw new AppError("CONFLICT", "This isn't waiting for a decision any more.");
        if (to && !(await reviewers(db(), kind, caseId)).some((r) => r.id === to)) {
          throw new AppError("VALIDATION_FAILED", "They can't decide this.", [{ path: "body/assigneeId", message: "Not a reviewer" }]);
        }
        const assigneeId = to ? new ObjectId(to) : null;
        const now = new Date();
        await db().transaction(async (session) => {
          const before = await db().caseWork.findOneAndUpdate(
            { kind, caseId },
            { $set: { assigneeId, updatedAt: now }, $setOnInsert: { _id: new ObjectId(), kind, caseId, alertedFor: null, createdAt: now, schemaVersion: stamp(now).schemaVersion } },
            { upsert: true, returnDocument: "before", session },
          );
          const from = before?.assigneeId ?? null;
          if ((from?.toHexString() ?? null) === to) return;
          await writeAudit(
            db(),
            { actor: actorOf(request), scope: { module: spec.module }, action: "case.assign", target: { type: `${kind}_case`, id: caseId }, diff: { assigneeId: { from, to: assigneeId } }, ip: request.ip },
            session,
          );
        });
        return ok(request, (await work(kind, [caseId]))[0]!);
      },
    );
  }
};

export default caseWork;

/** Who hears about something late: the manager of the person on it, if they may act on it too, or else every admin. */
async function seniorsOf(db: Database, assigneeId: ObjectId | null, permission: string): Promise<ObjectId[]> {
  const grant = assigneeId && (await db.ruxstarStaff.findOne({ userId: assigneeId, status: "active" }, { projection: { managerId: 1 } }));
  if (grant?.managerId) {
    const [boss, theirs] = await Promise.all([
      db.users.findOne({ _id: grant.managerId, status: "active" }, { projection: { roles: 1 } }),
      db.ruxstarStaff.findOne({ userId: grant.managerId, status: "active", permissions: permission }, { projection: { _id: 1 } }),
    ]);
    if (boss && (boss.roles.admin || theirs)) return [boss._id];
  }
  return (await admins(db)).map((u) => u._id);
}

/**
 * Help tickets and review cases past their time: each goes up to a senior person once, and whoever is on it is reminded.
 * Claiming comes before telling, so overlapping runs never tell anyone twice.
 */
export async function sweepLate(app: FastifyInstance, db: Database): Promise<{ lateTickets: number; lateCases: number }> {
  const now = new Date();
  let lateTickets = 0;
  let lateCases = 0;
  const tell = (seniors: ObjectId[], assigneeId: ObjectId | null, event: { title: string; body: string; link: { screen: "console_ticket" | "console_case"; id: string } }) =>
    notifyLate(db, app.log, { to: [...new Map([...seniors, ...(assigneeId ? [assigneeId] : [])].map((id) => [id.toHexString(), id])).values()], ...event });

  const tickets: WithId<SupportTicketDoc>[] = await db.supportTickets.find({ status: "open", slaDueAt: { $lt: now }, escalation: null }).sort({ slaDueAt: 1 }).limit(SWEEP_MAX).toArray();
  for (const t of tickets) {
    const seniors = await seniorsOf(db, t.assigneeId, "support.manage");
    const claimed = await db.transaction(async (session) => {
      const { modifiedCount } = await db.supportTickets.updateOne(
        { _id: t._id, status: "open", slaDueAt: { $lt: now }, escalation: null },
        { $set: { escalation: { at: now, to: seniors } } },
        { session },
      );
      if (!modifiedCount) return false;
      await writeAudit(
        db,
        { actor: { id: null, kind: "system" }, scope: { module: "support" }, action: "support.escalate", target: { type: "support_ticket", id: t._id }, diff: { escalatedTo: { from: null, to: seniors } } },
        session,
      );
      return true;
    });
    if (!claimed) continue;
    lateTickets++;
    await tell(seniors, t.assigneeId, { title: `${ticketNumber(t.ticketNo)} is past its reply-by time`, body: t.subject, link: { screen: "console_ticket", id: t._id.toHexString() } });
  }

  for (const [kind, spec] of Object.entries(CASE_KINDS) as [CaseKind, Kind][]) {
    const late = (await waiting(db, kind, { before: new Date(now.getTime() - LATE_HOURS.high * HOUR_MS) })).filter((w) => dueOf(w) < now);
    if (!late.length) continue;
    const known = await db.caseWork.find({ kind, caseId: { $in: late.map((w) => w.id) } }).toArray();
    const fresh = late.filter((w) => known.find((k) => k.caseId.equals(w.id))?.alertedFor?.getTime() !== w.since.getTime());
    for (const w of fresh.slice(0, SWEEP_MAX)) {
      const claimed = await db.caseWork
        .updateOne(
          { kind, caseId: w.id, alertedFor: { $ne: w.since } },
          { $set: { alertedFor: w.since, updatedAt: now }, $setOnInsert: { _id: new ObjectId(), assigneeId: null, createdAt: now, schemaVersion: stamp(now).schemaVersion } },
          { upsert: true },
        )
        .then((r) => r.modifiedCount + r.upsertedCount > 0)
        .catch((err: { code?: number }) => {
          // Another run told them first.
          if (err.code === 11000) return false;
          throw err;
        });
      if (!claimed) continue;
      lateCases++;
      const assigneeId = known.find((k) => k.caseId.equals(w.id))?.assigneeId ?? null;
      await tell(await seniorsOf(db, assigneeId, spec.act), assigneeId, {
        title: `${spec.label} is waiting too long`,
        body: `No decision for ${LATE_HOURS[w.severity]} hours.`,
        link: { screen: "console_case", id: w.delivery ? "kyc_delivery" : kind },
      });
    }
  }
  return { lateTickets, lateCases };
}
