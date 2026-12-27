/**
 * @module client/pages/learner/adaptive-flow
 *
 * Pure rules of the ADAPTIVE run on the web host: which author pages stand between two
 * topics, and in what order the options of a question are shown.
 *
 * The ladder of levels lives on the server (`server/services/adaptive-hub`), so the host
 * never holds the questions of a topic: it holds the topics and the author's structure. The
 * order of screens comes from the shared builder ({@link module:shared/flow/page-sequence}),
 * where an adaptive topic is ONE marker instead of a stretch of questions, exactly as the
 * SCORM package walks it.
 */
import { buildPageSequence, type FlowContentPage } from "@shared/flow/page-sequence";
import type { RenderableContentPage } from "@shared/template/content-page";
import type { RouterSectionResult, RouterTopicStatus } from "@shared/flow/router-hub";
import { deliversShuffledOrder, rankingDeliveryOrder, type ShuffleFn } from "./answer-gate";

/** A topic of the adaptive attempt as the server delivers it (`topics`). */
export interface AdaptiveTopicInfo {
  topicId: string;
  topicName: string;
  required?: boolean;
  timeLimitMinutes?: number | null;
}

/** Progress over the topics as the server reports it (`hub`). */
export interface AdaptiveHub {
  topicStates: Record<string, RouterTopicStatus>;
  sectionResults: Record<string, RouterSectionResult>;
  currentTopicId: string | null;
}

/** What follows the pages being shown: the step the queue of pages interrupted. */
export type AdaptiveNext =
  | { kind: "hub" }
  | { kind: "question" }
  | { kind: "select"; topicId: string }
  | { kind: "finish" }
  | { kind: "results" };

/** The author's structure, as far as the page rules read it. */
export interface AdaptiveStructure {
  flowMode: string;
  contentPages: FlowContentPage[];
  topics: ReadonlyArray<{ topicId: string }>;
}

/**
 * The author pages between two topics of the run. `null` on the left means «from the start
 * of the test», on the right «to the results screen».
 *
 * In a test with a sections menu the only linear stretch is the one before the menu, so
 * both ends are `null` there and the hub itself is not returned: it is not a page to read.
 */
export function pagesBetweenTopics(
  structure: AdaptiveStructure,
  fromTopicId: string | null,
  toTopicId: string | null,
): RenderableContentPage[] {
  const { sequence } = buildPageSequence({
    flowMode: structure.flowMode,
    testMode: "adaptive",
    sections: [...structure.topics],
    contentPages: structure.contentPages,
    flatQuestions: [],
  });
  const markerOf = (topicId: string) =>
    sequence.findIndex((item) => item.kind === "adaptive-session" && item.topicId === topicId);
  const start = fromTopicId === null ? 0 : markerOf(fromTopicId) + 1;
  const marker = toTopicId === null ? -1 : markerOf(toTopicId);
  const end = marker < 0 ? sequence.length : marker;
  const pages: RenderableContentPage[] = [];
  for (const item of sequence.slice(start, end)) {
    if (item.kind === "content" && !item.isRouter) pages.push(item.page as RenderableContentPage);
  }
  return pages;
}

/** A repeatable source of numbers in [0, 1): the same seed gives the same row. */
function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates over a repeatable source. */
function seededShuffle(seed: string): ShuffleFn {
  const random = seededRandom(seed);
  return (length) => {
    const order = Array.from({ length }, (_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  };
}

/** The part of a delivered question the option order depends on. */
export interface ShuffledQuestion {
  id: string;
  type: string;
  shuffleAnswers?: boolean;
  dataJson?: unknown;
  correctJson?: unknown;
}

/**
 * The order in which the options of a question are shown, `null` when it is the author's.
 *
 * Derived from the attempt and the question instead of being drawn: an adaptive attempt
 * stores no orders, and after a reload the learner must see the question as it was left.
 *
 * A ranking whose key did not reach the browser is kept away from the AUTHORED order, which
 * is the key of every ranking the editor makes (PRD-16 FR-42).
 */
export function adaptiveShuffleMapping(
  attemptId: string,
  question: ShuffledQuestion,
): number[] | { left: number[]; right: number[] } | null {
  if (!deliversShuffledOrder(question)) return null;
  const data = (question.dataJson ?? {}) as {
    options?: unknown[];
    left?: unknown[];
    right?: unknown[];
    items?: unknown[];
  };
  const shuffle = seededShuffle(`${attemptId}:${question.id}`);
  if (question.type === "single" || question.type === "multiple") return shuffle(data.options?.length ?? 0);
  if (question.type === "matching") {
    return { left: shuffle(data.left?.length ?? 0), right: shuffle(data.right?.length ?? 0) };
  }
  if (question.type === "ranking") {
    const length = data.items?.length ?? 0;
    const key = (question.correctJson as { correctOrder?: number[] } | null | undefined)?.correctOrder;
    return rankingDeliveryOrder(length, key ?? Array.from({ length }, (_, i) => i), shuffle);
  }
  return null;
}
