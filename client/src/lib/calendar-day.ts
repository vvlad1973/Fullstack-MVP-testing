/**
 * @module lib/calendar-day
 *
 * Printing of deadlines: the term of an access link, the due date of an assignment.
 *
 * A deadline is a DAY, not a moment. The server names it as `YYYY-MM-DD` or, when it returns a
 * stored row, as midnight UTC of that day. Both start with the day itself, so it is cut out of the
 * string: put through `Date`, midnight UTC prints as the day before anywhere west of Greenwich.
 */

/**
 * Print a deadline as «дд.мм.гггг».
 *
 * @param value `YYYY-MM-DD` or an ISO stamp of midnight UTC; empty — no term.
 * @returns The day, «—» without one; a value of another shape is returned as it is.
 */
export function formatCalendarDay(value: string | null | undefined): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}
