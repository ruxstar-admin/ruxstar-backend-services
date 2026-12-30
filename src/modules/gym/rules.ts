import { createHmac, timingSafeEqual } from "node:crypto";
import { ObjectId, type ClientSession } from "mongodb";
import type { Database, GymTrainerPick, GymFacility, GymMembershipDoc, GymPlan, GymPlanKind, GymRules, LedgerEntryDoc } from "../../platform/db.js";
import { commissionOf, withCommission } from "../../platform/ledger.js";
import { addDays, atTime, DAY_MS } from "../coaching/rules.js";

export const DEFAULT_GYM_RULES: GymRules = {
  holdMinutes: 15,
  startAheadDays: 30,
  freezeLeadDays: 1,
  maxFreezeDays: 90,
  maxTrialDays: 7,
  reminderDays: [7, 1],
  maxGyms: 10,
  maxTrainers: 30,
};

export const gymRulesOf = (saved: Partial<GymRules> | undefined): GymRules => ({ ...DEFAULT_GYM_RULES, ...saved });

export type GymSettings = GymRules & { commissionBps: number; platformFee: number; live: boolean };

export async function gymSettings(db: Database): Promise<GymSettings> {
  const doc = await db.moduleSettings.findOne({ module: "gym" }, { projection: { gymRules: 1, commissionBps: 1, platformFee: 1, live: 1 } });
  return { ...gymRulesOf(doc?.gymRules), commissionBps: doc?.commissionBps ?? 0, platformFee: doc?.platformFee ?? 0, live: Boolean(doc?.live) };
}

/** Gym memberships are numbered from here, apart from the other modules' orders. */
const FIRST_ORDER_NO = 100_000_000;

export const nextGymOrderNo = async (db: Database, session?: ClientSession) => FIRST_ORDER_NO + (await db.nextNumber("gym-membership", session));

/** ₹2,00,000 for one plan. */
export const MAX_PRICE = 2_00_000_00;
export const MAX_PHOTOS = 10;

// Plans.

export const PLAN_KINDS: readonly GymPlanKind[] = ["month_1", "month_3", "month_6", "month_12", "day_pass", "trial"];
export const PLAN_LABELS: Record<GymPlanKind, string> = {
  month_1: "1 month",
  month_3: "3 months",
  month_6: "6 months",
  month_12: "12 months",
  day_pass: "Day pass",
  trial: "Trial",
};
const MONTHS: Partial<Record<GymPlanKind, number>> = { month_1: 1, month_3: 3, month_6: 6, month_12: 12 };
export const monthsOf = (kind: GymPlanKind) => MONTHS[kind] ?? 0;
export const isMonthly = (kind: GymPlanKind) => monthsOf(kind) > 0;

/** What a gym can list. Fixed; keys never change because gyms and filters use them. */
export const FACILITIES: readonly { key: GymFacility; name: string }[] = [
  { key: "cardio", name: "Cardio" },
  { key: "weights", name: "Weights" },
  { key: "crossfit", name: "CrossFit" },
  { key: "functional", name: "Functional training" },
  { key: "yoga", name: "Yoga" },
  { key: "zumba", name: "Zumba" },
  { key: "pilates", name: "Pilates" },
  { key: "martial_arts", name: "Martial arts" },
  { key: "swimming_pool", name: "Swimming pool" },
  { key: "steam_sauna", name: "Steam & sauna" },
  { key: "personal_training", name: "Personal training" },
  { key: "diet_counselling", name: "Diet counselling" },
  { key: "lockers", name: "Lockers" },
  { key: "showers", name: "Showers" },
  { key: "air_conditioning", name: "Air conditioning" },
  { key: "parking", name: "Parking" },
  { key: "wifi", name: "Wi-Fi" },
];

export const facilitiesOf = (keys: GymFacility[]) => keys.map((key) => ({ key, name: FACILITIES.find((f) => f.key === key)?.name ?? key }));

/** The enabled plan of a kind, if the gym sells it. */
export const planOf = (plans: GymPlan[], kind: GymPlanKind) => plans.find((p) => p.kind === kind && p.enabled) ?? null;

// Days, in India.

/** The same day `n` months on; a day the month doesn't have becomes its last. */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const total = m - 1 + n;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

/** The last day a plan bought for `start` covers: a calendar month less a day, the day itself, or the trial's days. */
export function endDateOf(plan: Pick<GymPlan, "kind" | "days">, start: string): string {
  const months = monthsOf(plan.kind);
  return months ? addDays(addMonths(start, months), -1) : addDays(start, Math.max(1, plan.days) - 1);
}

export const startOfDay = (day: string) => atTime(day, "00:00");
export const endOfDay = (day: string) => atTime(addDays(day, 1), "00:00");
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

const DATE_TEXT = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
/** "12 Jan 2027". */
export const dateText = (day: string) => DATE_TEXT.format(new Date(`${day}T00:00:00Z`));

/** Whether a freeze covers `day`. */
export const frozenOn = (m: Pick<GymMembershipDoc, "freezes">, day: string) => m.freezes.some((f) => f.days > 0 && f.from <= day && day <= f.to);
/** The freeze that isn't over yet, if any: running today or still to come. */
export const openFreeze = (m: Pick<GymMembershipDoc, "freezes">, today: string) => m.freezes.find((f) => f.days > 0 && f.to >= today) ?? null;

// Renewal reminders.

/** Month plans' reminders: 9 am the rules' days before the last day, and 9 am the day after it, once it has run out (`days` 0). */
export function reminderSchedule(m: Pick<GymMembershipDoc, "plan" | "endDate">, reminderDays: number[]): { key: string; days: number; at: Date }[] {
  if (!isMonthly(m.plan.kind)) return [];
  return [...new Set([...reminderDays, 0])]
    .map((days) => ({ key: `${m.endDate}:${days}`, days, at: atTime(addDays(m.endDate, days ? -days : 1), "09:00") }))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** When the next reminder not sent yet is due, or null. */
export function nextReminderAt(m: Pick<GymMembershipDoc, "plan" | "endDate" | "reminders">, reminderDays: number[]): Date | null {
  return reminderSchedule(m, reminderDays).find((r) => !m.reminders.includes(r.key))?.at ?? null;
}

// The member's pass.

/** A pass is good for this long; the app asks for a new one before it runs out. */
export const PASS_SECONDS = 60;
const passSignature = (key: Uint8Array, id: string, exp: number) => createHmac("sha256", key).update(`gym-pass.${id}.${exp}`).digest("base64url").slice(0, 22);

/** What a member's QR code holds: the membership and when the code runs out, signed so it can't be made up or kept. */
export const passCode = (key: Uint8Array, membershipId: ObjectId, exp: number) => `RXG1.${membershipId.toHexString()}.${exp}.${passSignature(key, membershipId.toHexString(), exp)}`;

/** The membership a scanned code is for, and whether it is still good; null when it isn't a Ruxstar gym pass. */
export function readPass(key: Uint8Array, text: string, now = Date.now()): { id: ObjectId; fresh: boolean } | null {
  const match = /^RXG1\.([0-9a-f]{24})\.(\d{1,12})\.([A-Za-z0-9_-]{22})$/.exec(text.trim());
  if (!match) return null;
  const exp = Number(match[2]);
  const expected = Buffer.from(passSignature(key, match[1]!, exp));
  const given = Buffer.from(match[3]!);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { id: new ObjectId(match[1]), fresh: exp * 1000 >= now && exp * 1000 <= now + 2 * PASS_SECONDS * 1000 };
}

// Money.

const vendorAccount = (m: Pick<GymMembershipDoc, "vendorId">) => `vendor:${m.vendorId.toHexString()}`;
type Row = [string, LedgerEntryDoc["bucket"], number];

/** What stays with the gym and with Ruxstar once the refund, if any, is out. */
export function keptOf(m: Pick<GymMembershipDoc, "vendorShare" | "ruxstarShare" | "cancellation">) {
  const vendorBack = m.cancellation?.vendorBack ?? 0;
  const refund = m.cancellation?.refund ?? 0;
  return { vendor: m.vendorShare - vendorBack, ruxstar: m.ruxstarShare - (refund - vendorBack) };
}

/**
 * A paid membership's shares wait in pending until its start date. A refund takes its part back out; on the start date, or
 * at once when it's cancelled, what's left moves to withdrawable.
 */
export function gymLedger(
  m: GymMembershipDoc,
  at: Date,
  move: { kind: "payment" } | { kind: "refund"; refund: number; vendorBack: number } | { kind: "release" },
): LedgerEntryDoc[] {
  const id = m._id.toHexString();
  let txnId: string;
  let rows: Row[];
  if (move.kind === "payment") {
    txnId = `payment:${id}`;
    rows = [
      [vendorAccount(m), "pending", m.vendorShare],
      ["ruxstar", "pending", m.ruxstarShare],
      ["gateway", "withdrawable", -m.price.total],
    ];
  } else if (move.kind === "refund") {
    txnId = `refund:${id}:1`;
    rows = [
      [vendorAccount(m), "pending", -move.vendorBack],
      ["ruxstar", "pending", -(move.refund - move.vendorBack)],
      ["gateway", "withdrawable", move.refund],
    ];
  } else {
    txnId = `release:${id}`;
    const kept = keptOf(m);
    rows = [
      [vendorAccount(m), "pending", -kept.vendor],
      [vendorAccount(m), "withdrawable", kept.vendor],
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
      source: { type: "gym_membership" as const, id: m._id },
      at,
    }));
  if (move.kind !== "release") return entries;
  // A refund comes out of the plan before the platform fee: only a full refund gives the fee back.
  const feeBack = Math.max(0, (m.cancellation?.refund ?? 0) - (m.price.total - m.price.platformFee));
  return withCommission(entries, commissionOf(keptOf(m).ruxstar, m.price.platformFee - feeBack));
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** "Every day at 7:00 am", "Mon, Wed at 7:00 am" or "The 5th of each month at 7:00 am". */
export function trainingText(t: Pick<GymTrainerPick, "every" | "days" | "time">): string {
  const [h, min] = t.time.split(":").map(Number) as [number, number];
  const clock = `${h % 12 || 12}:${String(min).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
  if (t.every === "day") return `Every day at ${clock}`;
  if (t.every === "month") return `The ${ordinal(t.days[0]!)} of each month at ${clock}`;
  // The week starts on Monday.
  return `${[...t.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => DAY_NAMES[d]).join(", ")} at ${clock}`;
}
