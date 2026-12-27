/**
 * @module tests/publication-digest.test
 *
 * FIX-012: what the digest of a published version reacts to, and what it must not notice.
 */
import { describe, it, expect } from "vitest";
import { digestOf } from "../server/services/publication-digest";
import type { TestSnapshotContent } from "../server/services/test-snapshot";

const page = (over: Record<string, unknown> = {}) => ({
  id: "p1", testId: "t1", topicId: null, position: "before", mode: "template", type: "info", kind: "info",
  templateKey: "info.hero", sortOrder: 0, valuesJson: { values: { title: "A", note: "B" } }, settingsJson: {},
  autoAdvance: false, autoAdvanceDelayMs: null, hidden: false, createdAt: "2026-01-01", updatedAt: "2026-01-01", ...over,
});
const scale = (over: Record<string, unknown> = {}) => ({
  id: "s1", testId: "t1", key: "logic", label: "Логика", description: null, type: "number", aggregation: "sum",
  normalization: "none", direction: "positive", configJson: { domainMin: 0, domainMax: 5 }, learnerVisibility: "hidden",
  scormTarget: "interaction", sortOrder: 0, updatedAt: "2026-01-01", ...over,
});
const measurement = (over: Record<string, unknown> = {}) => ({
  id: "m1", testId: "t1", questionId: "q1", scaleId: "s1", sourceType: "question", sourceKey: null, valueJson: 1,
  weight: 1, conditionJson: null, sortOrder: 0, ...over,
});
const variable = (over: Record<string, unknown> = {}) => ({
  id: "v1", testId: "t1", name: "total", label: "Итог", type: "number", formula: "1", configJson: {},
  learnerVisibility: "hidden", scormTarget: "both", controlsStatus: "none", sortOrder: 0, ...over,
});

function content(over: Record<string, unknown> = {}): TestSnapshotContent {
  return {
    test: { id: "t1", version: 3, mode: "standard" },
    sections: [{ topicId: "tp1" }],
    scenarios: [],
    questionsByTopic: { tp1: [{ id: "q1", contentHash: "h1" }, { id: "q2", contentHash: null }], other: [{ id: "x" }] },
    contentPages: [page()], scales: [scale()], measurements: [measurement()], resultVariables: [variable()],
    ...over,
  } as unknown as TestSnapshotContent;
}

describe("digestOf", () => {
  const base = digestOf(content());

  it("несёт версию теста и пулы только тех тем, из которых тест берёт вопросы", () => {
    expect(base.v).toBe(1);
    expect(base.testVersion).toBe(3);
    expect(Object.keys(base.pools)).toEqual(["tp1"]);
  });

  it.each([
    ["contentPages", { contentPages: [page({ valuesJson: { values: { title: "A2", note: "B" } } })] }],
    ["contentPages", { contentPages: [page({ sortOrder: 1 })] }],
    ["contentPages", { contentPages: [page({ hidden: true })] }],
    ["contentPages", { contentPages: [] }],
    ["scales", { scales: [scale({ label: "Анализ" })] }],
    ["measurements", { measurements: [measurement({ valueJson: 2 })] }],
    ["resultVariables", { resultVariables: [variable({ formula: "2" })] }],
  ] as const)("замечает правку части «%s»", (part, over) => {
    const next = digestOf(content(over));
    expect(next.parts![part]).not.toBe(base.parts![part]);
  });

  it("не замечает дат, служебных и неизвестных колонок, порядка строк и ключей JSON", () => {
    const second = page({ id: "p2", sortOrder: 1 });
    const one = digestOf(content({ contentPages: [page(), second] }));
    const two = digestOf(content({
      contentPages: [
        second,
        page({ updatedAt: "2027-01-01", someNewColumn: 1, valuesJson: { values: { note: "B", title: "A" } } }),
      ],
      questionsByTopic: { tp1: [{ id: "q2", contentHash: null }, { id: "q1", contentHash: "h1" }] },
    }));
    expect(two).toEqual(one);
  });

  it("не замечает пересозданной строки с тем же содержимым", () => {
    const next = digestOf(content({ scales: [scale({ id: "s9" })], measurements: [measurement({ id: "m9", scaleId: "s9" })] }));
    expect(next).toEqual(base);
  });

  it("считает пул банка сценариев там, где сценарии выдаются", () => {
    const scenarios = [{ topicId: "other" }];
    expect(Object.keys(digestOf(content({ scenarios })).pools)).toEqual(["tp1"]);
    const scenarioTest = { id: "t1", version: 3, mode: "scenario" };
    expect(Object.keys(digestOf(content({ scenarios, test: scenarioTest })).pools).sort()).toEqual(["other", "tp1"]);
  });
});
