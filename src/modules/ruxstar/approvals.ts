import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ObjectId, type WithId } from "mongodb";
import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, Errors, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type AuditLogDoc, type ChangeApprovalDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { StaffCreateCouponBody, StaffUpdateCouponBody } from "../coupons/contracts.js";
import { BusinessChange, ModuleSettingsPatch, StaffBody } from "./contracts.js";
import { accessOf, type Access, type Permission } from "./permissions.js";

/** Who a change is made by. */
export interface By {
  actor: AuditLogDoc["actor"];
  userId: ObjectId;
  ip: string | null;
}
export const byOf = (request: FastifyRequest): By => ({ actor: actorOf(request), userId: request.auth!.userId, ip: request.ip });

type Values = Record<string, unknown>;
/** One kind of change that needs a second person when staff ask for it. */
export interface SecondPerson {
  permission: Permission | null;
  /** Checks the asker may make it, and gives what to store. */
  prepare(request: FastifyRequest, target: string, change: Values): Promise<{ label: string; module: string; change: Values }>;
  /** The values the change replaces, as they are now. */
  before(target: string, change: Values): Promise<Values>;
  apply(target: string, change: Values, by: By, reason: string): Promise<void>;
}

/** Filled in by the files that own each change. */
export const secondPerson = {} as Record<ChangeApprovalDoc["kind"], SecondPerson>;

/** For staff only: an admin's change goes straight through. */
export function askSecondPerson(request: FastifyRequest): void {
  if (!request.auth!.roles.admin) throw new AppError("APPROVAL_NEEDED");
}

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Reason = Type.String({ minLength: 5, maxLength: 300, description: "Why it is needed. The second person sees it" });
const AskBody = Type.Union([
  Strict({ kind: Type.Literal("module"), target: Type.String({ minLength: 2, maxLength: 20 }), change: ModuleSettingsPatch, reason: Reason }),
  Strict({ kind: Type.Literal("staff"), target: ObjectIdString, change: StaffBody, reason: Reason }),
  Strict({ kind: Type.Literal("release"), target: ObjectIdString, reason: Reason }),
  Strict({
    kind: Type.Literal("coupon"),
    target: Type.String({ pattern: "^([0-9a-f]{24}|[A-Z0-9]{4,16})$", description: "A Ruxstar coupon's id, or the code of a new one" }),
    change: Type.Union([StaffCreateCouponBody, StaffUpdateCouponBody]),
    reason: Reason,
  }),
  Strict({ kind: Type.Literal("business"), target: ObjectIdString, change: BusinessChange, reason: Reason }),
]);
const Status = Type.Union([Type.Literal("pending"), Type.Literal("approved"), Type.Literal("rejected")]);
const Person = Strict({ id: ObjectIdString, name: Type.String() });
const Approval = Strict({
  id: ObjectIdString,
  kind: Type.Union([Type.Literal("module"), Type.Literal("staff"), Type.Literal("release"), Type.Literal("coupon"), Type.Literal("business")]),
  label: Type.String({ description: "What it changes, in words" }),
  module: Type.String(),
  changes: Type.Array(Strict({ field: Type.String(), from: Type.Unknown(), to: Type.Unknown() })),
  reason: Type.String(),
  status: Status,
  askedBy: Person,
  askedAt: DateTime,
  decidedBy: Nullable(Person),
  decidedAt: Nullable(DateTime),
  note: Nullable(Type.String()),
  canDecide: Type.Boolean({ description: "You may approve or reject it. Never true for your own" }),
});
type Approval = Static<typeof Approval>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A decision that stopped half way can be taken again after this. */
const CLAIM_MS = 2 * 60_000;

/** Sensitive changes staff ask for, and the second person who decides. */
export function approvalsConsole(kinds: Record<ChangeApprovalDoc["kind"], SecondPerson>): FastifyPluginAsyncTypebox {
  return async (typed) => {
    const app: FastifyInstance = typed;
    const db = () => requireDatabase(app.db);

    const mayDecide = (doc: ChangeApprovalDoc, access: Access, me: ObjectId): boolean => {
      if (doc.askedBy.equals(me)) return false;
      if (access.admin) return true;
      const need = kinds[doc.kind].permission;
      return (
        need !== null &&
        access.permissions.includes("approvals.decide") &&
        access.permissions.includes(need) &&
        !access.onlyCities.length &&
        (!access.onlyModules.length || access.onlyModules.includes(doc.module))
      );
    };

    async function mine(request: FastifyRequest): Promise<Access> {
      const access = await accessOf(request);
      if (!access) throw new AppError("FORBIDDEN");
      return access;
    }

    async function views(docs: WithId<ChangeApprovalDoc>[], access: Access, me: ObjectId): Promise<Approval[]> {
      const managers = docs.flatMap((d) => [d.before.managerId, d.change.managerId]).filter((id): id is string => typeof id === "string");
      const ids = [...docs.flatMap((d) => (d.decidedBy ? [d.askedBy, d.decidedBy] : [d.askedBy])), ...managers.map((id) => new ObjectId(id))];
      const people = await db().users.find({ _id: { $in: ids } }, { projection: { name: 1 } }).toArray();
      const person = (id: ObjectId) => ({ id: id.toHexString(), name: people.find((p) => p._id.equals(id))?.name ?? "" });
      const shown = (field: string, value: unknown) => (field === "managerId" && typeof value === "string" ? person(new ObjectId(value)).name : (value ?? null));
      return docs.map((d) => ({
        id: d._id.toHexString(),
        kind: d.kind,
        label: d.label,
        module: d.module,
        changes: Object.keys(d.change)
          .filter((k) => !same(d.before[k], d.change[k]))
          .map((field) => ({ field, from: shown(field, d.before[field]), to: shown(field, d.change[field]) })),
        reason: d.reason,
        status: d.status,
        askedBy: person(d.askedBy),
        askedAt: d.createdAt.toISOString(),
        decidedBy: d.decidedBy ? person(d.decidedBy) : null,
        decidedAt: d.decidedAt?.toISOString() ?? null,
        note: d.note,
        canDecide: d.status === "pending" && mayDecide(d, access, me),
      }));
    }

    typed.get(
      "/approvals",
      {
        preHandler: requireAuth,
        schema: {
          tags: ["ruxstar"],
          summary: "Sensitive changes waiting for a second person, or already decided",
          description: "Admins and staff who approve see everyone's within their access; others see the ones they asked for.",
          querystring: Strict({ ...PageQuery, status: Type.Optional(Status) }),
          response: { 200: ListEnvelope(Approval), ...Errors },
          security,
        },
      },
      async (request) => {
        const access = await mine(request);
        const me = request.auth!.userId;
        const { status = "pending", cursor, limit } = request.query;
        const kindsSeen = (Object.keys(kinds) as ChangeApprovalDoc["kind"][]).filter((k) => {
          const need = kinds[k].permission;
          return need !== null && access.permissions.includes("approvals.decide") && access.permissions.includes(need) && !access.onlyCities.length;
        });
        const filter = access.admin
          ? { status }
          : { status, $or: [{ askedBy: me }, { kind: { $in: kindsSeen }, ...(access.onlyModules.length ? { module: { $in: access.onlyModules } } : {}) }] };
        const { items, nextCursor } = await findPage(db().changeApprovals, { filter, sortField: "createdAt", cursor, limit });
        return page(request, await views(items, access, me), nextCursor);
      },
    );

    typed.post(
      "/approvals",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags: ["ruxstar"],
          summary: "Ask a second person to approve a sensitive change",
          description: "Nothing changes until they approve. Used after a save answers APPROVAL_NEEDED.",
          body: AskBody,
          response: { 200: Envelope(Approval), ...Errors },
          security,
        },
      },
      async (request) => {
        const access = await mine(request);
        const body = request.body;
        const kind = kinds[body.kind];
        if (access.admin) throw new AppError("CONFLICT", "You can make this change yourself.");
        const limited = access.onlyModules.length > 0 || access.onlyCities.length > 0;
        const allowed =
          body.kind === "staff"
            ? access.leads
            : body.kind === "business"
              ? // `prepare` checks the business is within their limits.
                access.permissions.includes(kind.permission!)
              : access.permissions.includes(kind.permission!) && !access.onlyCities.length && (!limited || (body.kind === "module" && access.onlyModules.includes(body.target)));
        if (!allowed) throw new AppError("FORBIDDEN");
        const ready = await kind.prepare(request, body.target, ("change" in body ? body.change : {}) as Values);
        const before = await kind.before(body.target, ready.change);
        if (Object.keys(ready.change).every((k) => same(before[k], ready.change[k]))) throw new AppError("VALIDATION_FAILED", "Nothing would change.");
        const now = new Date();
        const doc: WithId<ChangeApprovalDoc> = {
          _id: new ObjectId(),
          kind: body.kind,
          target: body.target,
          label: ready.label,
          module: ready.module,
          change: ready.change,
          before,
          reason: body.reason.trim(),
          status: "pending",
          claimedAt: null,
          askedBy: request.auth!.userId,
          decidedBy: null,
          decidedAt: null,
          note: null,
          ...stamp(now),
        };
        await db().transaction(async (session) => {
          const open = await db().changeApprovals.countDocuments({ kind: doc.kind, target: doc.target, status: "pending" }, { session });
          if (open) throw new AppError("CONFLICT", "A change to this is already waiting for a second person.");
          await db().changeApprovals.insertOne(doc, { session });
          await writeAudit(
            db(),
            { actor: actorOf(request), scope: { module: doc.module }, action: "approval.ask", target: { type: "approval", id: doc._id }, diff: { reason: { from: null, to: doc.reason } }, ip: request.ip },
            session,
          );
        });
        return ok(request, (await views([doc], access, request.auth!.userId))[0]!);
      },
    );

    typed.post(
      "/approvals/:id/decide",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags: ["ruxstar"],
          summary: "Approve or reject a sensitive change",
          description: "Approving makes the change at once. Rejecting leaves everything as it is. Nobody decides their own.",
          params: Strict({ id: ObjectIdString }),
          body: Strict({ approve: Type.Boolean(), note: Type.Optional(Type.String({ maxLength: 300, description: "Needed when rejecting" })) }),
          response: { 200: Envelope(Approval), ...Errors },
          security,
        },
      },
      async (request) => {
        const access = await mine(request);
        const me = request.auth!.userId;
        const _id = new ObjectId(request.params.id);
        const note = request.body.note?.trim() || null;
        const { approve } = request.body;
        const doc = await db().changeApprovals.findOne({ _id });
        if (!doc) throw new AppError("NOT_FOUND", "Request not found.");
        if (doc.askedBy.equals(me)) throw new AppError("FORBIDDEN", "Someone else has to decide this one.");
        if (!mayDecide(doc, access, me)) throw new AppError("FORBIDDEN");
        if (!approve && !note) throw new AppError("VALIDATION_FAILED", "Say why you are rejecting it.", [{ path: "body/note", message: "Needed" }]);

        const claimed = await db().changeApprovals.findOneAndUpdate(
          { _id, status: "pending", $or: [{ claimedAt: null }, { claimedAt: { $lt: new Date(Date.now() - CLAIM_MS) } }] },
          { $set: { claimedAt: new Date() } },
        );
        if (!claimed) throw new AppError("CONFLICT", "Someone has already decided this.");
        const kind = kinds[doc.kind];
        try {
          if (approve) {
            await stillAllowed(doc);
            if (!same(await kind.before(doc.target, doc.change), doc.before)) {
              throw new AppError("CONFLICT", "This has changed since it was asked for. Reject it and ask them to send it again.");
            }
            await kind.apply(doc.target, doc.change, byOf(request), doc.reason);
          }
          const now = new Date();
          const after = await db().transaction(async (session) => {
            const saved = (await db().changeApprovals.findOneAndUpdate(
              { _id },
              { $set: { status: approve ? "approved" : "rejected", decidedBy: me, decidedAt: now, note, claimedAt: null, updatedAt: now } },
              { session, returnDocument: "after" },
            ))!;
            await writeAudit(
              db(),
              {
                actor: actorOf(request),
                scope: { module: doc.module },
                action: approve ? "approval.approve" : "approval.reject",
                target: { type: "approval", id: _id },
                diff: {
                  status: { from: "pending", to: saved.status },
                  askedBy: { from: null, to: doc.askedBy.toHexString() },
                  ...Object.fromEntries(Object.keys(doc.change).filter((k) => !same(doc.before[k], doc.change[k])).map((k) => [k, { from: doc.before[k] ?? null, to: doc.change[k] ?? null }])),
                },
                ip: request.ip,
              },
              session,
            );
            return saved;
          });
          return ok(request, (await views([after], access, me))[0]!);
        } catch (err) {
          await db().changeApprovals.updateOne({ _id, status: "pending" }, { $set: { claimedAt: null } });
          throw err;
        }
      },
    );

    /** Whoever asked must still be on the team with the access the change needs. */
    async function stillAllowed(doc: ChangeApprovalDoc) {
      const need = kinds[doc.kind].permission;
      const grant = await db().ruxstarStaff.findOne({ userId: doc.askedBy, status: "active", ...(need ? { permissions: need } : { leads: true }) }, { projection: { _id: 1 } });
      if (!grant) throw new AppError("CONFLICT", "The person who asked no longer has this access. Reject it.");
    }
  };
}
