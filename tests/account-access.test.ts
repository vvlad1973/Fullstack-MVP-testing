/**
 * @module tests/account-access
 *
 * Whether an account may be used: blocked, expired or open. The last day of the term counts in
 * full, and an already open session is given a grace period so that a person who is taking a test
 * at midnight does not lose the attempt.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OPEN_SESSION_GRACE_MS, accountRefusal } from "../server/services/account-access";

const originalZone = process.env.TZ;
beforeEach(() => { process.env.TZ = "Europe/Moscow"; });
afterEach(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

const lastDay = new Date("2026-12-31T00:00:00.000Z");
const at = (moscow: string) => new Date(`${moscow}+03:00`);

describe("accountRefusal", () => {
  it("opens an account without a term", () => {
    expect(accountRefusal({ status: "active", expiresAt: null }, at("2099-01-01T00:00:00"))).toBeNull();
    expect(accountRefusal({ status: "pending", expiresAt: null }, at("2099-01-01T00:00:00"))).toBeNull();
  });

  it("counts the last day in full", () => {
    const user = { status: "active", expiresAt: lastDay } as const;
    expect(accountRefusal(user, at("2026-12-31T03:00:00"))).toBeNull();
    expect(accountRefusal(user, at("2026-12-31T23:59:59"))).toBeNull();
    expect(accountRefusal(user, at("2027-01-01T00:00:00"))).toBe("expired");
  });

  it("lets an open session live one more day and not longer", () => {
    const user = { status: "active", expiresAt: lastDay } as const;
    expect(OPEN_SESSION_GRACE_MS).toBe(24 * 60 * 60 * 1000);
    expect(accountRefusal(user, at("2027-01-01T23:59:59"), OPEN_SESSION_GRACE_MS)).toBeNull();
    expect(accountRefusal(user, at("2027-01-02T00:00:00"), OPEN_SESSION_GRACE_MS)).toBe("expired");
  });

  it.each(["inactive", "deleted"] as const)("a %s account is blocked whatever its term", (status) => {
    const now = at("2027-06-01T12:00:00");
    expect(accountRefusal({ status, expiresAt: null }, now)).toBe("blocked");
    expect(accountRefusal({ status, expiresAt: lastDay }, now)).toBe("blocked");
    expect(accountRefusal({ status, expiresAt: new Date("2030-01-01") }, now, OPEN_SESSION_GRACE_MS)).toBe("blocked");
  });
});
