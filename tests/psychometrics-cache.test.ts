/**
 * @module tests/psychometrics-cache
 * @description FIX-025: the cache of the psychometrics calculation. Requests that come while a calculation is
 * running share it, a failure is not remembered, and a reset during a calculation keeps its outdated result out
 * of the cache.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../server/storage", () => ({ storage: {} }));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { cached, resetPsychometricsCache } from "../server/services/analytics/test-psychometrics";

const KEY = JSON.stringify({ testId: "t1", version: 1 });

/** A promise settled from outside. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => resetPsychometricsCache());

describe("cached", () => {
  it("runs one calculation for two simultaneous requests", async () => {
    const run = deferred<number>();
    const compute = vi.fn(() => run.promise);

    const both = Promise.all([cached(KEY, compute), cached(KEY, compute)]);
    run.resolve(7);

    expect(await both).toEqual([7, 7]);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(await cached(KEY, compute)).toBe(7);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it("does not remember a failure", async () => {
    const run = deferred<number>();
    const failing = vi.fn(() => run.promise);
    const both = Promise.allSettled([cached(KEY, failing), cached(KEY, failing)]);
    run.reject(new Error("database is away"));

    expect((await both).map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(await cached(KEY, async () => 5)).toBe(5);
  });

  it.each([["one test", "t1"], ["everything", undefined]])(
    "a reset of %s during a calculation keeps its result out of the cache",
    async (_name, testId) => {
      const stale = deferred<string>();
      const first = cached(KEY, () => stale.promise);
      resetPsychometricsCache(testId);
      const fresh = deferred<string>();
      const second = cached(KEY, () => fresh.promise);

      fresh.resolve("new");
      expect(await second).toBe("new");
      stale.resolve("old");
      expect(await first).toBe("old");

      expect(await cached(KEY, async () => "recomputed")).toBe("new");
    },
  );

  it("a reset of another test leaves the running calculation shared", async () => {
    const run = deferred<number>();
    const compute = vi.fn(() => run.promise);
    const first = cached(KEY, compute);
    resetPsychometricsCache("t2");
    const second = cached(KEY, compute);
    run.resolve(1);

    expect(await Promise.all([first, second])).toEqual([1, 1]);
    expect(compute).toHaveBeenCalledTimes(1);
  });
});
