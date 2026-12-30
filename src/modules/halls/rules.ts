import type { ClientSession } from "mongodb";
import type { Database, HallBookingDoc, HallPaymentDoc, HallsRules, HallVenueDoc, LedgerEntryDoc } from "../../platform/db.js";
import { commissionOf, feeKeptOf, withCommission } from "../../platform/ledger.js";
import { DAY_MS } from "../coaching/rules.js";

export const DEFAULT_HALLS_RULES: HallsRules = {
  advancePercent: 25,
  minAdvancePercent: 10,
  maxAdvancePercent: 100,
  balanceDueDays: 7,
  minBalanceDueDays: 1,
  maxBalanceDueDays: 30,
  refundFullDays: 30,
  refundHalfDays: 7,
  halfPercent: 50,
  minFullDays: 7,
  maxFullDays: 90,
  holdMinutes: 15,
  bookAheadDays: 365,
  maxVenues: 10,
  maxHalls: 20,
  maxPackages: 20,
  maxAddOns: 30,
};

/** ₹5,00,000 for one session, Cashfree's limit for one payment. */
export const MAX_PRICE = 5_00_000_00;
/** ₹10,000 a plate. */
export const MAX_PLATE_PRICE = 10_000_00;
/** ₹2,00,000 for one add-on. */
export const MAX_ADD_ON_PRICE = 2_00_000_00;
export const MAX_PHOTOS = 8;
/** The customer is reminded of the balance this many days before it is due, and again on the day. */
export const REMIND_DAYS = 3;
/** Hall bookings are numbered from here, apart from the other modules' orders. */
const FIRST_ORDER_NO = 100_000_000;

export const nextHallOrderNo = async (db: Database, session?: ClientSession) => FIRST_ORDER_NO + (await db.nextNumber("hall-booking", session));

export type HallsSettings = HallsRules & { commissionBps: number; platformFee: number; live: boolean };

export const hallsRulesOf = (saved: Partial<HallsRules> | undefined): HallsRules => ({ ...DEFAULT_HALLS_RULES, ...saved });

export async function hallsSettings(db: Database): Promise<HallsSettings> {
  const doc = await db.moduleSettings.findOne({ module: "halls" }, { projection: { hallsRules: 1, commissionBps: 1, platformFee: 1, live: 1 } });
  return { ...hallsRulesOf(doc?.hallsRules), commissionBps: doc?.commissionBps ?? 0, platformFee: doc?.platformFee ?? 0, live: Boolean(doc?.live) };
}

/** What doesn't fit together in a set of rules, if anything. */
export function hallsRulesProblem(rules: HallsRules): { field: keyof HallsRules; message: string } | null {
  if (rules.minAdvancePercent > rules.maxAdvancePercent) return { field: "minAdvancePercent", message: "The lowest advance can't be above the highest." };
  if (rules.advancePercent < rules.minAdvancePercent || rules.advancePercent > rules.maxAdvancePercent) {
    return { field: "advancePercent", message: "The default advance must be within the limits." };
  }
  if (rules.minBalanceDueDays > rules.maxBalanceDueDays) return { field: "minBalanceDueDays", message: "The lowest balance due days can't be above the highest." };
  if (rules.balanceDueDays < rules.minBalanceDueDays || rules.balanceDueDays > rules.maxBalanceDueDays) {
    return { field: "balanceDueDays", message: "The default balance due days must be within the limits." };
  }
  if (rules.minFullDays > rules.maxFullDays) return { field: "minFullDays", message: "The lowest full-refund days can't be above the highest." };
  if (rules.refundFullDays < rules.minFullDays || rules.refundFullDays > rules.maxFullDays) {
    return { field: "refundFullDays", message: "The default full-refund days must be within the limits." };
  }
  if (rules.refundHalfDays > rules.refundFullDays) return { field: "refundHalfDays", message: "The partial refund must start nearer the event than the full refund." };
  return null;
}

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), max);

/** A venue's advance and balance due days held to Ruxstar's limits. */
export function termsOf(venue: Pick<HallVenueDoc, "advancePercent" | "balanceDueDays">, rules: HallsRules) {
  return {
    advancePercent: clamp(venue.advancePercent, rules.minAdvancePercent, rules.maxAdvancePercent),
    balanceDueDays: clamp(venue.balanceDueDays, rules.minBalanceDueDays, rules.maxBalanceDueDays),
  };
}

/** How long after the event a venue can report damage; then the deposit goes back by itself. */
export const DEPOSIT_HOURS = 48;
export const CHARGE_NAMES = { electricity: "Electricity", cleaning: "Cleaning" } as const;

/** The charges a venue adds to every booking. */
export const chargesOf = (venue: Pick<HallVenueDoc, "charges">) =>
  (["electricity", "cleaning"] as const).flatMap((kind) => (venue.charges?.[kind] ? [{ kind, price: venue.charges[kind] }] : []));

/** What a venue adds to every booking and holds against damage, in sentences for beside the price; empty when nothing. */
export function extrasText(venue: Pick<HallVenueDoc, "charges" | "deposit">, rupees: (paise: number) => string): string {
  const added = chargesOf(venue).map((c) => `${c.kind} ${rupees(c.price)}`);
  const charges = added.length ? ` Added to every booking: ${added.join(" and ")}.` : "";
  const deposit = venue.deposit
    ? ` A refundable deposit of ${rupees(venue.deposit)} is paid with the last payment. It goes back ${DEPOSIT_HOURS} hours after the event, unless Ruxstar agrees there was damage.`
    : "";
  return charges + deposit;
}

/** "25% now and the rest 7 days before the event." */
export function termsText(terms: { advancePercent: number; balanceDueDays: number }): string {
  if (terms.advancePercent >= 100) return "Paid in full when you book.";
  const days = `${terms.balanceDueDays} day${terms.balanceDueDays === 1 ? "" : "s"}`;
  return `${terms.advancePercent}% and the platform fee when you book, the rest online ${days} before the event. Events sooner than that are paid in full when you book.`;
}

/** A venue's refund days held to Ruxstar's limits, with the middle tier's share. */
export function refundRuleOf(refunds: { fullDays: number; halfDays: number }, rules: HallsRules): HallBookingDoc["refundRule"] {
  const fullDays = clamp(refunds.fullDays, rules.minFullDays, rules.maxFullDays);
  return { fullDays, halfDays: Math.min(refunds.halfDays, fullDays), halfPercent: rules.halfPercent };
}

/** The share of what was paid a customer gets back cancelling an event that starts at `startAt`. */
export function refundPercent(rule: HallBookingDoc["refundRule"], startAt: Date, now = new Date()): number {
  const left = startAt.getTime() - now.getTime();
  if (left <= 0) return 0;
  if (left >= rule.fullDays * DAY_MS) return 100;
  if (rule.halfDays < rule.fullDays && left >= rule.halfDays * DAY_MS) return rule.halfPercent;
  return 0;
}

/** "Full refund of what you've paid 30 days or more before the event, 50% from 7 days. No refund after." */
export function refundText(rule: HallBookingDoc["refundRule"]): string {
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  const back = " If the venue cancels, you get everything back.";
  if (rule.fullDays === 0) return `Full refund of what you've paid until the event starts.${back}`;
  const full = `Full refund of what you've paid ${days(rule.fullDays)} or more before the event.`;
  const half = rule.halfDays < rule.fullDays && rule.halfPercent > 0 ? ` ${rule.halfPercent}% back until ${rule.halfDays === 0 ? "it starts" : `${days(rule.halfDays)} before`}.` : "";
  return `${full}${half} No refund after that.${back}`;
}

// Money.

/**
 * What of the sale each payment is invoiced for: the sale is the items less a venue's coupon (a Ruxstar coupon is paid to
 * the venue by Ruxstar), the advance covers it in the share the customer paid towards it and the balance the rest.
 */
export function supplyPartOf(b: Pick<HallBookingDoc, "price" | "advance">, kind: HallPaymentDoc["kind"]): number {
  const discount = b.price.discount ?? 0;
  const value = b.price.items - (b.price.coupon?.fundedBy === "vendor" ? discount : 0);
  const paying = b.price.items - discount;
  if (kind === "full" || paying <= 0) return value;
  const advance = Math.round((value * (b.advance - b.price.platformFee)) / paying);
  return kind === "advance" ? advance : value - advance;
}

/** The sale invoiced so far: the parts paid. */
export const invoicedOf = (b: Pick<HallBookingDoc, "price" | "advance" | "payments">) =>
  b.payments.filter((p) => p.paidAt).reduce((s, p) => s + supplyPartOf(b, p.kind), 0);

const vendorAccount = (booking: HallBookingDoc) => `vendor:${booking.vendorId.toHexString()}`;
type Row = [string, LedgerEntryDoc["bucket"], number];

/** What of a payment is for the booking: all of it but the deposit. */
export const saleOf = (payment: Pick<HallPaymentDoc, "amount" | "deposit">) => payment.amount - (payment.deposit ?? 0);

/**
 * The deposit coming in, and going back out: to the customer, less what the venue keeps, which is the venue's to withdraw. It sits in
 * an account of its own, so it is never counted as a sale, a share or held earnings.
 */
export function depositLedger(booking: Pick<HallBookingDoc, "_id" | "vendorId">, at: Date, amount: number, move: "in" | { kept: number }, late = ""): LedgerEntryDoc[] {
  const kind = move === "in" ? ("deposit" as const) : ("deposit_return" as const);
  const rows: Row[] =
    move === "in"
      ? [["deposits", "withdrawable", amount], ["gateway", "withdrawable", -amount]]
      : [["deposits", "withdrawable", -amount], [`vendor:${booking.vendorId.toHexString()}`, "withdrawable", move.kept], ["gateway", "withdrawable", amount - move.kept]];
  return rows
    .filter(([, , paise]) => paise !== 0)
    .map(([accountId, bucket, signedPaise]) => ({
      txnId: `${kind}:${booking._id.toHexString()}${late}`,
      kind,
      accountId,
      bucket,
      signedPaise,
      source: { type: "hall_booking" as const, id: booking._id },
      at,
    }));
}

/** What stays with the venue and with Ruxstar of what was paid, once the refund, if any, is out. */
export function keptOf(booking: Pick<HallBookingDoc, "paid" | "vendorPaid" | "cancellation">) {
  const vendorBack = booking.cancellation?.vendorBack ?? 0;
  const refund = booking.cancellation?.refund ?? 0;
  return { vendor: booking.vendorPaid - vendorBack, ruxstar: booking.paid - booking.vendorPaid - (refund - vendorBack) };
}

/** The ledger's id for a payment: the advance (or the whole) as on every module, the balance apart from it. */
export const paymentTxn = (booking: Pick<HallBookingDoc, "_id">, payment: Pick<HallPaymentDoc, "kind">) =>
  `payment:${booking._id.toHexString()}${payment.kind === "balance" ? ":balance" : ""}`;

/**
 * A booking's money waits in pending until the event ends: each payment's shares as it arrives, a refund taking its part back
 * out, and at the end what's left moving to withdrawable.
 */
export function hallLedger(
  booking: HallBookingDoc,
  at: Date,
  move: { kind: "payment"; payment: HallPaymentDoc } | { kind: "refund"; refund: number; vendorBack: number; txnId?: string } | { kind: "release" },
): LedgerEntryDoc[] {
  const id = booking._id.toHexString();
  let txnId: string;
  let rows: Row[];
  if (move.kind === "payment") {
    txnId = paymentTxn(booking, move.payment);
    rows = [
      [vendorAccount(booking), "pending", move.payment.vendorPart],
      ["ruxstar", "pending", saleOf(move.payment) - move.payment.vendorPart],
      ["gateway", "withdrawable", -saleOf(move.payment)],
    ];
  } else if (move.kind === "refund") {
    txnId = move.txnId ?? `refund:${id}:1`;
    rows = [
      [vendorAccount(booking), "pending", -move.vendorBack],
      ["ruxstar", "pending", -(move.refund - move.vendorBack)],
      ["gateway", "withdrawable", move.refund],
    ];
  } else {
    txnId = `release:${id}`;
    const kept = keptOf(booking);
    rows = [
      [vendorAccount(booking), "pending", -kept.vendor],
      [vendorAccount(booking), "withdrawable", kept.vendor],
      ["ruxstar", "pending", -kept.ruxstar],
      ["ruxstar", "withdrawable", kept.ruxstar],
    ];
  }
  const entries = rows
    .filter(([, , paise]) => paise !== 0)
    .map(([accountId, bucket, signedPaise]) => ({
      txnId,
      kind: move.kind,
      accountId,
      bucket,
      signedPaise,
      source: { type: "hall_booking" as const, id: booking._id },
      at,
    }));
  if (move.kind !== "release") return entries;
  return withCommission(entries, commissionOf(keptOf(booking).ruxstar, feeKeptOf(booking.price.platformFee, booking.cancellation?.percent)));
}
