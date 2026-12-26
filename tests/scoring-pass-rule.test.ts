/**
 * @module tests/scoring-pass-rule
 * @description PRD-10 Stage 5 (FR-10): the section/topic "count" pass rule is compared against the section score
 * Σs (earned points), not the number of fully-correct questions; the `percent` rule runs on the graded percent.
 * Both hosts call the ONE shared `checkPassRule` (the package gets it as `TBTemplate.checkPassRule`).
 */
import { describe, it, expect } from "vitest";
import { checkPassRule, gradedUnits, modePronouncesVerdict, storedVerdict } from "../shared/scoring/pass-rule";

describe("an adaptive test pronounces no verdict (owner's decision 2026-12-27)", () => {
  it("only the adaptive mode is silent; an unknown mode reads as an ordinary test", () => {
    expect(modePronouncesVerdict("adaptive")).toBe(false);
    for (const mode of ["standard", "scenario", null, undefined]) expect(modePronouncesVerdict(mode)).toBe(true);
  });

  it("the stored flag of an adaptive attempt is never read as passed or failed", () => {
    expect(storedVerdict({ mode: "adaptive", overallPassed: true })).toBeNull();
    expect(storedVerdict({ mode: "adaptive", overallPassed: false })).toBeNull();
    expect(storedVerdict({ overallPassed: false })).toBe(false);
    expect(storedVerdict({ mode: "standard", overallPassed: true })).toBe(true);
    expect(storedVerdict({})).toBeNull();
    expect(storedVerdict(null)).toBeNull();
  });
});

describe("checkPassRule — PRD-10 FR-10", () => {
  it("no rule => passes", () => {
    expect(checkPassRule(null, 0, 0)).toBe(true);
  });

  it("percent rule compares the graded percent", () => {
    expect(checkPassRule({ type: "percent", value: 60 }, 60, 0)).toBe(true);
    expect(checkPassRule({ type: "percent", value: 60 }, 59.9, 99)).toBe(false);
  });

  it("count rule compares Σs (earned points), not the question count", () => {
    // 3 points from a single heavy question clears "count >= 2".
    expect(checkPassRule({ type: "count", value: 2 }, 0, 3)).toBe(true);
    expect(checkPassRule({ type: "count", value: 2 }, 0, 1)).toBe(false);
  });

  it("partial credit counts toward the count threshold", () => {
    expect(checkPassRule({ type: "count", value: 2 }, 0, 2.5)).toBe(true);
    expect(checkPassRule({ type: "count", value: 2 }, 0, 1.5)).toBe(false);
  });

  it("legacy exact + 1pt/question (Σs == correct count) is unchanged", () => {
    expect(checkPassRule({ type: "count", value: 2 }, 0, 2)).toBe(true);
    expect(checkPassRule({ type: "count", value: 2 }, 0, 1)).toBe(false);
  });
});

describe("gradedUnits", () => {
  it.each([
    [10, 50, true, 10],
    [0, 50, true, 0],
    [null, 50, true, 1],
    [undefined, 0, undefined, 1],
    [undefined, 0, false, 0],
    [undefined, null, true, 0],
  ])("points %s, percent %s, threshold %s -> %s", (points, percent, threshold, expected) => {
    expect(gradedUnits(points, percent, threshold)).toBe(expected);
  });
});
