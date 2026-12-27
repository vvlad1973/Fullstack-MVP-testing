/**
 * @module tests/adaptive-hub
 * @description State of an adaptive run for the sections menu: which topic is running, which
 * are closed, which may be opened, and when the learner may finish.
 */
import { describe, it, expect } from "vitest";
import {
  NO_TOPIC,
  adaptiveHubSections,
  adaptiveHubView,
  adaptiveRouterPolicy,
  canFinishFromHub,
  isHubRun,
  topicOpening,
} from "../server/services/adaptive-hub";

const topic = (topicId: string, over: Record<string, unknown> = {}) => ({
  topicId,
  topicName: `Тема ${topicId}`,
  finalLevelIndex: null as number | null,
  status: "pending",
  timeLimitMinutes: null,
  levelsState: [{ answeredQuestionIds: [] as string[] }],
  ...over,
});
const run = (topics: ReturnType<typeof topic>[], over: Record<string, unknown> = {}) => ({
  flowMode: "router_by_topics",
  currentTopicIndex: NO_TOPIC,
  topics,
  ...over,
});
const policy = (router: unknown) => ({ mode: "router_by_topics", router });
const passed = { status: "completed", finalLevelIndex: 0 };
const failed = { status: "completed", finalLevelIndex: null };

describe("adaptive-hub", () => {
  it("an attempt made before the menu existed is not a menu run", () => {
    expect(isHubRun({})).toBe(false);
    expect(isHubRun({ flowMode: "linear_by_topics" })).toBe(false);
    expect(isHubRun({ flowMode: "router_by_topics" })).toBe(true);
  });

  it("reports closed, running and untouched topics; passed means a confirmed level", () => {
    const view = adaptiveHubView(
      run([topic("a", passed), topic("b", failed), topic("c", { status: "in_progress" }), topic("d")], {
        currentTopicIndex: 2,
      }),
    );
    expect(view).toEqual({
      topicStates: { a: "completed", b: "completed", c: "inProgress", d: "notStarted" },
      sectionResults: { a: { passed: true }, b: { passed: false } },
      currentTopicId: "c",
    });
  });

  it("without a menu the current topic counts as started from its first answer", () => {
    const fresh = run([topic("a", { status: "in_progress" }), topic("b", { status: "in_progress" })], {
      flowMode: undefined,
      currentTopicIndex: 0,
    });
    expect(adaptiveHubView(fresh).topicStates).toEqual({ a: "notStarted", b: "notStarted" });
    fresh.topics[0].levelsState[0].answeredQuestionIds.push("q1");
    expect(adaptiveHubView(fresh).topicStates).toEqual({ a: "inProgress", b: "notStarted" });
  });

  it("cards carry the obligation and the limit, never a question count", () => {
    const cards = adaptiveHubSections(run([topic("a", { timeLimitMinutes: 5 }), topic("b")]), [
      { topicId: "a", required: true },
      { topicId: "b", required: false },
    ]);
    expect(cards).toEqual([
      { topicId: "a", topicName: "Тема a", required: true, timeLimitMinutes: 5 },
      { topicId: "b", topicName: "Тема b", required: false, timeLimitMinutes: null },
    ]);
  });

  it("opens a topic by completion and by success", () => {
    const completed = policy({ sectionUnlockRules: { b: { mode: "after_sections_completed", sectionIds: ["a"] } } });
    const success = policy({ sectionUnlockRules: { b: { mode: "after_sections_passed", sectionIds: ["a"] } } });
    expect(topicOpening(run([topic("a"), topic("b")]), "b", completed)).toBe("locked");
    expect(topicOpening(run([topic("a", failed), topic("b")]), "b", completed)).toBe("open");
    expect(topicOpening(run([topic("a", failed), topic("b")]), "b", success)).toBe("locked");
    expect(topicOpening(run([topic("a", passed), topic("b")]), "b", success)).toBe("open");
  });

  it("never opens a closed topic, a second topic or an unknown one", () => {
    const busy = run([topic("a", { status: "in_progress" }), topic("b")], { currentTopicIndex: 0 });
    expect(topicOpening(busy, "a", policy({}))).toBe("running");
    expect(topicOpening(busy, "b", policy({}))).toBe("busy");
    expect(topicOpening(run([topic("a", failed)]), "a", policy({}))).toBe("closed");
    expect(topicOpening(run([topic("a")]), "zzz", policy({}))).toBe("unknown");
    expect(topicOpening(run([topic("a")]), undefined, policy({}))).toBe("unknown");
  });

  it("does not wait for a topic the attempt does not deliver", () => {
    const rules = policy({ sectionUnlockRules: { b: { mode: "after_sections_completed", sectionIds: ["gone"] } } });
    expect(topicOpening(run([topic("b")]), "b", rules)).toBe("open");
    expect(adaptiveRouterPolicy(run([topic("b")]), rules).sectionUnlockRules.b.sectionIds).toEqual([]);
  });

  it("finishing waits for the required topics only", () => {
    const sections = [{ topicId: "a", required: true }, { topicId: "b", required: false }];
    expect(canFinishFromHub(run([topic("a"), topic("b", passed)]), sections, policy({}))).toBe(false);
    expect(canFinishFromHub(run([topic("a", failed), topic("b")]), sections, policy({}))).toBe(true);
  });

  it("a topic closed without a level does not hold the learner under the strict policy", () => {
    const strict = policy({
      completionPolicy: "all_required_passed",
      sectionUnlockRules: { b: { mode: "after_sections_passed", sectionIds: ["a"] } },
    });
    const sections = [{ topicId: "a" }, { topicId: "b" }];
    expect(canFinishFromHub(run([topic("a", passed), topic("b")]), sections, strict)).toBe(false);
    // «b» can never open any more, and «a» can never be passed.
    expect(canFinishFromHub(run([topic("a", failed), topic("b")]), sections, strict)).toBe(true);
  });

  it("refuses to finish from the menu while a topic is running", () => {
    const busy = run([topic("a", { status: "in_progress" })], { currentTopicIndex: 0 });
    expect(canFinishFromHub(busy, [{ topicId: "a", required: false }], policy({}))).toBe(false);
  });
});
