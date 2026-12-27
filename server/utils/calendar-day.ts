/**
 * @module server/utils/calendar-day
 *
 * Deadlines picked in a date field: the term of an account, of an assignment link and of an
 * assignment itself.
 *
 * The forms send a day as `YYYY-MM-DD`, and it is stored as midnight UTC. Read back as a moment,
 * such a value ends the day at three in the morning Moscow time, while the person who picked
 * «31.12» meant the whole of 31 December. So a day is stored as it always was, and
 * {@link endOfCalendarDay} turns it into the last millisecond of that day in the server time zone
 * wherever it is compared with the clock.
 */

/** A value that should be a day but is not one: garbage, or a date the calendar does not have. */
export class InvalidDayError extends Error {
  constructor(value: unknown) {
    super(`Invalid date: ${typeof value === "string" ? value.slice(0, 40) : typeof value}`);
    this.name = "InvalidDayError";
  }
}

const DAY_OR_MOMENT = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Read a deadline of a request body.
 *
 * The day is checked by building it back: `new Date("2026-02-30T00:00Z")` does not fail
 * everywhere, some engines roll it over to 2 March.
 *
 * @param value `YYYY-MM-DD`, or a moment in ISO 8601 with a time zone.
 * @returns `undefined` — the field is absent, leave the stored value alone; `null` — it was
 *   cleared; otherwise the date, a bare day as midnight UTC.
 * @throws InvalidDayError When the value is neither.
 */
export function parseDay(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new InvalidDayError(value);
  const text = value.trim();
  if (text === "") return null;

  const match = DAY_OR_MOMENT.exec(text);
  if (!match) throw new InvalidDayError(value);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const midnight = new Date(Date.UTC(year, month - 1, day));
  if (midnight.getUTCMonth() !== month - 1 || midnight.getUTCDate() !== day) throw new InvalidDayError(value);

  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new InvalidDayError(value);
  return date;
}

/**
 * The moment a stored deadline runs out.
 *
 * @param day A deadline as stored.
 * @returns The last millisecond of that day in the server time zone; a value that carries a time
 *   of its own is returned as it is.
 */
export function endOfCalendarDay(day: Date): Date {
  if (day.getTime() % DAY_MS !== 0) return new Date(day.getTime());
  return new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 59, 59, 999);
}

/**
 * Name the day a deadline falls on, for a letter, a log or an answer of the API.
 *
 * The rule of {@link endOfCalendarDay} read backwards: a stored day is midnight UTC and is named by
 * UTC, any other value is a moment and is named by the clock of the server. The value itself must
 * not be handed to a client instead: put through its own time zone, it may print the day before.
 *
 * @param date A deadline as stored, or the moment it runs out.
 * @returns The day as `YYYY-MM-DD`.
 */
export function calendarDayOf(date: Date): string {
  const [year, month, day] = date.getTime() % DAY_MS === 0
    ? [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
    : [date.getFullYear(), date.getMonth(), date.getDate()];
  return `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
