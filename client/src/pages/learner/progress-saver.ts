/**
 * @module client/pages/learner/progress-saver
 * @description Sends the progress of an attempt so that a failed save neither passes unnoticed
 * nor loses an answer.
 *
 * The attempt screen saves on every answer and every step. Sent as independent requests, two of
 * them could arrive out of order and the older one would win, and a refusal ended up in the
 * browser console while the learner went on answering. Here the saves form a queue of one:
 *
 * - while a request is in flight, later saves are merged into ONE pending body. Merging is by
 *   field, so what only an earlier save carried (`shuffleMappings` of the start) is kept;
 * - a dropped connection, a server error and a rate limit are retried on a schedule until the
 *   save goes through;
 * - an ended session is not retried on its own — only the next answer tries again, because the
 *   learner may have signed in in another tab;
 * - a finished or deleted attempt ends the queue: there is nothing left to save into.
 *
 * Every trouble is reported once, not on each retry; how it is shown is up to the screen.
 */

/** Why progress is not being saved. */
export type SaveTrouble =
  /** The network or the server failed; the save is being retried. */
  | "failed"
  /** The session ended (401) or belongs to somebody else now (403). */
  | "signed-out"
  /** The attempt has already been finished. */
  | "finished"
  /** The attempt no longer exists: a forced republish deleted it. */
  | "gone";

/** Dependencies of {@link createProgressSaver}. */
export interface ProgressSaverOptions {
  /** Sends one body; a rejection means the request did not reach the server. */
  send: (body: Record<string, unknown>) => Promise<Response>;
  onTrouble: (kind: SaveTrouble) => void;
  /** The first save that went through after a trouble. */
  onRecovered: () => void;
  /** Pauses between retries; the last one repeats. */
  retryDelaysMs?: readonly number[];
}

/** The queue of one attempt. */
export interface ProgressSaver {
  save(body: Record<string, unknown>): void;
  /** Ends the queue: no retry, no further request, no report about the one in flight. */
  stop(): void;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000];

/** What the server's answer means for the queue; `null` — the save went through. */
async function troubleOf(response: Response): Promise<SaveTrouble | null> {
  if (response.ok) return null;
  if (response.status === 401 || response.status === 403) return "signed-out";
  if (response.status === 404) return "gone";
  if (response.status === 400) {
    const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
    if (body?.code === "attempt_finished") return "finished";
  }
  return "failed";
}

/**
 * One request at a time; while it is in flight, later progress is merged into one pending body.
 *
 * @param opts transport, reports and the retry schedule
 * @returns the queue; create one per attempt
 */
export function createProgressSaver(opts: ProgressSaverOptions): ProgressSaver {
  const delays = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let pending: Record<string, unknown> | null = null;
  let inFlight = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retries = 0;
  let trouble: SaveTrouble | null = null;
  let stopped = false;

  const flush = async (): Promise<void> => {
    if (stopped || inFlight || !pending) return;
    const body = pending;
    pending = null;
    inFlight = true;
    const met = await opts.send(body).then(troubleOf, (): SaveTrouble => "failed");
    inFlight = false;
    if (stopped) return;

    if (met === null) {
      retries = 0;
      const recovered = trouble !== null;
      trouble = null;
      if (recovered) opts.onRecovered();
      void flush();
      return;
    }

    if (met === "finished" || met === "gone") {
      stopped = true;
    } else {
      // Not saved, so it stays owed; fields saved again meanwhile are newer and win.
      pending = { ...body, ...(pending ?? {}) };
      if (met === "failed") {
        const delay = delays[Math.min(retries, delays.length - 1)];
        retries += 1;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void flush();
        }, delay);
      }
    }
    if (met !== trouble) {
      trouble = met;
      opts.onTrouble(met);
    }
  };

  return {
    save(body) {
      if (stopped) return;
      pending = { ...(pending ?? {}), ...body };
      if (retryTimer === null) void flush();
    },
    stop() {
      stopped = true;
      pending = null;
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
    },
  };
}
