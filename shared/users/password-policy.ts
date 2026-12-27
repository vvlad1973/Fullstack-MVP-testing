/**
 * @module shared/users/password-policy
 *
 * The one rule of a NEW password, for the screens and for the server. A password set before the
 * rule keeps working: the rule is asked only when a password is being set.
 *
 * `scripts/deploy/{set-password,create-admin}.mjs` run inside the container without this module and
 * carry a copy between `password-policy` markers; `password-policy.test.ts` checks the copies.
 */

/** Shortest password allowed. */
export const MIN_PASSWORD_LENGTH = 8;

/** Why a password is not accepted. */
export type PasswordRefusal = "too_short" | "bad_characters";

/** Printable ASCII without the space: Latin letters, digits and signs. */
const ALLOWED = /^[\x21-\x7e]+$/;

/**
 * Check a new password.
 *
 * @param password The password as typed.
 * @returns The reason of the refusal, or `null` when the password is accepted.
 */
export function passwordRefusal(password: string): PasswordRefusal | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "too_short";
  return ALLOWED.test(password) ? null : "bad_characters";
}
