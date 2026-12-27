/**
 * @module server/utils/failure-limiter
 *
 * A counter of FAILED attempts within a sliding window, kept in memory.
 *
 * A failure is booked before the check it belongs to and returned after a success. Written down
 * afterwards, it would come too late: a hundred requests sent at once would all find the counter
 * empty and all reach the check.
 */

/** A place taken in advance; {@link release} returns it when the attempt turned out not to fail. */
export interface FailureBooking {
  release(): void;
}

/** The moment of one failure. An object, so that a booking can find exactly its own entry. */
interface Failure {
  at: number;
}

/** Counts failures per key and refuses the ones over the limit. */
export class FailureLimiter {
  private readonly failures = new Map<string, Failure[]>();
  private nextSweep = 0;

  /**
   * @param limit How many failures one key may have in the window; read on every call, because the
   *   configuration is loaded after the modules are.
   * @param windowMs Length of the window.
   */
  constructor(private readonly limit: () => number, private readonly windowMs: number) {}

  /** How many keys are remembered now. */
  get size(): number {
    return this.failures.size;
  }

  /**
   * Book a failure in advance.
   *
   * @param key Who is attempting.
   * @param now Current time in milliseconds.
   * @returns The booking, or `null` when the key is over the limit and must not be let through.
   */
  reserve(key: string, now: number = Date.now()): FailureBooking | null {
    this.sweep(now);
    const failures = this.current(key, now);
    if (failures.length >= this.limit()) return null;

    const failure: Failure = { at: now };
    this.failures.set(key, [...failures, failure]);
    return {
      release: () => {
        const rest = (this.failures.get(key) ?? []).filter((item) => item !== failure);
        if (rest.length > 0) this.failures.set(key, rest);
        else this.failures.delete(key);
      },
    };
  }

  /**
   * How long the key has to wait for a free place.
   *
   * @param key Who is attempting.
   * @param now Current time in milliseconds.
   * @returns Milliseconds; zero when there is a place already.
   */
  retryAfterMs(key: string, now: number = Date.now()): number {
    const failures = this.current(key, now);
    const blocking = failures[failures.length - this.limit()];
    return blocking ? blocking.at + this.windowMs - now : 0;
  }

  /** The failures of the key that are still inside the window, oldest first. */
  private current(key: string, now: number): Failure[] {
    return (this.failures.get(key) ?? []).filter((item) => item.at > now - this.windowMs);
  }

  /** Once per window, forget the keys that have nothing left in it. */
  private sweep(now: number): void {
    if (now < this.nextSweep) return;
    this.nextSweep = now + this.windowMs;
    for (const key of [...this.failures.keys()]) {
      if (this.current(key, now).length === 0) this.failures.delete(key);
    }
  }
}
