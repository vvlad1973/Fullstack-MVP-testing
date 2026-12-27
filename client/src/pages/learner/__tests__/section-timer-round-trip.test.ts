/**
 * @module client/pages/learner/__tests__/section-timer-round-trip.test
 *
 * Moving from one topic to another, both halves of the timer together: the real page hook talks to
 * the real server rules (`applyPing`) over one shared attempt state. Each half is right on its own
 * terms, so only the pair shows what a move does: the page reports «left A» and «entered B» as two
 * requests, and the network may deliver them in any order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import {
  applyPing,
  buildLeavePolicy,
  readState,
  type SectionTimerState,
} from "../../../../../server/services/section-timer";
import { useAdaptiveSectionTimer, useSectionTimer } from "../use-section-timer";

type Body = { topicId: string | null; runId?: string; seq?: number };

const QUESTIONS = ["A", "B"].map((topicId) => ({ topicId, sectionTimeLimitMinutes: null }));

let state: SectionTimerState;
let flat: boolean;
/** Requests on their way: the test decides which one the server handles next. */
let inFlight: Array<{ body: Body; deliver: () => void }>;

beforeEach(() => {
  state = readState(null);
  inFlight = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn((_url: string, init: { body: string }) => new Promise((resolve) => {
    const body = JSON.parse(init.body) as Body;
    inFlight.push({
      body,
      deliver: () => {
        const policy = buildLeavePolicy({
          closeSectionOnLeave: true,
          testLimitMinutes: 30,
          sectionLimits: new Map([["A", null], ["B", null]]),
          flat,
        });
        const answer = applyPing(state, body.topicId, null, Date.now(), body.runId ?? null, policy, body.seq);
        state = answer.state;
        resolve({ ok: true, json: async () => answer.view });
      },
    });
  })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Let the server handle the request at `index` of those on their way. */
const deliver = (index: number) => act(async () => {
  inFlight.splice(index, 1)[0].deliver();
  await vi.advanceTimersByTimeAsync(0);
});
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const standard = (onExpire: () => void) =>
  renderHook(({ index }) =>
    useSectionTimer({ attemptId: "a1", questions: QUESTIONS, currentIndex: index, enabled: true, onExpire }),
  { initialProps: { index: 0 } });
const adaptive = (onExpire: () => void) =>
  renderHook(({ index }) =>
    useAdaptiveSectionTimer({ attemptId: "a1", topicId: QUESTIONS[index].topicId, limitMinutes: null, enabled: true, onExpire }),
  { initialProps: { index: 0 } });

/** Each order handles «left A» and «entered B», which are sent together, in its own way. */
const ORDERS: Array<[string, () => Promise<void>]> = [
  ["in turn", async () => { await deliver(0); await deliver(0); }],
  ["«entered» first", async () => { await deliver(1); await deliver(0); }],
  ["«left» after the next ping from B", async () => {
    await deliver(1);
    await pass(10_000);
    await deliver(1);
    await deliver(0);
  }],
];

describe.each([["standard", standard], ["adaptive", adaptive]])("%s page: moving from topic A to topic B", (_page, mount) => {
  describe.each(ORDERS)("handled %s", (_order, handle) => {
    it.each([
      ["a test without sections stays open", true, []],
      ["a test with sections closes only the one left", false, ["A"]],
    ])("%s", async (_name, isFlat, closed) => {
      flat = isFlat;
      const onExpire = vi.fn();
      const { rerender } = mount(onExpire);
      await deliver(0);
      await pass(3_000);
      rerender({ index: 1 });
      expect(inFlight.map((r) => r.body.topicId)).toEqual([null, "B"]);
      await handle();
      expect(state.gate.closed).toEqual(closed);
      expect(onExpire).not.toHaveBeenCalled();

      // And the topic entered goes on taking pings.
      await pass(10_000);
      await deliver(0);
      expect(state.gate.closed).toEqual(closed);
      expect(onExpire).not.toHaveBeenCalled();
    });
  });
});
