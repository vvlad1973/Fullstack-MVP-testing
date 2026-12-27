/**
 * @module server/utils/password-refusal
 *
 * Answer bodies of a refused new password, shared by every route that sets one.
 */
import { MIN_PASSWORD_LENGTH, passwordRefusal, type PasswordRefusal } from "@shared/users/password-policy";

const BODY: Readonly<Record<PasswordRefusal, { readonly error: string; readonly code: string }>> = {
  too_short: { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`, code: "password_too_short" },
  bad_characters: { error: "Password may contain only Latin letters, digits and signs", code: "password_bad_characters" },
};

/**
 * Check a password that came in a request.
 *
 * @param password Value from the body; anything but a string is refused as too short.
 * @returns The body of the 400 answer, or `null` when the password is accepted.
 */
export function refusedPassword(password: unknown): { error: string; code: string } | null {
  const refusal = passwordRefusal(typeof password === "string" ? password : "");
  return refusal && BODY[refusal];
}
