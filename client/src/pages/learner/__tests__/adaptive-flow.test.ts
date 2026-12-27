/**
 * @module pages/learner/__tests__/adaptive-flow.test
 * @description Pages between the topics of an adaptive run and the repeatable option order.
 */
import { describe, expect, it } from "vitest";
import { adaptiveShuffleMapping, pagesBetweenTopics } from "../adaptive-flow";

const page = (id: string, position: string, topicId: string | null = null, kind = "content", sortOrder = 0) =>
  ({ id, kind, type: kind, position, topicId, sortOrder }) as any;

const contentPages = [
  page("before", "before"),
  page("hub", "before", null, "router"),
  page("intro-1", "before_topic", "t1", "intro"),
  page("after-1", "after_topic", "t1"),
  page("intro-2", "before_topic", "t2", "intro"),
  page("after-2", "after_topic", "t2"),
  page("end", "after"),
  page("results", "after", null, "results", 1),
  page("post", "after", null, "content", 2),
];
const topics = [{ topicId: "t1" }, { topicId: "t2" }];
const ids = (pages: Array<{ id?: string }>) => pages.map((p) => p.id);

describe("pagesBetweenTopics", () => {
  const linear = { flowMode: "linear_by_topics", contentPages: contentPages.filter((p) => p.id !== "hub"), topics };

  it("gives the pages before the test and before the first topic", () => {
    expect(ids(pagesBetweenTopics(linear, null, "t1"))).toEqual(["before", "intro-1"]);
  });
  it("gives the pages after one topic and before the next", () => {
    expect(ids(pagesBetweenTopics(linear, "t1", "t2"))).toEqual(["after-1", "intro-2"]);
  });
  it("stops at the results screen", () => {
    expect(ids(pagesBetweenTopics(linear, "t2", null))).toEqual(["after-2", "end"]);
  });
  it("in a test with a menu gives the pages before the menu, without the menu", () => {
    expect(ids(pagesBetweenTopics({ flowMode: "router_by_topics", contentPages, topics }, null, null))).toEqual(["before"]);
  });
});

describe("adaptiveShuffleMapping", () => {
  const single = { id: "q1", type: "single", dataJson: { options: ["a", "b", "c", "d", "e", "f"] } };

  it("repeats itself for the same attempt and question", () => {
    expect(adaptiveShuffleMapping("a1", single)).toEqual(adaptiveShuffleMapping("a1", single));
  });
  it("differs between attempts", () => {
    const orders = new Set(["a1", "a2", "a3", "a4", "a5"].map((a) => JSON.stringify(adaptiveShuffleMapping(a, single))));
    expect(orders.size).toBeGreaterThan(1);
  });
  it("is a permutation", () => {
    expect([...(adaptiveShuffleMapping("a1", single) as number[])].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });
  it("keeps the author's order when shuffling is off", () => {
    expect(adaptiveShuffleMapping("a1", { ...single, shuffleAnswers: false })).toBeNull();
  });
  it("never shows a ranking in its authored order when the key is withheld", () => {
    for (let i = 0; i < 40; i++) {
      expect(adaptiveShuffleMapping(`a${i}`, { id: "r", type: "ranking", dataJson: { items: ["x", "y"] } })).toEqual([1, 0]);
    }
  });
});
