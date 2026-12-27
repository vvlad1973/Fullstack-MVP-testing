/**
 * @module server/services/attempt-step
 *
 * One step of an attempt that several requests may move at once: an answer, the end of a topic's
 * time, the finish and the ping of the section timer all compute the next state from the one they
 * have read, and arrive together exactly when the time is running out.
 *
 * The step is written only over the attempt it was computed from (`attempts.revision`). When another
 * request got there first, the attempt is read again and the step is decided anew: whoever is written
 * first stands, and the second takes it into account. No row lock is held, so a step that reads the
 * test version meanwhile does not keep a database connection waiting.
 */
import type { Attempt } from "@shared/schema";
import { storage } from "../storage";

/** How many times a step is decided before the attempt is called busy. */
const MAX_TRIES = 8;

/** What a step has decided from the attempt it was given. */
export interface AttemptStep<T> {
  /** What to write; absent when the step changes nothing. */
  patch?: Partial<Attempt>;
  /** Runs once, after the write: side effects and the answer belong here, never in `decide`. */
  done: () => T | Promise<T>;
}

/** Other requests kept writing the attempt: the step was not made, and nothing of it is stored. */
export class AttemptBusyError extends Error {
  constructor(id: string) {
    super(`Attempt ${id} is being changed by other requests`);
    this.name = "AttemptBusyError";
  }
}

/**
 * Make one step of an attempt.
 *
 * @param id     The attempt.
 * @param decide Computes the step from the attempt as it is now; `undefined` when there is none. May
 *   be called several times, so it must have no side effects.
 * @returns What `done` of the decision that was kept has returned.
 * @throws {AttemptBusyError} After {@link MAX_TRIES} refused writes.
 */
export async function stepAttempt<T>(
  id: string,
  decide: (attempt: Attempt | undefined) => Promise<AttemptStep<T>>,
): Promise<T> {
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const attempt = await storage.getAttempt(id);
    const step = await decide(attempt);
    if (!attempt || !step.patch || (await storage.saveAttemptStep(attempt, step.patch))) return step.done();
  }
  throw new AttemptBusyError(id);
}
