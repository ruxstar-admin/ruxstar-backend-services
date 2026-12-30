import type { FastifyRequest } from "fastify";
import { ObjectId, type ClientSession, type WithId } from "mongodb";
import type { Static } from "typebox";
import { requireDatabase } from "../../platform/context.js";
import type { Database, EventDoc, EventScanDoc, EventStaffDoc, EventStaffPermission, EventTicketDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import type { ExitResult, ScanResult } from "./contracts.js";
import { dayOf, daysOf, managesCommunity } from "./rules.js";

type Scan = Omit<Static<typeof ScanResult>, "counts">;
type Exit = Omit<Static<typeof ExitResult>, "counts">;

export const ALL_STAFF_PERMISSIONS: EventStaffPermission[] = ["scan.entry", "scan.exit", "counts", "guests", "sales", "refunds", "staff"];
/** These show people's details or move money, so the person must be verified. */
export const NEED_KYC: EventStaffPermission[] = ["guests", "refunds"];
const DAY_MS = 24 * 60 * 60_000;

const time = (at: Date) => at.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
export const dayAndTime = (at: Date) =>
  at.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const date = (day: string) =>
  new Date(`${day}T12:00:00+05:30`).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });

// Who may do what.

export interface Desk {
  event: WithId<EventDoc>;
  role: "owner" | "team";
  can: EventStaffPermission[];
  /** Set for someone added to this event only. */
  staff: WithId<EventStaffDoc> | null;
  verified: boolean;
}

/** Runs the event: the business's owner, or a community's admins and posters. */
async function runs(db: Database, event: EventDoc, userId: ObjectId): Promise<boolean> {
  if (event.community) return managesCommunity(db, event.community.id, userId);
  const business = await db.businesses.findOne({ _id: event.businessId! }, { projection: { ownerId: 1, suspension: 1 } });
  if (!business) throw new AppError("NOT_FOUND", "Event not found.");
  const owner = business.ownerId.equals(userId);
  if (business.suspension && owner) throw new AppError("BUSINESS_SUSPENDED");
  if (business.suspension) throw new AppError("NOT_FOUND", "Event not found.");
  return owner;
}

/**
 * What the person may do at the event, or why not. `need` is any one of these. Someone added to the event works only
 * between their times; the business's team works at all its events.
 */
export async function gateAccess(
  request: FastifyRequest,
  id: string,
  need: EventStaffPermission[],
  { setup = false }: { setup?: boolean } = {},
): Promise<Desk> {
  const db = requireDatabase(request.server.db);
  const auth = request.auth!;
  const event = await db.events.findOne({ _id: new ObjectId(id) });
  if (!event || (event.status === "draft" && !setup)) throw new AppError("NOT_FOUND", "Event not found.");
  const verified = auth.kyc.base === "approved";
  let desk: Desk | null = null;
  if (await runs(db, event, auth.userId)) desk = { event, role: "owner", can: ALL_STAFF_PERMISSIONS, staff: null, verified: true };
  if (!desk) {
    const staff = await db.eventStaff.findOne({ eventId: event._id, userId: auth.userId, status: "active", current: true });
    if (staff) {
      const now = new Date();
      if (staff.until && staff.until <= now) throw new AppError("FORBIDDEN", `Your access to this event ended at ${dayAndTime(staff.until)}.`);
      if (staff.from && staff.from > now && need.length) throw new AppError("FORBIDDEN", `Your shift starts at ${dayAndTime(staff.from)}.`);
      desk = { event, role: "team", can: staff.permissions, staff, verified };
    }
  }
  if (!desk && event.businessId) {
    const place = await db.employments.findOne({ businessId: event.businessId, userId: auth.userId, status: "active", current: true });
    if (place) desk = { event, role: "team", can: teamCan(place.permissions), staff: null, verified };
  }
  if (!desk) throw new AppError("NOT_FOUND", "Event not found.");
  const allowed = need.filter((p) => desk.can.includes(p));
  if (need.length && !allowed.length) throw new AppError("FORBIDDEN", "The organiser hasn't given you this.");
  if (need.length && !desk.verified && allowed.every((p) => NEED_KYC.includes(p))) {
    throw new AppError("KYC_REQUIRED", need.includes("guests") ? "Get verified to see the guest list." : "Get verified to give refunds.");
  }
  if (event.online && need.length && need.every((p) => p === "scan.entry" || p === "scan.exit")) {
    throw new AppError("CONFLICT", "Online events have no tickets to scan.");
  }
  return desk;
}

export const teamCan = (permissions: string[]): EventStaffPermission[] => [
  ...(permissions.includes("tickets.scan") ? (["scan.entry", "scan.exit", "counts"] as const) : []),
  ...(permissions.includes("tickets.guests") ? (["guests"] as const) : []),
];

export const canSeeGuests = (desk: Pick<Desk, "can" | "verified">) => desk.can.includes("guests") && desk.verified;

/** The gate a scan counts at: the one the person is assigned to, or the one they picked. */
export function gateOf({ event, staff }: Pick<Desk, "event" | "staff">, picked: string | null | undefined): string | null {
  const gates = event.gate?.gates ?? [];
  const name = (id: string) => gates.find((g) => g.id === id)?.name ?? "your gate";
  if (staff?.gateId) {
    if (picked && picked !== staff.gateId) throw new AppError("FORBIDDEN", `You can scan only at ${name(staff.gateId)}.`);
    return staff.gateId;
  }
  if (picked && !gates.some((g) => g.id === picked)) throw new AppError("VALIDATION_FAILED", "That gate isn't there any more. Pick another.", [{ path: "body/gateId", message: "Unknown gate" }]);
  return picked ?? null;
}

/** A gate from a phone that was offline: one that's gone, or not theirs, falls back instead of losing the scan. */
export function syncGate(desk: Pick<Desk, "event" | "staff">, picked: string | null | undefined): string | null {
  if (desk.staff?.gateId) return desk.staff.gateId;
  return picked && desk.event.gate?.gates.some((g) => g.id === picked) ? picked : null;
}

export const gateSetup = (event: Pick<EventDoc, "gate">) => ({
  gates: event.gate?.gates ?? [],
  exits: event.gate?.exits ?? false,
  reentry: event.gate?.reentry ?? false,
});

// Scanning.

/**
 * The day an entry counts on. With exits scanned, an event shorter than a day is one session, so passing midnight doesn't
 * make everyone inside new again.
 */
export function entryDay(event: Pick<EventDoc, "startsAt" | "endsAt" | "gate">, at: Date): string {
  if (event.gate?.exits && event.endsAt.getTime() - event.startsAt.getTime() < DAY_MS && at >= event.startsAt) return dayOf(event.startsAt);
  return dayOf(at);
}

export async function deskCounts(db: Database, event: Pick<EventDoc, "startsAt" | "endsAt" | "gate"> & { _id: ObjectId }) {
  const [tickets, inToday] = await Promise.all([
    db.eventTickets.countDocuments({ eventId: event._id, status: "valid" }),
    db.eventTickets.countDocuments({ eventId: event._id, status: "valid", "checkIns.day": entryDay(event, new Date()) }),
  ]);
  return { tickets, inToday };
}

export const scanTicket = (t: EventTicketDoc) => ({ id: t._id.toHexString(), name: t.holder.name, tier: t.tierName, team: t.team, code: t.code });

interface How {
  by: ObjectId;
  manual: boolean;
  gateId?: string | null;
  at?: Date;
  offline?: boolean;
}

export const scanLog = (event: WithId<EventDoc>, ticket: EventTicketDoc | null, how: How, kind: EventScanDoc["kind"], reason: string | null = null): EventScanDoc => {
  const at = how.at ?? new Date();
  return {
    _id: new ObjectId(),
    eventId: event._id,
    ticketId: ticket?._id ?? null,
    name: ticket?.holder.name ?? null,
    gateId: how.gateId ?? null,
    by: how.by,
    kind,
    reason,
    manual: how.manual,
    offline: how.offline ?? false,
    day: entryDay(event, at),
    at,
    receivedAt: new Date(),
  };
};

/** Moves a ticket in or out and logs it, together. False when someone else moved it first. */
const move = (db: Database, ticket: EventTicketDoc, filter: object, update: object, log: EventScanDoc) =>
  db.transaction(async (session: ClientSession) => {
    const res = await db.eventTickets.updateOne({ _id: ticket._id, ...filter }, update, { session });
    if (!res.modifiedCount) return false;
    await db.eventScans.insertOne(log, { session });
    return true;
  });

export const enter = (db: Database, event: WithId<EventDoc>, ticket: EventTicketDoc, how: How) => {
  const log = scanLog(event, ticket, how, "entry");
  const gateId = how.gateId ?? null;
  return move(
    db,
    ticket,
    { status: "valid", "checkIns.day": { $ne: log.day } },
    {
      $push: { checkIns: { day: log.day, at: log.at, by: how.by, manual: how.manual, offline: log.offline, gateId } },
      $set: { inside: { in: true, at: log.at, gateId }, updatedAt: new Date() },
    },
    log,
  );
};
export const comeBack = (db: Database, event: WithId<EventDoc>, ticket: EventTicketDoc, how: How) => {
  const log = scanLog(event, ticket, how, "reentry");
  return move(
    db,
    ticket,
    { status: "valid", "checkIns.day": log.day, "inside.in": false, "inside.at": { $lt: log.at } },
    { $set: { inside: { in: true, at: log.at, gateId: how.gateId ?? null }, updatedAt: new Date() } },
    log,
  );
};
export const leave = (db: Database, event: WithId<EventDoc>, ticket: EventTicketDoc, how: How) => {
  const log = scanLog(event, ticket, how, "exit");
  // Let in before exits were turned on: there's an entry but nothing says where they are, so they're inside.
  return move(
    db,
    ticket,
    { $or: [{ "inside.in": true, "inside.at": { $lt: log.at } }, { inside: { $exists: false }, "checkIns.0": { $exists: true } }] },
    { $set: { inside: { in: false, at: log.at, gateId: how.gateId ?? null }, updatedAt: new Date() } },
    log,
  );
};

const gateName = (event: EventDoc, id: string | null | undefined) => (id ? event.gate?.gates.find((g) => g.id === id)?.name : undefined);

/**
 * One check-in a day. Without exits, coming back the same day is amber and allowed. With exits, a second entry while inside
 * is refused, and coming back needs an exit first and an event that allows it. Another event's ticket, a day the event isn't
 * on, or a cancelled ticket is red. Every scan is logged.
 */
export async function checkIn(db: Database, event: WithId<EventDoc>, ticket: EventTicketDoc | null, how: How): Promise<Scan> {
  const at = how.at ?? new Date();
  const refuse = async (result: Scan["result"], message: string, kind: "duplicate" | "refused" = "refused", firstAt: Date | null = null): Promise<Scan> => {
    const own = ticket?.eventId.equals(event._id) ? ticket : null;
    await db.eventScans.insertOne(scanLog(event, own, how, kind, message));
    return { result, ticket: ticket ? scanTicket(ticket) : null, firstAt: firstAt?.toISOString() ?? null, message, admit: kind === "duplicate" && !event.gate?.exits };
  };
  if (!ticket) return refuse("unknown", "Not a Ruxstar ticket.");
  if (!ticket.eventId.equals(event._id)) {
    const other = await db.events.findOne({ _id: ticket.eventId }, { projection: { title: 1 } });
    return refuse("wrong_event", `This ticket is for ${other?.title ?? "another event"}.`);
  }
  if (ticket.status !== "valid") return refuse("cancelled", ticket.status === "cancelled" ? "This ticket was cancelled." : "This ticket isn't paid for.");
  const day = entryDay(event, at);
  const days = daysOf(event);
  if (!days.includes(day)) {
    const on = days.length === 1 ? date(days[0]!) : `${date(days[0]!)} to ${date(days.at(-1)!)}`;
    return refuse("wrong_day", `Not today. This event is on ${on}.`);
  }
  const ok = (message: string): Scan => ({ result: "ok", ticket: scanTicket(ticket), firstAt: null, message, admit: true });
  const again = async (t: EventTicketDoc): Promise<Scan> => {
    const first = t.checkIns.find((c) => c.day === day)!;
    const gate = gateName(event, first.gateId);
    if (event.gate?.exits && t.inside?.in === false) {
      if (!event.gate.reentry) return refuse("inside", `They left at ${time(t.inside.at)}. This event doesn't allow coming back in.`, "duplicate", first.at);
      if (await comeBack(db, event, t, { ...how, at })) return ok(`Welcome back, ${t.holder.name}.`);
    }
    return refuse("inside", `Already inside since ${time(first.at)}${gate ? `, through ${gate}` : ""}.`, "duplicate", first.at);
  };
  if (ticket.checkIns.some((c) => c.day === day)) return again(ticket);
  if (await enter(db, event, ticket, { ...how, at })) return ok(`Welcome, ${ticket.holder.name}.`);
  const now = await db.eventTickets.findOne({ _id: ticket._id });
  if (now?.checkIns.some((c) => c.day === day)) return again(now);
  return refuse("cancelled", "This ticket was cancelled.");
}

/** Records someone leaving. Only for events that scan exits. */
export async function checkOut(db: Database, event: WithId<EventDoc>, ticket: EventTicketDoc | null, how: How): Promise<Exit> {
  if (!event.gate?.exits) throw new AppError("CONFLICT", "This event doesn't scan people out. The organiser can turn it on.");
  const refuse = async (result: Exit["result"], message: string): Promise<Exit> => {
    await db.eventScans.insertOne(scanLog(event, ticket?.eventId.equals(event._id) ? ticket : null, how, "refused", message));
    return { result, ticket: ticket ? scanTicket(ticket) : null, message };
  };
  if (!ticket) return refuse("unknown", "Not a Ruxstar ticket.");
  if (!ticket.eventId.equals(event._id)) return refuse("wrong_event", "This ticket is for another event.");
  if (await leave(db, event, ticket, how)) return { result: "ok", ticket: scanTicket(ticket), message: `Goodbye, ${ticket.holder.name}.` };
  return refuse("not_inside", "They aren't marked as inside.");
}
