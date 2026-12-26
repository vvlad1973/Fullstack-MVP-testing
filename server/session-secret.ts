/**
 * @module server/session-secret
 *
 * The secret that signs session cookies (FIX-003). Whoever knows it can forge the cookie of any
 * user, so a value published in this repository is as good as no secret at all. A deployed
 * instance therefore refuses to start on one: a warning in the log was there before, and nobody
 * had to read it.
 *
 * Pure: the caller passes the configured value and the environment, reports the error and stops.
 */
import { randomBytes } from "node:crypto";

/** Values that were ever shipped as a default or a template, and are therefore public. */
const TEMPLATE_SECRETS: readonly string[] = [
  "scorm-test-constructor-secret",
  "your-secret-key-change-in-production",
];

/** Below this length the secret works but deserves a warning. */
export const MIN_SESSION_SECRET_LENGTH = 32;

/**
 * Choose the session secret, or refuse to.
 *
 * Development keeps working out of the box: a template value passes, and a missing one is replaced
 * by a random secret that lives as long as the process (a restart signs everybody out).
 *
 * @param configured Value of `session.secret` from the configuration; empty when not set.
 * @param production Whether this is a deployed instance (`NODE_ENV === "production"`).
 * @returns The secret to sign cookies with; a configured value is returned untouched.
 * @throws Error naming `SESSION_SECRET` when the value is unusable in production. The value itself
 *   is never repeated: the message goes to the log.
 */
export function resolveSessionSecret(configured: string, production: boolean): string {
  const value = configured.trim();
  if (production) {
    if (value === "") {
      throw new Error("SESSION_SECRET is not set: put a random value into .env and start again");
    }
    if (TEMPLATE_SECRETS.includes(value)) {
      throw new Error("SESSION_SECRET is a published template value: put a random value into .env and start again");
    }
    return configured;
  }
  return value === "" ? randomBytes(32).toString("hex") : configured;
}
