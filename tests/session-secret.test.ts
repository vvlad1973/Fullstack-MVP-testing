/**
 * @module tests/session-secret
 * @description The secret that signs session cookies (FIX-003). A known value lets anyone forge the
 * cookie of any user, so a deployed instance must refuse to start on it rather than warn.
 */
import { describe, it, expect } from "vitest";

import { resolveSessionSecret } from "../server/session-secret";

const TEMPLATES = ["scorm-test-constructor-secret", "your-secret-key-change-in-production"];

describe("resolveSessionSecret in production", () => {
  it.each(["", "   ", ...TEMPLATES, `  ${TEMPLATES[1]}  `])("refuses %j and names the variable", (value) => {
    expect(() => resolveSessionSecret(value, true)).toThrow(/SESSION_SECRET/);
  });

  it("never repeats the refused value in the message", () => {
    // The message goes to the log.
    expect(() => resolveSessionSecret(TEMPLATES[0], true)).not.toThrow(new RegExp(TEMPLATES[0]));
  });

  it("returns an ordinary value as it is, spaces included", () => {
    // Trimming would change the signature and sign everybody out.
    for (const value of ["3f9c1d7be2", " with spaces around "]) {
      expect(resolveSessionSecret(value, true)).toBe(value);
    }
  });
});

describe("resolveSessionSecret in development", () => {
  it("lets a template value through", () => {
    for (const value of TEMPLATES) expect(resolveSessionSecret(value, false)).toBe(value);
  });

  it("replaces a missing value with a random one", () => {
    const first = resolveSessionSecret("", false);
    const second = resolveSessionSecret("  ", false);
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(second).not.toBe(first);
  });
});
