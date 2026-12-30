import type { ClientSession } from "mongodb";
import type { ApptBookingDoc, ApptModule, ApptRules, Database, LedgerEntryDoc } from "../../platform/db.js";
import { commissionOf, feeKeptOf, withCommission } from "../../platform/ledger.js";
import { HOUR_MS } from "../coaching/rules.js";

export const APPT_MODULES: readonly ApptModule[] = ["salon", "clinic"];

export const DEFAULT_APPT_RULES: Record<ApptModule, ApptRules> = {
  salon: {
    refundFullHours: 4,
    refundHalfHours: 1,
    halfPercent: 50,
    minFullHours: 0,
    maxFullHours: 48,
    holdMinutes: 15,
    bookAheadDays: 30,
    leadMinutes: 30,
    maxServicesPerBooking: 5,
    maxBufferMinutes: 60,
    maxPlaces: 10,
    maxServices: 40,
    maxStaff: 40,
  },
  clinic: {
    refundFullHours: 2,
    refundHalfHours: 0,
    halfPercent: 50,
    minFullHours: 0,
    maxFullHours: 24,
    holdMinutes: 15,
    bookAheadDays: 30,
    leadMinutes: 30,
    maxServicesPerBooking: 2,
    maxBufferMinutes: 60,
    maxPlaces: 10,
    maxServices: 40,
    maxStaff: 40,
  },
};

/** The words each module uses for the same things. */
export const WORDS: Record<ApptModule, { place: string; places: string; staff: string; staffs: string; service: string; label: string }> = {
  salon: { place: "salon", places: "salons", staff: "stylist", staffs: "stylists", service: "service", label: "Salons & spas" },
  clinic: { place: "clinic", places: "clinics", staff: "doctor", staffs: "doctors", service: "consultation", label: "Clinics" },
};

/** What a service can be filed under. Fixed per module; keys never change because services, filters and GST use them. */
export const CATEGORIES: Record<ApptModule, readonly { key: string; name: string }[]> = {
  salon: [
    { key: "hair", name: "Hair" },
    { key: "grooming", name: "Beard & grooming" },
    { key: "skin", name: "Skin & facials" },
    { key: "nails", name: "Nails" },
    { key: "makeup", name: "Makeup" },
    { key: "waxing", name: "Waxing & threading" },
    { key: "spa", name: "Spa & massage" },
    { key: "bridal", name: "Bridal" },
  ],
  clinic: [
    { key: "general", name: "General physician" },
    { key: "dental", name: "Dental" },
    { key: "skin", name: "Skin & hair" },
    { key: "eye", name: "Eye" },
    { key: "ent", name: "Ear, nose & throat" },
    { key: "children", name: "Child specialist" },
    { key: "women", name: "Gynaecology" },
    { key: "bones", name: "Bones & joints" },
    { key: "heart", name: "Heart" },
    { key: "physio", name: "Physiotherapy" },
    { key: "mind", name: "Mental health" },
    { key: "ayush", name: "Ayurveda & homeopathy" },
  ],
};

export const categoriesOf = (module: ApptModule, keys: string[]) => keys.map((key) => ({ key, name: CATEGORIES[module].find((c) => c.key === key)?.name ?? key }));

/** ₹1,00,000 for one service. */
export const MAX_PRICE = 1_00_000_00;
export const MAX_PHOTOS = 8;
/** Appointments start on the quarter hour, and staff time is held in quarters. */
export const STEP_MINUTES = 15;
/** Salon appointments are numbered from here, clinic ones from the next range, apart from the other modules' orders. */
const FIRST_ORDER_NO: Record<ApptModule, number> = { salon: 20_000_000, clinic: 30_000_000 };

export const nextApptOrderNo = async (db: Database, module: ApptModule, session?: ClientSession) =>
  FIRST_ORDER_NO[module] + (await db.nextNumber(`${module}-booking`, session));

export type ApptSettings = ApptRules & { commissionBps: number; platformFee: number; live: boolean };

export const rulesKey = (module: ApptModule) => (module === "salon" ? "salonRules" : "clinicRules") as "salonRules" | "clinicRules";

export const apptRulesOf = (module: ApptModule, saved: Partial<ApptRules> | undefined): ApptRules => ({ ...DEFAULT_APPT_RULES[module], ...saved });

export async function apptSettings(db: Database, module: ApptModule): Promise<ApptSettings> {
  const key = rulesKey(module);
  const doc = await db.moduleSettings.findOne({ module }, { projection: { [key]: 1, commissionBps: 1, platformFee: 1, live: 1 } });
  return { ...apptRulesOf(module, doc?.[key]), commissionBps: doc?.commissionBps ?? 0, platformFee: doc?.platformFee ?? 0, live: Boolean(doc?.live) };
}

/** What doesn't fit together in a set of rules, if anything. */
export function apptRulesProblem(rules: ApptRules): { field: keyof ApptRules; message: string } | null {
  if (rules.minFullHours > rules.maxFullHours) return { field: "minFullHours", message: "The lowest full-refund hours can't be above the highest." };
  if (rules.refundFullHours < rules.minFullHours || rules.refundFullHours > rules.maxFullHours) {
    return { field: "refundFullHours", message: "The default full-refund hours must be within the limits." };
  }
  if (rules.refundHalfHours > rules.refundFullHours) return { field: "refundHalfHours", message: "The partial refund must start nearer the appointment than the full refund." };
  return null;
}

/** A place's refund hours held to Ruxstar's limits, with the middle tier's share. */
export function refundRuleOf(refunds: { fullHours: number; halfHours: number }, rules: ApptRules): ApptBookingDoc["refundRule"] {
  const fullHours = Math.min(Math.max(refunds.fullHours, rules.minFullHours), rules.maxFullHours);
  return { fullHours, halfHours: Math.min(refunds.halfHours, fullHours), halfPercent: rules.halfPercent };
}

/** The share a customer gets back cancelling an appointment that starts at `startAt`. */
export function refundPercent(rule: ApptBookingDoc["refundRule"], startAt: Date, now = new Date()): number {
  const left = startAt.getTime() - now.getTime();
  if (left <= 0) return 0;
  if (left >= rule.fullHours * HOUR_MS) return 100;
  if (rule.halfHours < rule.fullHours && left >= rule.halfHours * HOUR_MS) return rule.halfPercent;
  return 0;
}

/** "Full refund 4 hours or more before the appointment, 50% from 1 hour. No refund after." */
export function refundText(rule: ApptBookingDoc["refundRule"], module: ApptModule): string {
  const hours = (n: number) => `${n} hour${n === 1 ? "" : "s"}`;
  const full = rule.fullHours === 0 ? "Full refund until the appointment starts." : `Full refund ${hours(rule.fullHours)} or more before the appointment.`;
  const back = ` If the ${WORDS[module].place} cancels, you get everything back.`;
  if (rule.fullHours === 0) return `${full}${back}`;
  const half = rule.halfHours < rule.fullHours && rule.halfPercent > 0 ? ` ${rule.halfPercent}% back until ${rule.halfHours === 0 ? "it starts" : `${hours(rule.halfHours)} before`}.` : "";
  return `${full}${half} No refund after that.${back}`;
}

/** "You can change the time once, up to 12 hours before." Null when the place doesn't allow it. */
export const changeText = (hours: 12 | 24 | null | undefined) => (hours ? `You can change the time once, up to ${hours} hours before the appointment.` : null);

/** Whether the customer can change a paid appointment's time now, until when, and why not. Exactly at the deadline still counts. */
export function changeOf(b: Pick<ApptBookingDoc, "module" | "status" | "startAt" | "changeHours" | "moved">, now = new Date()): { allowed: boolean; until: Date | null; used: boolean; note: string } {
  const place = WORDS[b.module].place;
  const used = Boolean(b.moved);
  const until = b.changeHours && !used ? new Date(b.startAt.getTime() - b.changeHours * HOUR_MS) : null;
  const no = (note: string) => ({ allowed: false, until, used, note });
  if (b.status !== "confirmed") return no("Only a paid appointment that isn't cancelled can be moved.");
  if (used) return no("You've used your one time change.");
  if (!until) return no(`This ${place} doesn't allow time changes.`);
  if (now > until) return no(`Changes closed ${b.changeHours} hours before the appointment.`);
  return { allowed: true, until, used, note: "You can change the time once." };
}

// Money.

const vendorAccount = (booking: ApptBookingDoc) => `vendor:${booking.vendorId.toHexString()}`;
export const sourceTypeOf = (module: ApptModule) => (module === "salon" ? "salon_booking" : "clinic_booking") as "salon_booking" | "clinic_booking";
type Row = [string, LedgerEntryDoc["bucket"], number];

/** What stays with the place and with Ruxstar once the refund, if any, is out. */
export function keptOf(booking: Pick<ApptBookingDoc, "vendorShare" | "ruxstarShare" | "cancellation">) {
  const vendorBack = booking.cancellation?.vendorBack ?? 0;
  const refund = booking.cancellation?.refund ?? 0;
  return { vendor: booking.vendorShare - vendorBack, ruxstar: booking.ruxstarShare - (refund - vendorBack) };
}

/** A paid appointment's shares wait in pending until it ends. A refund takes its part back out; at the end, what's left moves to withdrawable. */
export function apptLedger(booking: ApptBookingDoc, at: Date, move: { kind: "payment" } | { kind: "refund"; refund: number; vendorBack: number } | { kind: "release" }): LedgerEntryDoc[] {
  const id = booking._id.toHexString();
  let txnId: string;
  let rows: Row[];
  if (move.kind === "payment") {
    txnId = `payment:${id}`;
    rows = [
      [vendorAccount(booking), "pending", booking.vendorShare],
      ["ruxstar", "pending", booking.ruxstarShare],
      ["gateway", "withdrawable", -booking.price.total],
    ];
  } else if (move.kind === "refund") {
    txnId = `refund:${id}:1`;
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
      source: { type: sourceTypeOf(booking.module), id: booking._id },
      at,
    }));
  if (move.kind !== "release") return entries;
  return withCommission(entries, commissionOf(keptOf(booking).ruxstar, feeKeptOf(booking.price.platformFee, booking.cancellation?.percent)));
}
