/**
 * @module tests/failure-limiter
 *
 * The limiter counts FAILURES only. A failure is booked before the check and returned after a
 * success: were it written down afterwards, a hundred requests sent at once would all pass.
 */
import { describe, expect, it } from "vitest";
import { FailureLimiter } from "../server/utils/failure-limiter";

const WINDOW = 15 * 60 * 1000;

describe("FailureLimiter", () => {
  it("lets the limit through and refuses the next one", () => {
    const limiter = new FailureLimiter(() => 3, WINDOW);
    for (let i = 0; i < 3; i += 1) expect(limiter.reserve("k", 1000 + i)).not.toBeNull();
    expect(limiter.reserve("k", 1010)).toBeNull();
    expect(limiter.reserve("other", 1010)).not.toBeNull();
  });

  it("a released booking does not count, and releasing twice returns one place", () => {
    const limiter = new FailureLimiter(() => 2, WINDOW);
    limiter.reserve("k", 0);
    const second = limiter.reserve("k", 1);
    second!.release();
    second!.release();
    expect(limiter.reserve("k", 2)).not.toBeNull();
    expect(limiter.reserve("k", 3)).toBeNull();
  });

  it("frees places as the failures leave the window and says when the first one will", () => {
    const limiter = new FailureLimiter(() => 2, WINDOW);
    limiter.reserve("k", 0);
    limiter.reserve("k", 60_000);
    expect(limiter.reserve("k", 120_000)).toBeNull();
    expect(limiter.retryAfterMs("k", 120_000)).toBe(WINDOW - 120_000);
    expect(limiter.reserve("k", WINDOW)).not.toBeNull();
    expect(limiter.reserve("k", WINDOW)).toBeNull();
    expect(limiter.retryAfterMs("k", WINDOW)).toBe(60_000);
  });

  it("asks for no wait while there is room", () => {
    const limiter = new FailureLimiter(() => 2, WINDOW);
    expect(limiter.retryAfterMs("k", 0)).toBe(0);
    limiter.reserve("k", 0);
    expect(limiter.retryAfterMs("k", 1)).toBe(0);
  });

  it("reads the limit anew each time, as the configuration is loaded after the module", () => {
    let limit = 1;
    const limiter = new FailureLimiter(() => limit, WINDOW);
    limiter.reserve("k", 0);
    expect(limiter.reserve("k", 1)).toBeNull();
    limit = 2;
    expect(limiter.reserve("k", 2)).not.toBeNull();
  });

  it("forgets keys whose failures are all out of the window", () => {
    const limiter = new FailureLimiter(() => 5, WINDOW);
    for (let i = 0; i < 50; i += 1) limiter.reserve(`address-${i}`, i);
    expect(limiter.size).toBe(50);
    limiter.reserve("later", 3 * WINDOW);
    expect(limiter.size).toBe(1);
  });

  it("keeps nothing for a key whose bookings were all returned", () => {
    const limiter = new FailureLimiter(() => 5, WINDOW);
    limiter.reserve("k", 0)!.release();
    expect(limiter.size).toBe(0);
  });
});
