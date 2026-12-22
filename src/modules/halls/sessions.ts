import type { HallDoc, HallHalf, HallSession, HallSessionPrice, HallSlotDoc } from "../../platform/db.js";
import { addDays, atTime, weekdayOf } from "../coaching/rules.js";
import { clockAt, isWeekend, minutesOf, spanText } from "../turf/slots.js";

export { minutesOf } from "../turf/slots.js";

export type HalfState = "free" | "held" | "booked" | "blocked";

export const SESSIONS: readonly HallSession[] = ["morning", "evening", "full_day"];
/** The halves of the day each session takes. */
export const HALVES: Record<HallSession, HallHalf[]> = { morning: ["am"], evening: ["pm"], full_day: ["am", "pm"] };
export const SESSION_NAMES: Record<HallSession, string> = { morning: "Morning", evening: "Evening", full_day: "Full day" };

export const sessionOf = (hall: Pick<HallDoc, "sessions">, session: HallSession) => hall.sessions.find((s) => s.session === session) ?? null;

/** A session's price on a day: the weekend price on Saturday and Sunday when there is one, else the base price. */
export function priceOn(s: Pick<HallSessionPrice, "price" | "weekendPrice">, day: string): { price: number; weekend: boolean } {
  const weekend = isWeekend(weekdayOf(day)) && s.weekendPrice !== null;
  return { price: weekend ? s.weekendPrice! : s.price, weekend };
}

/** The moment a clock time is reached on `day` in India; "24:00" is the midnight that ends it. */
export const momentOf = (day: string, clock: string) => new Date(atTime(day, "00:00").getTime() + minutesOf(clock) * 60_000);

export const timesOf = (s: Pick<HallSessionPrice, "start" | "end">, day: string) => ({ startAt: momentOf(day, s.start), endAt: momentOf(day, s.end) });

/** Whether a half's document stands: a hold whose time is up counts as free. */
export const standing = (doc: Pick<HallSlotDoc, "status" | "holdUntil">, now: Date) => doc.status !== "held" || !doc.holdUntil || doc.holdUntil > now;

/** The document taking one half of a hall's day, if it stands. */
export function takenBy<T extends Pick<HallSlotDoc, "hallId" | "day" | "half" | "status" | "holdUntil">>(docs: T[], hallId: HallDoc["_id"], day: string, half: HallHalf, now: Date): T | null {
  return docs.find((d) => d.hallId.equals(hallId) && d.day === day && d.half === half && standing(d, now)) ?? null;
}

/** Every day of a month, "2027-01" → "2027-01-01" … "2027-01-31". */
export function daysOf(month: string): string[] {
  const out: string[] = [];
  for (let day = `${month}-01`; day.startsWith(month); day = addDays(day, 1)) out.push(day);
  return out;
}

const DAY_FORMAT = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric" });
export const dayText = (day: string) => DAY_FORMAT.format(atTime(day, "12:00"));

/** "Sat, 21 Nov 2026, evening (6–11:30 pm)". */
export function whenText(day: string, session: HallSession, start: string, end: string): string {
  return `${dayText(day)}, ${SESSION_NAMES[session].toLowerCase()} (${spanText(start, end)})`;
}

/** A booking's clock times in India, as they were booked. */
export function clocksOf(b: { startAt: Date; endAt: Date }) {
  const end = clockAt(b.endAt);
  return { start: clockAt(b.startAt), end: end === "00:00" ? "24:00" : end };
}

export const bookingWhen = (b: { day: string; session: HallSession; startAt: Date; endAt: Date }) => {
  const { start, end } = clocksOf(b);
  return whenText(b.day, b.session, start, end);
};
