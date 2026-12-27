/**
 * @module tests/helpers/standard-sections
 * @description A STANDARD (non-adaptive) test split into topics, as data both hosts are given.
 * Built on the adaptive fixture so that the two suites play the same questions and pages.
 */
import { A, B, fixture, page, type FlowMode } from "./adaptive-package";

export const C = "topic-c";

export interface StandardOptions {
  flow: FlowMode;
  /** Own time limit of a topic, in minutes; fractions give a limit of seconds. */
  limits?: Record<string, number>;
  test?: Record<string, unknown>;
  flowPolicy?: Record<string, unknown>;
  pages?: Array<Record<string, unknown>>;
}

/** Author's pages in every zone of the test. */
export const ZONE_PAGES = [
  page("cp-before", "before", "info", null, "До теста", -1),
  ...[A, B].flatMap((t) => [
    page(`cp-pre-${t}`, "before_topic", "info", t, `Перед ${t}`),
    page(`cp-post-${t}`, "after_topic", "info", t, `После ${t}`),
  ]),
  page("cp-end", "after", "info", null, "После теста", 0),
  page("cp-sum", "after", "results", null, "Итоги", 1),
];

/** Two topics of two questions each, section results on, the obzor off unless asked for. */
export function standardFixture({ flow, limits = {}, test = {}, flowPolicy = {}, pages = ZONE_PAGES }: StandardOptions) {
  const data = fixture({
    flow,
    pages,
    test: {
      mode: "standard", showSectionResults: true, allowReturnToUnanswered: false, allowAnswerChange: false,
      flowPolicyJson: { mode: flow, ...flowPolicy }, ...test,
    },
  }) as any;
  data.adaptiveSettings = null;
  for (const s of data.sections) {
    s.drawCount = 2;
    s.questions = s.questions.slice(0, 2);
    s.topicPassRuleJson = { type: "percent", value: 50 };
    s.timeLimitMinutes = limits[s.topicId] ?? null;
  }
  return data;
}
