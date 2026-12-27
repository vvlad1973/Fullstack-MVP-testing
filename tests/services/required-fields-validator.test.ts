/**
 * @module tests/services/required-fields-validator
 * @description Which pages of a test leave a required field of the design template empty
 * (PRD-1 §4.3.6). The rule is pure: pages plus the variants of the template.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/db", () => ({ db: {} }));

import { requiredFieldViolations } from "../../server/services/required-fields-validator";

const variants = [
  {
    key: "intro.hero",
    placeholders: [
      { key: "title", label: "Заголовок", required: true },
      { key: "subtitle", label: "Подзаголовок" },
    ],
  },
  {
    key: "summary.text",
    placeholders: [
      { key: "title", label: "Заголовок", required: true },
      { key: "result", required: true },
    ],
  },
];

const page = (over: Record<string, unknown>) => ({
  id: "p1", kind: "intro", templateKey: "intro.hero", valuesJson: { values: {} }, ...over,
});

describe("requiredFieldViolations", () => {
  it("names the page and the fields, by their labels when the template has them", () => {
    const pages = [
      page({ id: "p-intro" }),
      page({ id: "p-sum", kind: "summary", templateKey: "summary.text", valuesJson: { values: { title: "Итоги раздела" } } }),
    ];
    expect(requiredFieldViolations(variants, pages)).toEqual([
      { pageId: "p-intro", pageTitle: "Вводная", templateKey: "intro.hero", missingFields: [{ key: "title", label: "Заголовок" }] },
      { pageId: "p-sum", pageTitle: "Итоги раздела", templateKey: "summary.text", missingFields: [{ key: "result", label: "result" }] },
    ]);
  });

  it.each([
    ["absent", undefined, true],
    ["null", null, true],
    ["blank text", "  ", true],
    ["an empty list", [], true],
    ["a text", "Текст", false],
    ["zero", 0, false],
    ["false", false, false],
    ["an object", { path: "result.scorePercent" }, false],
  ])("%s counts as empty: %s -> %s", (_name, value, empty) => {
    const found = requiredFieldViolations(variants, [page({ valuesJson: { values: { title: value } } })]);
    expect(found.length > 0).toBe(empty);
  });

  it("skips a page whose layout the template no longer has", () => {
    expect(requiredFieldViolations(variants, [page({ templateKey: "gone" }), page({ templateKey: null })])).toEqual([]);
  });

  it("reads a page without stored values as an empty one", () => {
    expect(requiredFieldViolations(variants, [page({ valuesJson: null })])).toHaveLength(1);
  });
});
