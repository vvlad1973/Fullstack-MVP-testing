/**
 * @module pages/learner/__tests__/progress-saver.test
 * @description The queue behind «save-progress»: one request at a time, nothing lost while a
 * request is in flight or the network is down, and every refusal named exactly once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgressSaver, type SaveTrouble } from "../progress-saver";

type Body = Record<string, unknown>;
const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A saver over a scripted server: every request waits until the test answers it. */
function harness() {
  const sent: Body[] = [];
  const waiting: Array<{ resolve: (r: Response) => void; reject: (e: Error) => void }> = [];
  const troubles: SaveTrouble[] = [];
  const recovered = vi.fn();
  const saver = createProgressSaver({
    send: (body) => {
      sent.push(body);
      return new Promise<Response>((resolve, reject) => waiting.push({ resolve, reject }));
    },
    onTrouble: (kind) => troubles.push(kind),
    onRecovered: recovered,
    retryDelaysMs: [2000, 5000],
  });
  const answer = async (response: Response | Error) => {
    const next = waiting.shift()!;
    if (response instanceof Error) next.reject(response);
    else next.resolve(response);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { saver, sent, troubles, recovered, answer };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createProgressSaver — one request at a time", () => {
  it("holds the next save until the first is answered and sends only the last of three", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    h.saver.save({ currentIndex: 1 });
    h.saver.save({ currentIndex: 2 });
    h.saver.save({ currentIndex: 3 });
    expect(h.sent).toEqual([{ currentIndex: 0 }]);
    await h.answer(reply(200));
    expect(h.sent).toEqual([{ currentIndex: 0 }, { currentIndex: 3 }]);
    await h.answer(reply(200));
    expect(h.sent).toHaveLength(2);
  });

  it("keeps a field only an earlier save carried", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    h.saver.save({ answers: {}, shuffleMappings: { q1: [1, 0] } });
    h.saver.save({ answers: { q1: 0 }, currentIndex: 1 });
    await h.answer(reply(200));
    expect(h.sent[1]).toEqual({ answers: { q1: 0 }, currentIndex: 1, shuffleMappings: { q1: [1, 0] } });
  });
});

describe("createProgressSaver — the save does not go through", () => {
  for (const [name, failure] of [
    ["network", new TypeError("Failed to fetch")],
    ["500", reply(500)],
    ["429", reply(429)],
  ] as const) {
    it(`${name}: says «failed» once, retries on schedule, reports the recovery`, async () => {
      const h = harness();
      h.saver.save({ answers: { q1: 0 }, shuffleMappings: { q1: [1, 0] } });
      await h.answer(failure instanceof Error ? failure : failure.clone());
      expect(h.troubles).toEqual(["failed"]);

      await vi.advanceTimersByTimeAsync(1999);
      expect(h.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.sent).toHaveLength(2);

      await h.answer(reply(503));
      expect(h.troubles).toEqual(["failed"]);
      // What was answered meanwhile travels with the retry; the unsent fields are not lost.
      h.saver.save({ answers: { q1: 0, q2: 1 } });
      expect(h.sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.sent[2]).toEqual({ answers: { q1: 0, q2: 1 }, shuffleMappings: { q1: [1, 0] } });

      expect(h.recovered).not.toHaveBeenCalled();
      await h.answer(reply(200));
      expect(h.recovered).toHaveBeenCalledTimes(1);
    });
  }

  it("repeats the last delay for as long as the network is down", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    await h.answer(reply(500));
    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 3; i++) {
      await h.answer(reply(500));
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(h.sent).toHaveLength(5);
    expect(h.troubles).toEqual(["failed"]);
  });

  it("an ordinary save reports no recovery", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    await h.answer(reply(200));
    expect(h.recovered).not.toHaveBeenCalled();
  });

  for (const status of [401, 403]) {
    it(`${status}: «signed-out», no retry on its own; the next answer tries again with everything unsent`, async () => {
      const h = harness();
      h.saver.save({ answers: { q1: 0 }, shuffleMappings: { q1: [1, 0] } });
      await h.answer(reply(status));
      expect(h.troubles).toEqual(["signed-out"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.sent).toHaveLength(1);

      h.saver.save({ answers: { q1: 0, q2: 1 } });
      expect(h.sent[1]).toEqual({ answers: { q1: 0, q2: 1 }, shuffleMappings: { q1: [1, 0] } });
      await h.answer(reply(status));
      expect(h.troubles).toEqual(["signed-out"]);

      h.saver.save({ answers: { q1: 0, q2: 1, q3: 1 } });
      await h.answer(reply(200));
      expect(h.recovered).toHaveBeenCalledTimes(1);
    });
  }

  it("400 attempt_finished: «finished», and nothing is sent any more", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    await h.answer(reply(400, { code: "attempt_finished" }));
    expect(h.troubles).toEqual(["finished"]);
    h.saver.save({ currentIndex: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toHaveLength(1);
  });

  it("404: «gone», and nothing is sent any more", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    await h.answer(reply(404));
    expect(h.troubles).toEqual(["gone"]);
    h.saver.save({ currentIndex: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toHaveLength(1);
  });
});

describe("createProgressSaver — stop", () => {
  it("cancels the retry", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    await h.answer(reply(500));
    h.saver.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toHaveLength(1);
  });

  it("a request already on its way reports nothing: its answer belongs to a finished run", async () => {
    const h = harness();
    h.saver.save({ currentIndex: 0 });
    h.saver.save({ currentIndex: 1 });
    h.saver.stop();
    await h.answer(reply(400, { code: "attempt_finished" }));
    expect(h.troubles).toEqual([]);
    expect(h.sent).toHaveLength(1);
  });
});
