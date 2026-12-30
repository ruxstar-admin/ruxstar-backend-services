import type { FastifyInstance } from "fastify";
import { MongoServerError, ObjectId, type ClientSession, type Collection } from "mongodb";
import type { Database, InstitutionDoc, InstitutionShareDoc, LedgerEntryDoc, ShareRuleScope } from "../../platform/db.js";
import { endAmbassadorTerms } from "./ambassadors.js";
import { sweepExpiredInstitutionLinks } from "./college-sync.js";

const DAY_MS = 24 * 60 * 60_000;
const IST_MS = 330 * 60_000;
/** Each run looks this far behind where the last one stopped, for releases committed late; their share is booked once. */
const LOOKBACK_MS = 2 * DAY_MS;
const CHECKPOINT = "institutions.shares.scannedTo";

/** The month in India a moment falls in, like 2026-12. */
export const monthOf = (at: Date) => new Date(at.getTime() + IST_MS).toISOString().slice(0, 7);

export const institutionAccount = (id: ObjectId) => `institution:${id.toHexString()}`;

type SourceType = LedgerEntryDoc["source"]["type"];
type Sale = {
  _id: ObjectId;
  customerId: ObjectId;
  payment?: { paidAt?: Date | null } | null;
  /** The selling business; a print order names it `shopId`. */
  businessId?: ObjectId | null;
  shopId?: ObjectId;
};
/**
 * Where each kind of sale that earns a share is kept; every one names its buyer `customerId`. Event tickets earn none,
 * whoever runs the event: a community's pay the organiser's share to its institution instead.
 */
const SALES: Partial<Record<SourceType, (db: Database) => unknown>> = {
  pod_order: (db) => db.podOrders,
  coaching_order: (db) => db.coachingOrders,
  turf_booking: (db) => db.turfBookings,
  stay_reservation: (db) => db.staysReservations,
  shop_order: (db) => db.shopOrders,
  gig_order: (db) => db.gigOrders,
  salon_booking: (db) => db.apptBookings,
  clinic_booking: (db) => db.apptBookings,
  hall_booking: (db) => db.hallBookings,
  gym_membership: (db) => db.gymMemberships,
  grocery_order: (db) => db.shopOrders,
};
const salesOf = (db: Database, type: SourceType) => (SALES[type]?.(db) as Collection<Sale> | undefined) ?? null;

/** `events` names ticket earnings, and shares booked on tickets before they stopped earning one. */
export const MODULE_OF: Partial<Record<SourceType, string>> = {
  pod_order: "pod",
  event_order: "events",
  coaching_order: "coaching",
  turf_booking: "turf",
  stay_reservation: "stays",
  shop_order: "shop",
  gig_order: "gigs",
  salon_booking: "salon",
  clinic_booking: "clinic",
  hall_booking: "halls",
  gym_membership: "gym",
  grocery_order: "grocery",
};

/**
 * Who bought it, from which business, and when they paid: the gateway's payment line, or the sale's own record of it.
 * Null for sales that earn no share.
 */
async function purchaseOf(db: Database, source: LedgerEntryDoc["source"]): Promise<{ buyer: ObjectId; at: Date; businessId: ObjectId | null } | null> {
  const sales = salesOf(db, source.type);
  if (!sales) return null;
  const [sale, payment] = await Promise.all([
    sales.findOne({ _id: source.id }, { projection: { customerId: 1, payment: 1, businessId: 1, shopId: 1 } }),
    db.ledgerEntries.findOne({ txnId: `payment:${source.id.toHexString()}`, accountId: "gateway" }, { projection: { at: 1 } }),
  ]);
  const at = payment?.at ?? sale?.payment?.paidAt ?? null;
  return sale && at ? { buyer: sale.customerId, at, businessId: sale.businessId ?? sale.shopId ?? null } : null;
}

/** Most specific first; the institution's own share after all of them. */
const PRECEDENCE: ShareRuleScope[] = ["business", "pincode", "city", "state", "module"];

/** How a state or city is matched: lower case, single spaces. */
export const placeKey = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * The percent of Ruxstar's commission a purchase shares: the most specific console rule, active at `at`, matching the
 * selling business, its location or its module, or else the institution's own share. Rules are read as they were at
 * `at`, the commission's release, so a later scan of the same release decides the same way. A version also has to be
 * inside its own effective window. Location is the business's, as its vendor gave it. A share already booked is not
 * recomputed when a rule's dates or percent change.
 */
export async function rateFor(
  db: Database,
  institution: Pick<InstitutionDoc, "sharePercent">,
  sale: { module: string | null; businessId: ObjectId | null },
  at: Date,
): Promise<{ percent: number; rule: NonNullable<InstitutionShareDoc["rule"]> | null }> {
  const business = sale.businessId ? await db.businesses.findOne({ _id: sale.businessId }, { projection: { location: 1 } }) : null;
  const where = business?.location;
  const pincode = where?.pincode?.replace(/\D/g, "") ?? "";
  const wanted: { scope: ShareRuleScope; value: string }[] = [
    ...(business ? [{ scope: "business" as const, value: business._id.toHexString() }] : []),
    ...(pincode ? [{ scope: "pincode" as const, value: pincode }] : []),
    ...(where?.city ? [{ scope: "city" as const, value: placeKey(where.city) }] : []),
    ...(where?.state ? [{ scope: "state" as const, value: placeKey(where.state) }] : []),
    ...(sale.module ? [{ scope: "module" as const, value: sale.module }] : []),
  ];
  const rules = wanted.length
    ? await db.institutionShareRules
        .find({
          active: true,
          createdAt: { $lte: at },
          $and: [
            { $or: wanted },
            { $or: [{ endedAt: null }, { endedAt: { $gt: at } }] },
            { $or: [{ effectiveFrom: null }, { effectiveFrom: { $lte: at } }] },
            { $or: [{ effectiveTo: null }, { effectiveTo: { $gt: at } }] },
          ],
        })
        .toArray()
    : [];
  for (const scope of PRECEDENCE) {
    const rule = rules.find((r) => r.scope === scope);
    if (rule) return { percent: rule.percent, rule: { id: rule.ruleId, version: rule.version, scope: rule.scope, value: rule.value } };
  }
  return { percent: institution.sharePercent, rule: null };
}

const verifiedAt = (institution: InstitutionDoc, at: Date) =>
  institution.verifiedSpans.some((s) => s.from.getTime() <= at.getTime() && (!s.to || s.to.getTime() > at.getTime()));

/** Ledger lines moving `amount` between Ruxstar's withdrawable balance and the institution's pending one. */
function shareLines(txnId: string, kind: "inst_share" | "inst_clawback", institutionId: ObjectId, amount: number, at: Date): LedgerEntryDoc[] {
  return [
    { txnId, kind, accountId: "ruxstar", bucket: "withdrawable", signedPaise: -amount, source: { type: "institution", id: institutionId }, at },
    { txnId, kind, accountId: institutionAccount(institutionId), bucket: "pending", signedPaise: amount, source: { type: "institution", id: institutionId }, at },
  ];
}

async function book(db: Database, share: InstitutionShareDoc, lines: LedgerEntryDoc[]): Promise<boolean> {
  try {
    await db.transaction(async (session: ClientSession) => {
      await db.institutionShares.insertOne(share, { session });
      for (const line of lines) await db.ledgerEntries.insertOne(line, { session });
    });
    return true;
  } catch (err) {
    // Another run booked it first.
    if (err instanceof MongoServerError && err.code === 11000) return false;
    throw err;
  }
}

/**
 * The institution's share of Ruxstar's commission on one release, when the buyer was a linked student of a verified
 * institution when they paid, within its window from their first link to it. The platform fee is never shared.
 */
async function shareRelease(db: Database, entry: LedgerEntryDoc, now: Date): Promise<boolean> {
  const id = `inst-share:${entry.txnId}`;
  const commission = entry.commission ?? 0;
  if (commission <= 0 || (await db.institutionShares.findOne({ _id: id }, { projection: { _id: 1 } }))) return false;
  const purchase = await purchaseOf(db, entry.source);
  if (!purchase) return false;
  const link = await db.institutionStudents.findOne({
    userId: purchase.buyer,
    status: { $in: ["active", "ended"] },
    startAt: { $lte: purchase.at },
    $and: [
      { $or: [{ endAt: null }, { endAt: { $gt: purchase.at } }] },
      { $or: [{ courseEndAt: null }, { courseEndAt: { $exists: false } }, { courseEndAt: { $gt: purchase.at } }] },
    ],
  });
  if (!link) return false;
  const institution = await db.institutions.findOne({ _id: link.institutionId });
  if (!institution || !verifiedAt(institution, purchase.at)) return false;
  const first = await db.institutionStudents
    .find({ userId: purchase.buyer, institutionId: institution._id, startAt: { $type: "date" } })
    .sort({ startAt: 1 })
    .limit(1)
    .next();
  if (!first?.startAt || purchase.at.getTime() >= first.startAt.getTime() + institution.windowDays * DAY_MS) return false;
  const { percent, rule } = await rateFor(db, institution, { module: MODULE_OF[entry.source.type] ?? null, businessId: purchase.businessId }, entry.at);
  const amount = Math.floor((commission * percent) / 100);
  if (amount <= 0) return false;
  const share: InstitutionShareDoc = {
    _id: id,
    kind: "share",
    institutionId: institution._id,
    studentId: purchase.buyer,
    linkId: link._id,
    source: { type: entry.source.type, id: entry.source.id },
    txnId: entry.txnId,
    purchasedAt: purchase.at,
    commission,
    percent,
    rule,
    amount,
    month: monthOf(now),
    at: now,
    releasedAt: null,
  };
  return book(db, share, shareLines(id, "inst_share", institution._id, amount, now));
}

/**
 * A refund out of commission Ruxstar had already released takes the institution's part of it back, at the rate it was
 * shared, never more than is left of the shares on that sale. Refunds before a release need none: the release is smaller.
 */
async function clawBack(db: Database, entry: LedgerEntryDoc, now: Date): Promise<boolean> {
  const id = `inst-clawback:${entry.txnId}`;
  if (await db.institutionShares.findOne({ _id: id }, { projection: { _id: 1 } })) return false;
  const booked = await db.institutionShares.find({ "source.id": entry.source.id, kind: { $in: ["share", "clawback"] } }).sort({ at: 1 }).toArray();
  const first = booked.find((s) => s.kind === "share");
  const left = booked.reduce((sum, s) => sum + s.amount, 0);
  if (!first || left <= 0) return false;
  const refunded = Math.abs(entry.commission ?? entry.signedPaise);
  const amount = Math.min(left, Math.round((refunded * first.percent) / 100));
  if (amount <= 0) return false;
  const share: InstitutionShareDoc = {
    ...first,
    _id: id,
    kind: "clawback",
    txnId: entry.txnId,
    commission: -refunded,
    amount: -amount,
    month: monthOf(now),
    at: now,
    releasedAt: null,
  };
  return book(db, share, shareLines(id, "inst_clawback", first.institutionId, -amount, now));
}

/**
 * Months before this one still open: each institution's net of shares for the month becomes withdrawable. Ticket earnings
 * close with their month but move nothing: their money was withdrawable once each event ended.
 */
async function closeMonths(db: Database, now: Date): Promise<number> {
  const rows = await db.institutionShares
    .aggregate<{ _id: { institutionId: ObjectId; month: string }; net: number }>([
      { $match: { releasedAt: null, month: { $lt: monthOf(now) } } },
      { $group: { _id: { institutionId: "$institutionId", month: "$month" }, net: { $sum: { $cond: [{ $eq: ["$kind", "tickets"] }, 0, "$amount"] } } } },
    ])
    .toArray();
  let closed = 0;
  for (const { _id: key, net } of rows) {
    const statementId = `${key.institutionId.toHexString()}:${key.month}`;
    const txnId = `inst-release:${statementId}`;
    const lines: LedgerEntryDoc[] =
      net === 0
        ? []
        : (["pending", "withdrawable"] as const).map((bucket) => ({
            txnId,
            kind: "inst_release" as const,
            accountId: institutionAccount(key.institutionId),
            bucket,
            signedPaise: bucket === "pending" ? -net : net,
            source: { type: "institution" as const, id: key.institutionId },
            at: now,
          }));
    try {
      await db.transaction(async (session) => {
        await db.institutionStatements.insertOne({ _id: statementId, institutionId: key.institutionId, month: key.month, net, closedAt: now }, { session });
        for (const line of lines) await db.ledgerEntries.insertOne(line, { session });
        await db.institutionShares.updateMany({ institutionId: key.institutionId, month: key.month, releasedAt: null }, { $set: { releasedAt: now } }, { session });
      });
      closed++;
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    }
  }
  return closed;
}

/**
 * The daily institution job: shares Ruxstar's commission on releases since the last run with the buyers' institutions,
 * takes shares back after refunds of released money, and closes past months. Safe to repeat.
 */
export async function runInstitutionShares(app: FastifyInstance, db: Database, now = new Date()) {
  await sweepExpiredInstitutionLinks(db, app.log, now).catch((err: unknown) =>
    app.log.warn({ err: (err as Error).message }, "Expired institution links sweep failed"),
  );
  await endAmbassadorTerms(db, app.log, undefined, now).catch((err: unknown) => app.log.warn({ err: (err as Error).message }, "Ambassador terms not ended"));
  const saved = await db.platformSettings.findOne({ key: CHECKPOINT });
  let from: Date;
  if (saved?.value instanceof Date) from = new Date(saved.value.getTime() - LOOKBACK_MS);
  else {
    // Nothing bought before the first student link can earn a share.
    const first = await db.institutionStudents.find({ startAt: { $type: "date" } }).sort({ startAt: 1 }).limit(1).next();
    from = first?.startAt ?? now;
  }
  const lines = (kind: "release" | "refund") =>
    db.ledgerEntries.find({ accountId: "ruxstar", kind, at: { $gte: from, $lte: now }, bucket: "withdrawable" }).sort({ at: 1, _id: 1 });
  let shares = 0;
  let clawbacks = 0;
  for await (const entry of lines("release")) {
    try {
      if (await shareRelease(db, entry, now)) shares++;
    } catch (err) {
      app.log.warn({ err: (err as Error).message, txnId: entry.txnId }, "Institution share not booked; the next run retries it");
    }
  }
  for await (const entry of lines("refund")) {
    if (entry.signedPaise >= 0) continue;
    try {
      if (await clawBack(db, entry, now)) clawbacks++;
    } catch (err) {
      app.log.warn({ err: (err as Error).message, txnId: entry.txnId }, "Institution clawback not booked; the next run retries it");
    }
  }
  const closed = await closeMonths(db, now);
  await db.platformSettings.updateOne(
    { key: CHECKPOINT },
    { $set: { value: now, updatedAt: now, updatedBy: null }, $setOnInsert: { _id: new ObjectId(), createdAt: now, schemaVersion: 1 } },
    { upsert: true },
  );
  return { shares, clawbacks, closed };
}

/** What the institution has pending, available and paid out. */
export async function balancesOf(db: Database, institutionId: ObjectId) {
  const [ledger, paid] = await Promise.all([
    db.ledgerEntries
      .aggregate<{ _id: "pending" | "withdrawable"; total: number }>([
        { $match: { accountId: institutionAccount(institutionId) } },
        { $group: { _id: "$bucket", total: { $sum: "$signedPaise" } } },
      ])
      .toArray(),
    db.institutionPayouts.aggregate<{ total: number }>([{ $match: { institutionId } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
  ]);
  const sum = (bucket: "pending" | "withdrawable") => ledger.find((r) => r._id === bucket)?.total ?? 0;
  return { pending: sum("pending"), available: sum("withdrawable"), paidOut: paid[0]?.total ?? 0 };
}

type Totals = { shares: number; clawbacks: number; tickets: number; net: number; count: number };
const totalsOf = (rows: Pick<InstitutionShareDoc, "kind" | "amount">[]): Totals => {
  const sum = (keep: (r: Pick<InstitutionShareDoc, "kind" | "amount">) => boolean) => rows.filter(keep).reduce((s, r) => s + r.amount, 0);
  const shares = sum((r) => r.kind !== "tickets" && r.amount > 0);
  const clawbacks = -sum((r) => r.kind !== "tickets" && r.amount < 0);
  const tickets = sum((r) => r.kind === "tickets");
  return { shares, clawbacks, tickets, net: shares - clawbacks + tickets, count: rows.length };
};

/** Every month with shares or ticket earnings, newest first, with its totals. */
export async function statementMonths(db: Database, institutionId: ObjectId) {
  const [rows, closed] = await Promise.all([
    db.institutionShares
      .aggregate<{ _id: string; rows: Pick<InstitutionShareDoc, "kind" | "amount">[] }>([
        { $match: { institutionId } },
        { $group: { _id: "$month", rows: { $push: { kind: "$kind", amount: "$amount" } } } },
        { $sort: { _id: -1 } },
        { $limit: 36 },
      ])
      .toArray(),
    db.institutionStatements.find({ institutionId }).toArray(),
  ]);
  return rows.map((r) => {
    const statement = closed.find((s) => s.month === r._id);
    return {
      month: r._id,
      status: statement ? ("closed" as const) : ("open" as const),
      closedAt: statement?.closedAt.toISOString() ?? null,
      totals: totalsOf(r.rows),
    };
  });
}

/** One month's shares, clawbacks and ticket earnings, oldest first. Student and buyer names are for the Ruxstar team only. */
export async function statementOf(db: Database, institutionId: ObjectId, month: string, withStudents: boolean) {
  const [rows, statement] = await Promise.all([
    db.institutionShares.find({ institutionId, month }).sort({ at: 1, _id: 1 }).toArray(),
    db.institutionStatements.findOne({ _id: `${institutionId.toHexString()}:${month}` }),
  ]);
  const users = withStudents
    ? await db.users.find({ _id: { $in: rows.map((r) => r.studentId) } }, { projection: { name: 1 } }).toArray()
    : [];
  return {
    month,
    status: statement ? ("closed" as const) : ("open" as const),
    closedAt: statement?.closedAt.toISOString() ?? null,
    totals: totalsOf(rows),
    entries: rows.map((r) => ({
      id: r._id,
      kind: r.kind,
      module: MODULE_OF[r.source.type] ?? r.source.type,
      amount: r.amount,
      commission: r.commission,
      percent: r.percent,
      rule: r.rule ? { id: r.rule.id.toHexString(), version: r.rule.version, scope: r.rule.scope, value: r.rule.value } : null,
      purchasedAt: r.purchasedAt.toISOString(),
      at: r.at.toISOString(),
      student: withStudents ? { id: r.studentId.toHexString(), name: users.find((u) => u._id.equals(r.studentId))?.name || "Deleted account" } : null,
      event: r.event
        ? { id: r.event.id.toHexString(), title: r.event.title, orderNo: r.event.orderNo, community: { id: r.event.communityId.toHexString(), name: r.event.communityName } }
        : null,
    })),
  };
}
