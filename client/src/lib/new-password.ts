/**
 * @module client/src/lib/new-password
 *
 * The rule of a new password (`shared/users/password-policy`) in the words of the screens.
 */
import { z } from "zod";
import { passwordRefusal } from "@shared/users/password-policy";
import { t } from "./i18n";

/**
 * What is wrong with a new password.
 *
 * @param password The password as typed.
 * @returns The text for the field, or `undefined` when the password is accepted.
 */
export function newPasswordError(password: string): string | undefined {
  const refusal = passwordRefusal(password);
  if (!refusal) return undefined;
  return refusal === "too_short" ? t.users.passwordMinLength : t.users.passwordInvalidChars;
}

/** Form field of a new password. */
export const newPasswordField = z.string().superRefine((value, ctx) => {
  const message = newPasswordError(value);
  if (message) ctx.addIssue({ code: "custom", message });
});
