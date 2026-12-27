/**
 * @module server/services/account-access
 *
 * The one rule deciding whether an account may be used. Every door asks it: the password sign-in,
 * the assignment link and the guards of the routes.
 *
 * A blocked account is refused everywhere and at once. The term closes the DOOR rather than the
 * session: a person taking a test at midnight of the last day must not lose the attempt, so the
 * guards give an open session {@link OPEN_SESSION_GRACE_MS} on top of the term.
 */
import type { User } from "@shared/schema";
import { isBlockedStatus } from "@shared/users/deleted-user";
import { endOfCalendarDay } from "../utils/calendar-day";

/** Why an account cannot be used. */
export type AccountRefusal = "blocked" | "expired";

/** How long an open session outlives the term of its account. */
export const OPEN_SESSION_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Answer body of a refused account. `code` tells the client which text to show; `error` is for
 * whoever reads the answer by hand.
 */
export const ACCOUNT_REFUSED: Readonly<Record<AccountRefusal, { readonly error: string; readonly code: string }>> = {
  blocked: { error: "Account is deactivated. Please contact administrator.", code: "account_blocked" },
  expired: { error: "Account term has expired. Please contact administrator.", code: "account_expired" },
};

/**
 * Whether the account is closed at the given moment.
 *
 * @param user The account.
 * @param now The moment to judge by.
 * @param graceMs Extra time after the end of the term; zero for a new sign-in.
 * @returns The reason, or `null` when the account is open. A block outranks the term.
 */
export function accountRefusal(
  user: Pick<User, "status" | "expiresAt">,
  now: Date,
  graceMs = 0,
): AccountRefusal | null {
  if (isBlockedStatus(user.status)) return "blocked";
  if (user.expiresAt && endOfCalendarDay(user.expiresAt).getTime() + graceMs < now.getTime()) return "expired";
  return null;
}
