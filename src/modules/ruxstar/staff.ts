import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type WithId } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireStaffLead } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type RuxstarStaffDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { askSecondPerson, byOf, secondPerson, type By } from "./approvals.js";
import { StaffBody, StaffList, StaffOne, StaffParams, type StaffMember } from "./contracts.js";
import { accessOf, assertCanManage, isPermission } from "./permissions.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const USER_PROJECTION = { name: 1, username: 1, phone: 1, avatar: 1 } as const;

type Grant = Pick<RuxstarStaffDoc, "userId" | "managerId">;

/** Everyone below this person, however many steps down. */
export function teamOf(grants: Grant[], head: ObjectId): Set<string> {
  const team = new Set<string>();
  let level = [head.toHexString()];
  while (level.length) {
    const next = grants.filter((g) => g.managerId && level.includes(g.managerId.toHexString())).map((g) => g.userId.toHexString());
    level = next.filter((id) => !team.has(id) && id !== head.toHexString());
    for (const id of level) team.add(id);
  }
  return team;
}

/** Ruxstar staff and what each may do. Admins manage everyone, department heads the people below them. */
const staff: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function present(grants: WithId<RuxstarStaffDoc>[]): Promise<StaffMember[]> {
    const people = await db()
      .users.find({ _id: { $in: grants.flatMap((g) => (g.managerId ? [g.userId, g.managerId] : [g.userId])) } }, { projection: USER_PROJECTION })
      .toArray();
    return grants.map((g) => {
      const u = people.find((p) => p._id.equals(g.userId));
      const boss = g.managerId ? people.find((p) => p._id.equals(g.managerId!)) : null;
      return {
        user: { id: g.userId.toHexString(), name: u?.name ?? "", username: u?.username ?? "", phone: u?.phone ?? "", avatarUrl: u?.avatar ?? null },
        title: g.title,
        permissions: g.permissions.filter(isPermission),
        manager: boss ? { id: boss._id.toHexString(), name: boss.name ?? "" } : null,
        leads: !!g.leads,
        onlyModules: g.onlyModules ?? [],
        onlyCities: g.onlyCities ?? [],
        status: g.status,
        grantedAt: g.createdAt.toISOString(),
        updatedAt: g.updatedAt.toISOString(),
      };
    });
  }

  /** Checks the person asking may give this access, and fills in what was left out. */
  async function prepare(request: FastifyRequest, target: string, body: Static<typeof StaffBody>) {
    const database = db();
    const userId = new ObjectId(target);
    const user = await database.users.findOne({ _id: userId }, { projection: { roles: 1, status: 1, name: 1 } });
    if (!user || user.status === "deleted") throw new AppError("NOT_FOUND", "No account with that id.");
    const admin = !!request.auth!.roles.admin;
    const grants = await database.ruxstarStaff.find({}, { projection: { userId: 1, managerId: 1, leads: 1, onlyModules: 1, onlyCities: 1, status: 1 } }).toArray();
    const old = grants.find((g) => g.userId.equals(userId));
    const me = request.auth!.userId;
    let managerId = body.managerId === undefined ? (old?.managerId ?? null) : body.managerId ? new ObjectId(body.managerId) : null;
    let leads = body.leads ?? !!old?.leads;
    let onlyModules: string[] = body.onlyModules ?? old?.onlyModules ?? [];
    let onlyCities = body.onlyCities ? [...new Set(body.onlyCities.map((c) => c.trim().toLowerCase()).filter(Boolean))] : (old?.onlyCities ?? []);
    if (admin) assertCanManage(request, user);
    else {
      const mine = (await accessOf(request))!;
      const team = teamOf(grants, me);
      if (userId.equals(me)) throw new AppError("FORBIDDEN", "You can't do this to your own account.");
      if (user.roles?.admin) throw new AppError("FORBIDDEN", "Admins can't be changed here.");
      if (old && !team.has(userId.toHexString())) throw new AppError("FORBIDDEN", "They are not in your team.");
      if (body.permissions.some((p) => !mine.permissions.includes(p))) throw new AppError("FORBIDDEN", "You can only give access you have yourself.");
      if (body.leads !== undefined && body.leads !== !!old?.leads) throw new AppError("FORBIDDEN", "Only an admin can choose department heads.");
      leads = !!old?.leads;
      managerId ??= me;
      if (!managerId.equals(me) && !team.has(managerId.toHexString())) throw new AppError("FORBIDDEN", "Pick a manager from your own team.");
      if (mine.onlyModules.length) {
        if (!onlyModules.length) onlyModules = mine.onlyModules;
        if (onlyModules.some((m) => !mine.onlyModules.includes(m))) throw new AppError("FORBIDDEN", "You can only give access to modules you work on.");
      }
      if (mine.onlyCities.length) {
        if (!onlyCities.length) onlyCities = mine.onlyCities;
        if (onlyCities.some((c) => !mine.onlyCities.includes(c))) throw new AppError("FORBIDDEN", "You can only give access to cities you work on.");
      }
    }
    if (managerId) {
      const boss = managerId;
      if (boss.equals(userId) || teamOf(grants, userId).has(boss.toHexString())) throw new AppError("VALIDATION_FAILED", "They can't report to themselves or to someone below them.");
      const known = grants.some((g) => g.userId.equals(boss) && g.status === "active") || (await database.users.countDocuments({ _id: boss, "roles.admin": true })) > 0;
      if (!known) throw new AppError("VALIDATION_FAILED", "Their manager must be on the Ruxstar team.");
    }
    const change = { title: body.title.trim(), permissions: [...body.permissions] as string[], managerId: managerId?.toHexString() ?? null, leads, onlyModules, onlyCities };
    return { label: `Staff access for ${user.name || "a team member"}`, module: "ruxstar", change };
  }

  async function save(target: string, change: Awaited<ReturnType<typeof prepare>>["change"], by: By): Promise<WithId<RuxstarStaffDoc>> {
    const database = db();
    const userId = new ObjectId(target);
    const { title, permissions, leads, onlyModules, onlyCities } = change;
    const managerId = change.managerId ? new ObjectId(change.managerId) : null;
    const modules = [...new Set(permissions.map((p) => p.split(".")[0]!))];

    const saved = await database.transaction(async (session) => {
      const now = new Date();
      const before = await database.ruxstarStaff.findOne({ userId }, { session });
      // Optional fields are written only when they say something, so older grants stay as they are.
      const change = {
        title,
        permissions,
        modules,
        status: "active" as const,
        ...(managerId || before?.managerId ? { managerId } : {}),
        ...(leads || before?.leads ? { leads } : {}),
        ...(onlyModules.length || before?.onlyModules?.length ? { onlyModules } : {}),
        ...(onlyCities.length || before?.onlyCities?.length ? { onlyCities } : {}),
      };
      const diff = before ? diffOf(before, change) : { title: { from: null, to: title }, permissions: { from: null, to: permissions } };
      if (before && !Object.keys(diff).length) return before;
      let after: WithId<RuxstarStaffDoc>;
      if (before) {
        after = (await database.ruxstarStaff.findOneAndUpdate(
          { _id: before._id },
          { $set: { ...change, grantedBy: by.userId, updatedAt: now } },
          { session, returnDocument: "after" },
        ))!;
      } else {
        after = { _id: new ObjectId(), userId, ...change, grantedBy: by.userId, ...stamp(now) };
        await database.ruxstarStaff.insertOne(after, { session });
      }
      await database.users.updateOne({ _id: userId }, { $set: { "roles.ruxstarStaff": true, updatedAt: now } }, { session });
      await writeAudit(
        database,
        {
          actor: by.actor,
          scope: { module: "ruxstar" },
          action: before?.status === "active" ? "staff.update" : "staff.grant",
          target: { type: "user", id: userId },
          diff,
          ip: by.ip,
        },
        session,
      );
      return after;
    });

    app.authCache.forget(userId);
    return saved;
  }

  secondPerson.staff = {
    permission: null,
    prepare: (request, target, change) => prepare(request, target, change as Static<typeof StaffBody>),
    async before(target) {
      const g = await db().ruxstarStaff.findOne({ userId: new ObjectId(target), status: "active" });
      return {
        title: g?.title ?? null,
        permissions: g?.permissions ?? [],
        managerId: g?.managerId?.toHexString() ?? null,
        leads: !!g?.leads,
        onlyModules: g?.onlyModules ?? [],
        onlyCities: g?.onlyCities ?? [],
      };
    },
    async apply(target, change, by) {
      await save(target, change as Parameters<typeof save>[1], by);
    },
  };

  app.get(
    "/staff",
    {
      preHandler: requireStaffLead,
      schema: {
        tags: ["ruxstar"],
        summary: "Ruxstar staff, active first",
        description: "A department head sees only the people below them.",
        response: { 200: StaffList, ...Errors },
        security,
      },
    },
    async (request) => {
      const grants = await db().ruxstarStaff.find({}).sort({ status: 1, updatedAt: -1 }).limit(200).toArray();
      const auth = request.auth!;
      const team = auth.roles.admin ? null : teamOf(grants, auth.userId);
      return page(request, await present(team ? grants.filter((g) => team.has(g.userId.toHexString())) : grants), null);
    },
  );

  app.put(
    "/staff/:userId",
    {
      preHandler: [requireStaffLead, idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Make someone Ruxstar staff, or change their title and permissions",
        description: "Also brings back staff who were removed. A department head can give only access they have, to people below them.",
        params: StaffParams,
        body: StaffBody,
        response: { 200: StaffOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { change } = await prepare(request, request.params.userId, request.body);
      askSecondPerson(request);
      const saved = await save(request.params.userId, change, byOf(request));
      return ok(request, (await present([saved]))[0]!);
    },
  );

  app.delete(
    "/staff/:userId",
    {
      preHandler: [requireStaffLead, idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Remove someone from Ruxstar staff",
        description: "They lose console access at once. Their account stays as it is. Anyone reporting to them moves to their manager.",
        params: StaffParams,
        response: { 200: StaffOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const database = db();
      const userId = new ObjectId(request.params.userId);
      const actor = actorOf(request);
      if (!request.auth!.roles.admin) {
        const grants = await database.ruxstarStaff.find({}, { projection: { userId: 1, managerId: 1 } }).toArray();
        if (!teamOf(grants, request.auth!.userId).has(userId.toHexString())) throw new AppError("FORBIDDEN", "They are not in your team.");
      }
      const saved = await database.transaction(async (session) => {
        const now = new Date();
        const after = await database.ruxstarStaff.findOneAndUpdate(
          { userId, status: "active" },
          { $set: { status: "revoked", updatedAt: now } },
          { session, returnDocument: "after" },
        );
        if (!after) throw new AppError("NOT_FOUND", "They are not on the Ruxstar staff.");
        await database.ruxstarStaff.updateMany({ managerId: userId }, { $set: { managerId: after.managerId ?? null, updatedAt: now } }, { session });
        await database.users.updateOne({ _id: userId }, { $set: { "roles.ruxstarStaff": false, updatedAt: now } }, { session });
        await writeAudit(
          database,
          {
            actor,
            scope: { module: "ruxstar" },
            action: "staff.revoke",
            target: { type: "user", id: userId },
            diff: { status: { from: "active", to: "revoked" } },
            ip: request.ip,
          },
          session,
        );
        return after;
      });
      app.authCache.forget(userId);
      return ok(request, (await present([saved]))[0]!);
    },
  );
};

export default staff;
