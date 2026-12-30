import type { ApptHours, ApptSlotDoc, ApptStaffDoc } from "../../platform/db.js";
import { atTime, weekdayOf } from "../coaching/rules.js";
import { clockOf, minutesOf } from "../turf/slots.js";
import { STEP_MINUTES } from "./rules.js";

export { clockAt, clockOf, minutesOf, spanText, whenText } from "../turf/slots.js";

const STEP_MS = STEP_MINUTES * 60_000;

export interface Window {
  /** Minutes from midnight in India. */
  open: number;
  close: number;
}

/** Someone's working window on a day: where the place's hours and theirs overlap. Null when either is closed. */
export function windowOf(placeHours: ApptHours[], staffHours: ApptHours[], day: string): Window | null {
  const weekday = weekdayOf(day);
  const p = placeHours.find((h) => h.day === weekday);
  const s = staffHours.find((h) => h.day === weekday);
  if (!p || !s) return null;
  const open = Math.max(minutesOf(p.open), minutesOf(s.open));
  const close = Math.min(minutesOf(p.close), minutesOf(s.close));
  return close > open ? { open, close } : null;
}

/** The moment `minutes` after midnight in India on `day`. */
export const momentOf = (day: string, minutes: number) => new Date(atTime(day, "00:00").getTime() + minutes * 60_000);
/** Minutes from midnight in India on `day` to `at`. */
export const minuteOf = (day: string, at: Date) => Math.round((at.getTime() - atTime(day, "00:00").getTime()) / 60_000);
/** India is 5:30 ahead of UTC, so quarter hours line up in both. */
export const onStep = (at: Date) => at.getTime() % STEP_MS === 0;

/** The quarter hours covering `minutes` from `startAt`. */
export function ticksOf(startAt: Date, minutes: number): Date[] {
  return Array.from({ length: Math.ceil(minutes / STEP_MINUTES) }, (_, i) => new Date(startAt.getTime() + i * STEP_MS));
}

/** Start times for `minutes` of work in a window: every quarter hour from opening while it ends by closing. */
export function startsIn(day: string, window: Window, minutes: number): Date[] {
  const out: Date[] = [];
  for (let t = Math.ceil(window.open / STEP_MINUTES) * STEP_MINUTES; t + minutes <= window.close; t += STEP_MINUTES) out.push(momentOf(day, t));
  return out;
}

/** Whether a time document stands: a hold whose time is up counts as free. */
export const standing = (doc: Pick<ApptSlotDoc, "status" | "holdUntil">, now: Date) => doc.status !== "held" || !doc.holdUntil || doc.holdUntil > now;

/** How many customers someone can see at once. */
export const seatsOf = (staff: Pick<ApptStaffDoc, "seats">) => staff.seats ?? 1;

/** The taken quarter hours of each of someone's seats. */
export const takenBySeat = (docs: Pick<ApptSlotDoc, "startAt" | "seat">[], seats: number) =>
  Array.from({ length: seats }, (_, seat) => new Set(docs.filter((d) => (d.seat ?? 0) === seat).map((d) => d.startAt.getTime())));

/** Whether `span` minutes from `startAt` are clear of the taken quarter hours. */
export const clearAt = (taken: Set<number>, startAt: Date, span: number) => ticksOf(startAt, span).every((t) => !taken.has(t.getTime()));

/** "10:00" for 600 minutes; "24:00" at the end of the day. */
export const clockFor = (minutes: number) => (minutes === 24 * 60 ? "24:00" : clockOf(minutes));

/** Runs of back-to-back quarter hours, for showing blocks as ranges. */
export function runsOf<T extends { startAt: Date; endAt: Date }>(docs: T[], same: (a: T, b: T) => boolean): { first: T; startAt: Date; endAt: Date }[] {
  const sorted = [...docs].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  const runs: { first: T; last: T; startAt: Date; endAt: Date }[] = [];
  for (const doc of sorted) {
    const run = runs.at(-1);
    if (run && run.endAt.getTime() === doc.startAt.getTime() && same(run.last, doc)) {
      run.endAt = doc.endAt;
      run.last = doc;
    } else runs.push({ first: doc, last: doc, startAt: doc.startAt, endAt: doc.endAt });
  }
  return runs.map(({ first, startAt, endAt }) => ({ first, startAt, endAt }));
}
