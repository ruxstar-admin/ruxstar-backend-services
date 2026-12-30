import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type WithId } from "mongodb";
import { randomUUID } from "node:crypto";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type EventDoc, type EventStaffDoc, type EventStaffPermission, type UserDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { notifyEvent } from "../notifications/notify.js";
import { Done } from "../social/contracts.js";
import { blockBetween } from "../social/relations.js";
import {
  AddStaffBody,
  ChangeStaffBody,
  DutyBody,
  EventInviteList,
  EventParams,
  EventStaffList,
  EventStaffOne,
  GateSetupBody,
  GateSetupOne,
  InviteParams,
  StaffHistoryList,
  StaffParams,
  type EventStaffView,
} from "./contracts.js";
import { ALL_STAFF_PERMISSIONS, dayAndTime, gateAccess, gateSetup, NEED_KYC, type Desk } from "./gate.js";
import { auditScope, ended } from "./rules.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const MAX_STAFF = 100;
/** A phone at the gate asks for its event every 10 seconds or so. */
export const SIGNED_IN_MS = 3 * 60_000;

const LABELS: Record<EventStaffPermission, string> = {
  "scan.entry": "Scan entry",
  "scan.exit": "Scan exit",
  counts: "See live counts",
  guests: "See guest list",
  sales: "See sales",
  refunds: "Give refunds",
  staff: "Manage staff",
};
const ordered = (permissions: EventStaffPermission[]) => ALL_STAFF_PERMISSIONS.filter((p) => permissions.includes(p));
export const personName = (user: Pick<UserDoc, "name" | "username"> | null | undefined) => user?.name || (user?.username ? `@${user.username}` : "Someone");

/** The people an organiser adds to one event, what each may do there, and its gates. */
const staffRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const audit = (request: FastifyRequest, event: WithId<EventDoc>, action: string, target: { type: string; id: ObjectId }, diff = {}) =>
    writeAudit(db(), { actor: actorOf(request), scope: auditScope(event), action, target, diff, ip: request.ip });

  /** Someone managing staff changes only people with no more access than they have, and never themselves. */
  const mayChange = (desk: Desk, staff: EventStaffDoc) =>
    desk.role === "owner" ||
    Boolean(
      desk.staff &&
        !staff.userId.equals(desk.staff.userId) &&
        staff.permissions.every((p) => desk.can.includes(p)) &&
        (!desk.staff.gateId || staff.gateId === desk.staff.gateId),
    );

  async function views(desk: Desk, docs: WithId<EventStaffDoc>[]): Promise<EventStaffView[]> {
    const [users, scans] = await Promise.all([
      db().users.find({ _id: { $in: docs.map((d) => d.userId) } }, { projection: { name: 1, username: 1, avatar: 1, kyc: 1 } }).toArray(),
      db()
        .eventScans.aggregate<{ _id: { by: ObjectId; kind: string }; n: number }>([
          { $match: { eventId: desk.event._id } },
          { $group: { _id: { by: "$by", kind: "$kind" }, n: { $sum: 1 } } },
        ])
        .toArray(),
    ]);
    const now = Date.now();
    return docs.map((d) => {
      const user = users.find((u) => u._id.equals(d.userId));
      const count = (...kinds: string[]) => scans.filter((s) => s._id.by.equals(d.userId) && kinds.includes(s._id.kind)).reduce((sum, s) => sum + s.n, 0);
      return {
        id: d._id.toHexString(),
        person: { id: d.userId.toHexString(), name: personName(user), username: user?.username ?? null, avatar: user?.avatar ?? null },
        status: d.status === "invited" ? "invited" : "active",
        permissions: d.permissions,
        gateId: d.gateId,
        from: d.from?.toISOString() ?? null,
        until: d.until?.toISOString() ?? null,
        needsVerification: user?.kyc?.base !== "approved" && d.permissions.some((p) => NEED_KYC.includes(p)),
        signedIn: d.status === "active" && !!d.seenAt && now - d.seenAt.getTime() < SIGNED_IN_MS,
        dutySince: d.dutySince?.toISOString() ?? null,
        scans: { let: count("entry", "reentry"), out: count("exit"), duplicates: count("duplicate"), refused: count("refused") },
        canChange: mayChange(desk, d),
      };
    });
  }

  /** What was asked for, checked against the event's gates and against what the person giving it has. */
  function terms(desk: Desk, input: { permissions: EventStaffPermission[]; gateId: string | null; from: Date | null; until: Date | null }) {
    const wrong = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path: `body/${path}`, message }]);
    const permissions = ordered(input.permissions);
    const extra = permissions.find((p) => !desk.can.includes(p));
    if (extra) throw new AppError("FORBIDDEN", `You can't give “${LABELS[extra]}”, because you don't have it yourself.`);
    if (input.gateId && !desk.event.gate?.gates.some((g) => g.id === input.gateId)) throw wrong("gateId", "That gate isn't there any more. Pick another.");
    if (input.from && input.until && input.until <= input.from) throw wrong("until", "The end must be after the start.");
    const mine = desk.role === "owner" ? null : desk.staff;
    if (mine?.gateId && input.gateId !== mine.gateId) throw wrong("gateId", "You can add people only at your own gate.");
    if (mine?.until && (!input.until || input.until > mine.until)) throw wrong("until", `Their access can't go past yours, ${dayAndTime(mine.until)}.`);
    return { permissions, gateId: input.gateId, from: input.from, until: input.until };
  }
  const dateOf = (value: string | null | undefined) => (value ? new Date(value) : null);

  async function staffOf(desk: Desk, id: string) {
    const doc = await db().eventStaff.findOne({ _id: new ObjectId(id), eventId: desk.event._id, current: true });
    if (!doc) throw new AppError("NOT_FOUND", "This person isn't on the event's staff any more.");
    return doc;
  }
  const changeable = async (desk: Desk, id: string) => {
    const doc = await staffOf(desk, id);
    if (!mayChange(desk, doc)) throw new AppError("FORBIDDEN", "Only the organiser can change this person.");
    return doc;
  };

  app.put(
    "/:id/gate",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Set the event's gates, and whether people are scanned out and may come back. Its organiser only.",
        description: "Replaces the list: keep a gate's id to rename it. A gate with staff assigned can't be removed until they're moved.",
        params: EventParams,
        body: GateSetupBody,
        response: { 200: GateSetupOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event, role } = await gateAccess(request, request.params.id, [], { setup: true });
      if (role !== "owner") throw new AppError("FORBIDDEN", "Only the organiser can change the gates.");
      if (event.online) throw new AppError("CONFLICT", "Online events have no gates.");
      const old = event.gate?.gates ?? [];
      const gates = request.body.gates.map((g) => ({ id: old.some((o) => o.id === g.id) ? g.id! : randomUUID().slice(0, 8), name: g.name.trim() }));
      const names = gates.map((g) => g.name.toLowerCase());
      if (names.some((n) => !n) || new Set(names).size !== names.length) {
        throw new AppError("VALIDATION_FAILED", "Give each gate its own name.", [{ path: "body/gates", message: "Repeated or empty" }]);
      }
      const gone = old.filter((o) => !gates.some((g) => g.id === o.id));
      const busy = gone.length ? await db().eventStaff.findOne({ eventId: event._id, current: true, gateId: { $in: gone.map((g) => g.id) } }) : null;
      if (busy) throw new AppError("CONFLICT", `Someone is assigned to ${gone.find((g) => g.id === busy.gateId)!.name}. Move them to another gate first.`);
      const gate = { gates, exits: request.body.exits, reentry: request.body.exits && request.body.reentry };
      await db().events.updateOne({ _id: event._id }, { $set: { gate, updatedAt: new Date() } });
      await audit(request, event, "event.gate", { type: "event", id: event._id }, diffOf({ gate: gateSetup(event) }, { gate }));
      return ok(request, gate);
    },
  );

  app.get(
    "/:id/staff",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "The event's staff, with who is on duty and what each scanned",
        params: EventParams,
        response: { 200: EventStaffList, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["staff"], { setup: true });
      const docs = await db().eventStaff.find({ eventId: desk.event._id, current: true }).sort({ status: 1, createdAt: 1 }).toArray();
      return page(request, await views(desk, docs), null);
    },
  );

  app.post(
    "/:id/staff",
    {
      preHandler: [requireAuth, idempotent],
      schema: {
        tags: ["events"],
        summary: "Add someone to the event by their username",
        description: "They get an invite and can do nothing until they accept. Someone on the staff can give only what they have themselves.",
        params: EventParams,
        body: AddStaffBody,
        response: { 201: EventStaffOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const desk = await gateAccess(request, request.params.id, ["staff"], { setup: true });
      const { event } = desk;
      if (event.status === "cancelled" || ended(event)) throw new AppError("CONFLICT", "This event is over, so it can't take new staff.");
      const { body } = request;
      const username = body.username.trim().replace(/^@/, "").toLowerCase();
      const user = await db().users.findOne({ username, status: "active" }, { projection: { name: 1, username: 1 } });
      const field = (message: string) => [{ path: "body/username", message }];
      if (!user) throw new AppError("NOT_FOUND", "There's no one with this username.", field("Not found"));
      const runsIt = event.community
        ? await db().communityMembers.findOne({ communityId: event.community.id, userId: user._id, role: { $in: ["admin", "poster"] } })
        : event.vendorId?.equals(user._id);
      if (runsIt) throw new AppError("CONFLICT", "They run this event, so they can do everything already.", field("Organiser"));
      if (await blockBetween(db(), request.auth!.userId, user._id)) throw new AppError("FORBIDDEN", "You can't add this person.", field("Blocked"));
      if ((await db().eventStaff.countDocuments({ eventId: event._id, current: true })) >= MAX_STAFF) {
        throw new AppError("CONFLICT", `An event holds up to ${MAX_STAFF} staff. Remove someone first.`);
      }
      const now = new Date();
      const doc: EventStaffDoc = {
        _id: new ObjectId(),
        eventId: event._id,
        userId: user._id,
        status: "invited",
        current: true,
        ...terms(desk, { permissions: body.permissions, gateId: body.gateId ?? null, from: dateOf(body.from), until: dateOf(body.until) }),
        addedBy: request.auth!.userId,
        respondedAt: null,
        endedAt: null,
        dutySince: null,
        seenAt: null,
        ...stamp(now),
      };
      try {
        await db().eventStaff.insertOne(doc);
      } catch (err) {
        if ((err as { code?: number }).code === 11000) throw new AppError("CONFLICT", `${personName(user)} is on the staff already, or has an invite.`, field("Already"));
        throw err;
      }
      await audit(request, event, "event_staff.add", { type: "event_staff", id: doc._id }, { permissions: { from: [], to: doc.permissions } });
      await notifyEvent(db(), app.log, {
        actor: request.auth!.userId,
        type: "event.updated",
        title: "Event staff invite",
        body: `${event.businessName} wants you on the staff of ${event.title}. Open Work to accept.`,
        to: [{ userId: user._id, link: { screen: "work", id: doc._id.toHexString() } }],
      });
      return reply.status(201).send(ok(request, (await views(desk, [doc]))[0]!));
    },
  );

  app.patch(
    "/:id/staff/:staffId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Change what someone may do, their gate or their times",
        description: "Send only what changes. It applies to their next scan.",
        params: StaffParams,
        body: ChangeStaffBody,
        response: { 200: EventStaffOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["staff"], { setup: true });
      const before = await changeable(desk, request.params.staffId);
      const { body } = request;
      const next = terms(desk, {
        permissions: body.permissions ?? before.permissions,
        gateId: body.gateId === undefined ? before.gateId : body.gateId,
        from: body.from === undefined ? before.from : dateOf(body.from),
        until: body.until === undefined ? before.until : dateOf(body.until),
      });
      const diff = diffOf({ permissions: before.permissions, gateId: before.gateId, from: before.from, until: before.until }, next);
      if (!Object.keys(diff).length) return ok(request, (await views(desk, [before]))[0]!);
      const after = await db().eventStaff.findOneAndUpdate(
        { _id: before._id, current: true, updatedAt: before.updatedAt },
        { $set: { ...next, updatedAt: new Date() } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT");
      await audit(request, desk.event, "event_staff.update", { type: "event_staff", id: before._id }, diff);
      if (after.status === "active") {
        await notifyEvent(db(), app.log, {
          actor: request.auth!.userId,
          type: "event.updated",
          title: `Your access changed: ${desk.event.title}`,
          body: after.permissions.map((p) => LABELS[p]).join(", "),
          to: [{ userId: after.userId, link: { screen: "work", id: after._id.toHexString() } }],
        });
      }
      return ok(request, (await views(desk, [after]))[0]!);
    },
  );

  app.delete(
    "/:id/staff/:staffId",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Remove someone from the event, or cancel their invite. Their access ends at once.",
        params: StaffParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const desk = await gateAccess(request, request.params.id, ["staff"], { setup: true });
      const doc = await changeable(desk, request.params.staffId);
      const now = new Date();
      const res = await db().eventStaff.updateOne(
        { _id: doc._id, current: true },
        { $set: { status: "removed", endedAt: now, dutySince: null, updatedAt: now }, $unset: { current: "" } },
      );
      if (res.modifiedCount) {
        await audit(request, desk.event, "event_staff.remove", { type: "event_staff", id: doc._id }, { permissions: { from: doc.permissions, to: [] } });
        if (doc.status === "active") {
          await notifyEvent(db(), app.log, {
            actor: request.auth!.userId,
            type: "event.updated",
            title: `You're off the staff of ${desk.event.title}`,
            body: "The organiser removed your access to this event.",
            to: [{ userId: doc.userId, link: { screen: "event", id: desk.event._id.toHexString() } }],
          });
        }
      }
      return ok(request, { done: true as const });
    },
  );

  app.get(
    "/:id/staff/history",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Who changed whose access, newest first",
        description: "The latest 100 changes.",
        params: EventParams,
        response: { 200: StaffHistoryList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { event } = await gateAccess(request, request.params.id, ["staff"], { setup: true });
      const places = await db().eventStaff.find({ eventId: event._id }, { projection: { userId: 1 } }).toArray();
      const logs = await db()
        .auditLogs.find({ "target.type": "event_staff", "target.id": { $in: places.map((p) => p._id) } })
        .sort({ at: -1 })
        .limit(100)
        .toArray();
      const ids = [...places.map((p) => p.userId), ...logs.flatMap((l) => (l.actor.id ? [l.actor.id] : []))];
      const users = await db().users.find({ _id: { $in: ids } }, { projection: { name: 1, username: 1 } }).toArray();
      const nameOf = (id: ObjectId | null | undefined) => personName(id ? users.find((u) => u._id.equals(id)) : null);
      const gate = (id: unknown) => event.gate?.gates.find((g) => g.id === id)?.name ?? "any gate";
      const list = (value: unknown) => (value as EventStaffPermission[]).map((p) => LABELS[p]).join(", ");
      const at = (value: unknown) => (value ? dayAndTime(new Date(value as string)) : "no limit");
      const what = (log: (typeof logs)[number]): string => {
        const { permissions, gateId, from, until } = log.diff;
        if (log.action === "event_staff.add") return `Added with ${list(permissions?.to ?? [])}`;
        if (log.action === "event_staff.remove") return "Removed";
        if (log.action === "event_staff.accept") return "Accepted";
        if (log.action === "event_staff.decline") return "Declined";
        if (log.action === "event_staff.leave") return "Left";
        return [
          permissions && `Can now: ${list(permissions.to)}`,
          gateId && `Gate: ${gate(gateId.to)}`,
          from && `Starts: ${at(from.to)}`,
          until && `Ends: ${at(until.to)}`,
        ]
          .filter(Boolean)
          .join(". ");
      };
      return page(
        request,
        logs.map((log) => ({
          id: log._id!.toHexString(),
          at: log.at.toISOString(),
          by: nameOf(log.actor.id),
          person: nameOf(places.find((p) => p._id.equals(log.target.id as ObjectId))?.userId),
          what: what(log),
        })),
        null,
      );
    },
  );

  // The person's side.

  app.get(
    "/invites",
    {
      preHandler: requireAuth,
      schema: { tags: ["events"], summary: "Events you're invited to work at", response: { 200: EventInviteList, ...Errors }, security },
    },
    async (request) => {
      const docs = await db().eventStaff.find({ userId: request.auth!.userId, status: "invited", current: true }).sort({ createdAt: -1 }).limit(50).toArray();
      const events = await db().events.find({ _id: { $in: docs.map((d) => d.eventId) }, status: { $ne: "cancelled" }, endsAt: { $gt: new Date() } }).toArray();
      return page(
        request,
        docs.flatMap((d) => {
          const event = events.find((e) => e._id.equals(d.eventId));
          if (!event) return [];
          return [
            {
              id: d._id.toHexString(),
              event: {
                id: event._id.toHexString(),
                title: event.title,
                startsAt: event.startsAt.toISOString(),
                endsAt: event.endsAt.toISOString(),
                venueName: event.venue?.name ?? (event.online ? "Online" : null),
                by: event.businessName,
              },
              permissions: d.permissions,
              gate: event.gate?.gates.find((g) => g.id === d.gateId)?.name ?? null,
              from: d.from?.toISOString() ?? null,
              until: d.until?.toISOString() ?? null,
            },
          ];
        }),
        null,
      );
    },
  );

  for (const answer of ["accept", "decline"] as const) {
    app.post(
      `/invites/:inviteId/${answer}`,
      {
        preHandler: requireAuth,
        schema: {
          tags: ["events"],
          summary: answer === "accept" ? "Join the event's staff" : "Turn the invite down",
          params: InviteParams,
          response: { 200: Done, ...Errors },
          security,
        },
      },
      async (request) => {
        const now = new Date();
        const mine = { _id: new ObjectId(request.params.inviteId), userId: request.auth!.userId };
        const doc = await db().eventStaff.findOneAndUpdate(
          { ...mine, status: "invited", current: true },
          answer === "accept"
            ? { $set: { status: "active", respondedAt: now, updatedAt: now } }
            : { $set: { status: "declined", respondedAt: now, endedAt: now, updatedAt: now }, $unset: { current: "" } },
          { returnDocument: "after" },
        );
        if (!doc) {
          const same = await db().eventStaff.findOne({ ...mine, status: answer === "accept" ? "active" : "declined" });
          if (same) return ok(request, { done: true as const });
          throw new AppError("NOT_FOUND", "This invite isn't open any more.");
        }
        const event = await db().events.findOne({ _id: doc.eventId });
        if (event) {
          await audit(request, event, `event_staff.${answer}`, { type: "event_staff", id: doc._id });
          const user = await db().users.findOne({ _id: doc.userId }, { projection: { name: 1, username: 1 } });
          await notifyEvent(db(), app.log, {
            actor: doc.userId,
            type: "event.updated",
            title: `${personName(user)} ${answer === "accept" ? "joined the staff" : "turned down your invite"}`,
            body: event.title,
            to: [
              {
                userId: doc.addedBy,
                link: event.vendorId?.equals(doc.addedBy) ? { screen: "vendor_event", id: event._id.toHexString() } : { screen: "event", id: event._id.toHexString() },
              },
            ],
          });
        }
        return ok(request, { done: true as const });
      },
    );
  }

  app.post(
    "/:id/duty",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["events"],
        summary: "Start or end your shift",
        description: "For people added to this event. The organiser sees who is on duty at each gate.",
        params: EventParams,
        body: DutyBody,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const { staff } = await gateAccess(request, request.params.id, request.body.on ? ALL_STAFF_PERMISSIONS : []);
      if (!staff) throw new AppError("CONFLICT", "Shifts are for people added to this event.");
      const now = new Date();
      await db().eventStaff.updateOne(
        { _id: staff._id, ...(request.body.on ? { dutySince: null } : {}) },
        { $set: { dutySince: request.body.on ? now : null, seenAt: now } },
      );
      return ok(request, { done: true as const });
    },
  );

  app.post(
    "/:id/leave",
    {
      preHandler: requireAuth,
      schema: { tags: ["events"], summary: "Leave the event's staff", params: EventParams, response: { 200: Done, ...Errors }, security },
    },
    async (request) => {
      const now = new Date();
      const doc = await db().eventStaff.findOneAndUpdate(
        { eventId: new ObjectId(request.params.id), userId: request.auth!.userId, status: "active", current: true },
        { $set: { status: "left", endedAt: now, dutySince: null, updatedAt: now }, $unset: { current: "" } },
      );
      if (!doc) throw new AppError("NOT_FOUND", "You're not on this event's staff.");
      const event = await db().events.findOne({ _id: doc.eventId });
      if (event) await audit(request, event, "event_staff.leave", { type: "event_staff", id: doc._id });
      return ok(request, { done: true as const });
    },
  );
};

export default staffRoutes;
