/**
 * @module server/services/adaptive-hub
 *
 * State of an adaptive run as the learner's sections menu and the page flow see it.
 *
 * The ladder of levels lives on the server, so the server also decides which topic is
 * running, which are closed and which may be opened (PRD-4, 4.7). The browser draws what
 * this module reports. The rules themselves are the shared ones
 * ({@link module:shared/flow/router-hub}), the same the menu of a standard test and the
 * SCORM package use.
 *
 * The delivery order is pinned to the attempt (`variant.flowMode`) at start: an attempt
 * made before the menu existed has no such field and is played topic after topic, as it
 * began.
 *
 * Pure: no storage access, everything comes from the attempt's variant and the version of
 * the test the attempt plays.
 */
import {
  isRouterReadyToFinish,
  isSectionUnlocked,
  type RouterHubState,
  type RouterSection,
  type RouterSectionResult,
  type RouterTopicStatus,
  type SectionUnlockRule,
} from "@shared/flow/router-hub";
import { resolveFlowPolicy } from "@shared/flow/flow-policy";

/** `currentTopicIndex` of a menu run while the learner is between topics. */
export const NO_TOPIC = -1;

/** The part of an adaptive topic this module reads. */
export interface AdaptiveHubTopic {
  topicId: string;
  topicName: string;
  finalLevelIndex: number | null;
  status: string;
  timeLimitMinutes?: number | null;
  levelsState: Array<{ answeredQuestionIds?: string[] }>;
}

/** The part of an adaptive variant this module reads. */
export interface AdaptiveHubVariant {
  flowMode?: string | null;
  topics: AdaptiveHubTopic[];
  currentTopicIndex: number;
}

/** What the learner host receives about the progress over topics. */
export interface AdaptiveHubView {
  topicStates: Record<string, RouterTopicStatus>;
  /** Only closed topics: passed = at least one level is confirmed. */
  sectionResults: Record<string, RouterSectionResult>;
  /** The topic whose questions are being asked, or null between topics. */
  currentTopicId: string | null;
}

/** Why a topic cannot be opened, or how it can be. */
export type TopicOpening = "open" | "running" | "unknown" | "busy" | "closed" | "locked";

/** Is this attempt played through the sections menu? */
export function isHubRun(variant: { flowMode?: string | null }): boolean {
  return variant.flowMode === "router_by_topics";
}

/** Has the learner answered anything in the topic? */
function isAnswered(topic: AdaptiveHubTopic): boolean {
  return topic.levelsState.some((level) => (level.answeredQuestionIds?.length ?? 0) > 0);
}

/**
 * Progress over the topics of the attempt.
 *
 * A menu topic starts when the server hands out its first question. In a run without a
 * menu the current topic counts as started from its first ANSWER: its first question is
 * chosen in advance, so before an answer nothing tells the two apart.
 */
export function adaptiveHubView(variant: AdaptiveHubVariant): AdaptiveHubView {
  const hub = isHubRun(variant);
  const topicStates: Record<string, RouterTopicStatus> = {};
  const sectionResults: Record<string, RouterSectionResult> = {};
  variant.topics.forEach((topic, index) => {
    if (topic.status === "completed") {
      topicStates[topic.topicId] = "completed";
      sectionResults[topic.topicId] = { passed: topic.finalLevelIndex !== null };
      return;
    }
    const running = index === variant.currentTopicIndex && (hub || isAnswered(topic));
    topicStates[topic.topicId] = running ? "inProgress" : "notStarted";
  });
  return {
    topicStates,
    sectionResults,
    currentTopicId: variant.topics[variant.currentTopicIndex]?.topicId ?? null,
  };
}

/**
 * The topics of the attempt as menu cards. No question count: how many questions the
 * learner gets depends on the answers and is not known beforehand.
 */
export function adaptiveHubSections(
  variant: AdaptiveHubVariant,
  sections: ReadonlyArray<{ topicId: string; required?: boolean | null }>,
): RouterSection[] {
  const required = new Map(sections.map((s) => [s.topicId, s.required !== false]));
  return variant.topics.map((topic) => ({
    topicId: topic.topicId,
    topicName: topic.topicName,
    required: required.get(topic.topicId) ?? true,
    timeLimitMinutes: topic.timeLimitMinutes ?? null,
  }));
}

/**
 * The author's menu policy, limited to the topics this attempt delivers. A topic without
 * levels is not delivered, so waiting for it would lock its dependants for good.
 */
export function adaptiveRouterPolicy(
  variant: AdaptiveHubVariant,
  flowPolicyJson: unknown,
): { completionPolicy: string | null; sectionUnlockRules: Record<string, SectionUnlockRule> } {
  const policy = resolveFlowPolicy(flowPolicyJson);
  const delivered = new Set(variant.topics.map((topic) => topic.topicId));
  const rules: Record<string, SectionUnlockRule> = {};
  for (const [topicId, rule] of Object.entries(policy.sectionUnlockRules ?? {})) {
    rules[topicId] = rule?.sectionIds
      ? { ...rule, sectionIds: rule.sectionIds.filter((id) => delivered.has(id)) }
      : rule;
  }
  return { completionPolicy: policy.routerCompletionPolicy ?? null, sectionUnlockRules: rules };
}

/** The input of the shared menu rules. */
function hubState(variant: AdaptiveHubVariant, flowPolicyJson: unknown): RouterHubState {
  const view = adaptiveHubView(variant);
  const policy = adaptiveRouterPolicy(variant, flowPolicyJson);
  return {
    topicStates: view.topicStates,
    sectionResults: view.sectionResults,
    unlockRules: policy.sectionUnlockRules,
    completionPolicy: policy.completionPolicy,
  };
}

/**
 * Whether the learner may open `topicId` now. `running` means it is the topic already in
 * progress: a repeated request gets its current question instead of a refusal.
 */
export function topicOpening(
  variant: AdaptiveHubVariant,
  topicId: unknown,
  flowPolicyJson: unknown,
): TopicOpening {
  const topic = variant.topics.find((t) => t.topicId === topicId);
  if (!topic) return "unknown";
  const running = variant.topics[variant.currentTopicIndex];
  if (running) return running === topic ? "running" : "busy";
  if (topic.status === "completed") return "closed";
  return isSectionUnlocked({ topicId: topic.topicId }, hubState(variant, flowPolicyJson)) ? "open" : "locked";
}

/** May the learner finish the test from the menu? Never while a topic is running. */
export function canFinishFromHub(
  variant: AdaptiveHubVariant,
  sections: ReadonlyArray<{ topicId: string; required?: boolean | null }>,
  flowPolicyJson: unknown,
): boolean {
  if (variant.topics[variant.currentTopicIndex]) return false;
  return isRouterReadyToFinish(adaptiveHubSections(variant, sections), hubState(variant, flowPolicyJson));
}
