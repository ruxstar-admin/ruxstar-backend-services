import type { LedgerEntryDoc } from "./db.js";

/**
 * Ruxstar's commission in what it keeps of a sale: what it keeps less the platform fee it still keeps. A coupon Ruxstar
 * pays for comes off the commission, never the platform fee.
 */
export const commissionOf = (ruxstarKept: number, feeKept: number) => Math.max(0, ruxstarKept - Math.max(0, feeKept));

/** The platform fee Ruxstar keeps after giving back `percent` of it. */
export const feeKeptOf = (fee: number, percent = 0) => fee - Math.round((fee * percent) / 100);

/** Marks the commission on a release's Ruxstar lines: minus on the pending side, plus on the withdrawable side. */
export function withCommission(entries: LedgerEntryDoc[], commission: number): LedgerEntryDoc[] {
  return entries.map((e) => {
    if (e.kind !== "release" || e.accountId !== "ruxstar") return e;
    const part = Math.min(commission, Math.abs(e.signedPaise));
    return { ...e, commission: e.signedPaise < 0 && part ? -part : part };
  });
}
