// Weekdays for the "only on one day of the week" rule.
// Pure functions without imports, so they can be tested without Reddit (see test/weekday.test.ts).

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const; // as in getUTCDay()
export type Weekday = typeof WEEKDAYS[number];

const HOUR_MS = 60 * 60 * 1000;

export function isWeekday(value: unknown): value is Weekday {
    return WEEKDAYS.includes(value as Weekday);
}

// Is it this day ANYWHERE on Earth? Nobody's post is removed while it's the right day where they live.
// The first time zone to reach a day is UTC+14 (Kiribati), the last one to leave it is UTC-12 (Baker Island).
export function isWeekdaySomewhere(day: Weekday, now: Date = new Date()): boolean {
    return [14, 0, -12].some(offset => WEEKDAYS[new Date(now.getTime() + offset * HOUR_MS).getUTCDay()] === day);
}
