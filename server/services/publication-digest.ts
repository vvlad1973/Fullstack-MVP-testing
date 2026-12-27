/**
 * @module server/services/publication-digest
 *
 * «Есть неопубликованные изменения» (PRD-15 FR-12, FIX-012): compares what a test would publish now
 * with what its latest version holds. The version weighs as much as the whole test, so it is not read
 * for that: a short digest of it is written beside it and compared with the digest of live rows.
 *
 * What the answer is made of:
 * - `tests.version` — every save of the test itself raises it;
 * - content pages, scales, measurements and result variables — they are saved by their own routes and
 *   do NOT raise the version, so their content is hashed;
 * - question pools of the topics the test draws from — they change in the bank, without the test.
 *
 * Rows are hashed by an EXPLICIT list of fields: dates, ids and any column added later must not mark
 * every test as changed. Changing a list below means raising {@link PublicationDigest.v}.
 */

import { resolveFlowPolicy } from "@shared/flow/flow-policy";
import type { ContentPage, QuestionMeasurement, ResultVariable, Scale, Test } from "@shared/schema";
import { storage } from "../storage";
import { groupBy } from "../utils/group-by";
import { sha256, stable } from "./review-content-hash";
import type { TestSnapshotContent } from "./test-snapshot";

/** Publication state of a test for the author UI (PRD-15 FR-12). */
export type PublicationState = "draft" | "published" | "published_with_changes" | "archived";

export interface PublicationStatus {
  state: PublicationState;
  /** The test itself was edited after publish: its settings, pages, scales, measurements or variables. */
  editedAfterPublish: boolean;
  /** A topic the test draws from gained/lost/edited questions since publish. */
  poolDrift: boolean;
}

/** Hashes of everything a test keeps outside its own row. */
export interface DigestParts {
  contentPages: string;
  scales: string;
  measurements: string;
  resultVariables: string;
}

/** What is remembered of a published version (`test_snapshots.digest_json`). */
export interface PublicationDigest {
  v: 1;
  testVersion: number;
  /** Topic id -> hash of its sorted `id:contentHash` pairs. */
  pools: Record<string, string>;
  /** `null` for a version published before the digest existed: nothing to judge the parts by. */
  parts: DigestParts | null;
}

/** A question as a pool sees it. */
type PoolQuestion = { id: string; contentHash?: string | null };

const PAGE_FIELDS = [
  "topicId", "position", "mode", "type", "kind", "templateKey", "sortOrder", "valuesJson", "settingsJson",
  "autoAdvance", "autoAdvanceDelayMs", "hidden",
] as const satisfies readonly (keyof ContentPage)[];

const SCALE_FIELDS = [
  "key", "label", "description", "type", "aggregation", "normalization", "direction", "configJson",
  "learnerVisibility", "scormTarget", "sortOrder",
] as const satisfies readonly (keyof Scale)[];

const MEASUREMENT_FIELDS = [
  "questionId", "sourceType", "sourceKey", "valueJson", "weight", "conditionJson", "sortOrder",
] as const satisfies readonly (keyof QuestionMeasurement)[];

const VARIABLE_FIELDS = [
  "name", "label", "type", "formula", "configJson", "learnerVisibility", "scormTarget", "controlsStatus", "sortOrder",
] as const satisfies readonly (keyof ResultVariable)[];

/** The named fields of a row, canonical: key order inside JSON values does not matter. */
function pick<T>(row: T, fields: readonly (keyof T)[]): string {
  return stable(fields.map((field) => row[field] ?? null));
}

/** Hash of a set of rows. The order they are read in does not count: the author's order is a field. */
function hashRows(rows: string[]): string {
  return sha256([[...rows].sort()]);
}

/** Hash of a topic's pool. */
function hashPool(questions: readonly PoolQuestion[]): string {
  return hashRows(questions.map((q) => `${q.id}:${q.contentHash ?? ""}`));
}

/** Hashes of the rows a test keeps outside its own row. */
function partsOf(rows: {
  contentPages: readonly ContentPage[];
  scales: readonly Scale[];
  measurements: readonly QuestionMeasurement[];
  resultVariables: readonly ResultVariable[];
}): DigestParts {
  // A measurement names its scale by key: the id of a re-created scale is not a change.
  const scaleKey = new Map(rows.scales.map((s) => [s.id, s.key]));
  return {
    contentPages: hashRows(rows.contentPages.map((row) => pick(row, PAGE_FIELDS))),
    scales: hashRows(rows.scales.map((row) => pick(row, SCALE_FIELDS))),
    measurements: hashRows(rows.measurements.map(
      (row) => `${scaleKey.get(row.scaleId) ?? row.scaleId} ${pick(row, MEASUREMENT_FIELDS)}`,
    )),
    resultVariables: hashRows(rows.resultVariables.map((row) => pick(row, VARIABLE_FIELDS))),
  };
}

/** Topics whose questions a version delivers: its sections, and scenario banks where scenarios are delivered. */
function poolTopics(content: TestSnapshotContent): string[] {
  const { test } = content;
  const usesItems = test.mode === "scenario" || resolveFlowPolicy(test.flowPolicyJson).mode === "router_by_topics";
  return [...new Set([
    ...content.sections.map((s) => s.topicId),
    ...(usesItems ? (content.scenarios ?? []).map((item) => item.topicId) : []),
  ])];
}

/**
 * The digest of a version, computed from its content.
 *
 * @param content what the version holds
 */
export function digestOf(content: TestSnapshotContent): PublicationDigest {
  return {
    v: 1,
    testVersion: content.test.version ?? 1,
    pools: Object.fromEntries(poolTopics(content).map((id) => [id, hashPool(content.questionsByTopic[id] ?? [])])),
    // A version keeps the shape of the day it was written, so a list may be absent.
    parts: partsOf({
      contentPages: content.contentPages ?? [],
      scales: content.scales ?? [],
      measurements: content.measurements ?? [],
      resultVariables: content.resultVariables ?? [],
    }),
  };
}

/**
 * The digest of a version published before digests existed. Its number and pools are compared the way
 * they always were; pages, scales and the rest stay unknown, or every old test would light up as
 * changed because of an edit made long ago.
 *
 * @param snapshotId the version
 * @returns the digest, already saved; `null` when the version is gone
 */
async function restoreDigest(snapshotId: string): Promise<PublicationDigest | null> {
  const snapshot = await storage.getSnapshot(snapshotId);
  if (!snapshot) return null;
  const digest: PublicationDigest = { ...digestOf(snapshot.contentJson as TestSnapshotContent), parts: null };
  await storage.saveSnapshotDigest(snapshotId, digest);
  return digest;
}

/**
 * Publication states of many tests in a fixed number of queries. A published test without a version
 * (published before versions existed) reports plain `published`.
 *
 * @param tests the tests, as read from the database
 * @returns test id -> its state
 */
export async function publicationStates(tests: readonly Test[]): Promise<Map<string, PublicationStatus>> {
  const states = new Map<string, PublicationStatus>(tests.map((test) => [
    test.id, { state: test.status as PublicationState, editedAfterPublish: false, poolDrift: false },
  ]));
  const published = tests.filter((test) => test.status === "published");
  if (published.length === 0) return states;

  const digests = new Map<string, PublicationDigest>();
  for (const row of await storage.getLatestSnapshotDigests(published.map((test) => test.id))) {
    // One at a time: a version is as heavy as its test, and this happens once in its life.
    const digest = (row.digest as PublicationDigest | null) ?? await restoreDigest(row.id);
    if (digest) digests.set(row.testId, digest);
  }
  if (digests.size === 0) return states;

  const testIds = [...digests.keys()];
  const topicIds = [...new Set([...digests.values()].flatMap((digest) => Object.keys(digest.pools)))];
  const [parts, pool] = await Promise.all([
    storage.getPublishableParts(testIds),
    storage.getPoolHashes(topicIds),
  ]);
  const byTest = <T extends { testId: string }>(rows: readonly T[]) => groupBy(rows, (row) => row.testId);
  const pages = byTest(parts.contentPages);
  const scales = byTest(parts.scales);
  const measurements = byTest(parts.measurements);
  const variables = byTest(parts.resultVariables);
  const excluded = byTest(parts.excludedQuestions);
  const poolByTopic = groupBy(pool, (row) => row.topicId);

  for (const test of published) {
    const digest = digests.get(test.id);
    if (!digest) continue;
    const live = partsOf({
      contentPages: pages.get(test.id) ?? [],
      scales: scales.get(test.id) ?? [],
      measurements: measurements.get(test.id) ?? [],
      resultVariables: variables.get(test.id) ?? [],
    });
    const editedAfterPublish = (test.version ?? 1) > digest.testVersion
      || (digest.parts !== null && stable(live) !== stable(digest.parts));
    // A version holds its pools without the questions withdrawn from this test, so the bank is read alike.
    const withdrawn = new Set((excluded.get(test.id) ?? []).map((row) => row.questionId));
    const poolDrift = Object.entries(digest.pools).some(([topicId, hash]) =>
      hashPool((poolByTopic.get(topicId) ?? []).filter((q) => !withdrawn.has(q.id))) !== hash);
    states.set(test.id, {
      state: editedAfterPublish || poolDrift ? "published_with_changes" : "published",
      editedAfterPublish,
      poolDrift,
    });
  }
  return states;
}
