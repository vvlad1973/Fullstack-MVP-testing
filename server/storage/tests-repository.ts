/**
 * @module server/storage/tests-repository
 * @description Data access for the test aggregate: the `tests` row lifecycle
 * (read with legacy normalization, versioned update, status patch, deep delete),
 * section reads (`test_sections`), publication snapshots (`test_snapshots`) and
 * the referential-integrity lookups that answer "which tests use this
 * topic/question" (PRD-15 FR-03). `deleteTest` is the single owner of test
 * deletion: it removes every row that has no meaning without the test
 * (adaptive config, sections, assignments and their access links, access grants,
 * attempts, snapshots, saved analytics slices, delivery exposure, and the whole
 * LMS trail — telemetry, import batches, packages — and its rows of the media
 * usage index) in one transaction;
 * content_pages/scales/result_variables/question_measurements/
 * test_question_scoring go via FK ON DELETE CASCADE. Section WRITES live in
 * `TestSettingsService`, not here. Exposed through the `IStorage` facade, never
 * imported by routes.
 */
import { randomUUID } from "crypto";
import { eq, and, or, sql, desc, inArray, isNull } from "drizzle-orm";
import { db } from "../db";
import {
  tests, testSections, testScenarios, testSnapshots, attempts,
  adaptiveTopicSettings, adaptiveLevels, adaptiveLevelLinks,
  testAssignments, testAccessGrants, questions, questionMeasurements, contentPages,
  assignmentAccessTokens, analyticsSlices, questionExposure, testPublicLinks, testQuestionScoring, mediaUsages, scormPackages,
  scales, resultVariables,
  type Test, type TestPublicLink, type InsertTest, type TestSection, type TestScenario, type TestSnapshot,
  type InsertScormPackage, type ContentPage, type Scale, type QuestionMeasurement, type ResultVariable,
} from "@shared/schema";
// Type-only: `test-snapshot` reads the storage at runtime, a value import would close a cycle.
import type { PreparedRelease } from "../services/test-snapshot";
import type { PublicationDigest } from "../services/publication-digest";
import { countTestLmsTrail, purgeTestLmsData, type DbTx, type TestLmsTrailCounts } from "./scorm-repository";

/**
 * Step П4б (П4б-15): one decision «оценивать ли сценарий» of a test — its default (`questionId: null`)
 * or the override of one of its questions.
 */
export interface SimGradedOverride {
  testId: string;
  questionId: string | null;
  graded: boolean;
}

/** What deleting a test takes with it (PRD-15 FR-07a): web attempts plus the LMS trail. */
export interface TestDeleteImpact extends TestLmsTrailCounts {
  /** Attempts taken in the service itself. */
  webAttempts: number;
}

/** A test row right after a status change. */
export interface TestStatusPatch {
  id: string;
  status: string;
  version: number;
}

/** A SCORM package about to be recorded. */
export type NewScormPackage = InsertScormPackage & { id: string };

/** A public link to issue, with the package its passages are recorded under. */
export interface PublicLinkReplacement {
  testId: string;
  token: string;
  createdBy: string;
  /** The group the passages are attributed to; `null` — recorded without a group. */
  groupId: string | null;
  pkg: NewScormPackage;
}

/** A publication to write: the assembled release and what must appear together with it. */
export interface ReleaseCommit extends PreparedRelease {
  publishedBy: string | null;
  /** Delete the attempts in progress (forced republication, PRD-15 FR-14). */
  annulInProgress?: boolean;
  /** The package built from this release. */
  scormPackage?: NewScormPackage | null;
}

/** What {@link TestsRepository.commitRelease} did. */
export type ReleaseCommitResult =
  | { ok: true; snapshotId: string; annulled: number; updated: TestStatusPatch }
  | { ok: false; reason: "changed" | "missing" };

/** The latest version of a test with its digest (`null` — written before digests existed). */
export interface SnapshotDigestRow {
  id: string;
  testId: string;
  digest: unknown;
}

/** Live rows of many tests that a publication would freeze and `tests.version` says nothing about. */
export interface PublishableParts {
  contentPages: ContentPage[];
  scales: Scale[];
  measurements: QuestionMeasurement[];
  resultVariables: ResultVariable[];
  /** Questions withdrawn from delivery (PRD-56): a version is written without them. */
  excludedQuestions: Array<{ testId: string; questionId: string }>;
}

/** A publication version without its content. */
export interface SnapshotVersion {
  id: string;
  version: number;
  publishedAt: Date;
}

/**
 * Minimal projection of a test that depends on a topic/question (PRD-15
 * FR-03): enough for the 409 referential-protection payload and for the
 * draw-feasibility policy (published vs draft, adaptive vs standard).
 */
export interface TestUsageRef {
  id: string;
  title: string;
  ownerId: string | null;
  status: Test["status"];
  mode: Test["mode"];
}

/**
 * Normalizes a test row from the DB for backward compatibility (PRD-7 §1.11).
 * - If `status` is falsy (pre-migration row), derives it from `published`.
 * - Ensures `published` is always in sync with `status` when reading.
 */
function mapLegacyTest(row: Test): Test {
  const status = row.status || (row.published ? "published" : "draft");
  const published = status === "published";
  if (status === row.status && published === row.published) return row;
  return { ...row, status: status as Test["status"], published };
}

/**
 * Deletes one test with every row that has no meaning without it, inside the
 * caller's transaction. The single body of test deletion: {@link TestsRepository.deleteTest}
 * runs it for one test, the folder cascade (`deleteTestFolderCascade`) for each test
 * of the deleted folders — so deleting a folder "with its tests" leaves no orphan
 * grants, assignments, attempts or LMS trail behind.
 *
 * @param tx - The open transaction.
 * @param id - The test to delete.
 * @returns Whether the test row existed.
 */
export async function purgeTest(tx: DbTx, id: string): Promise<boolean> {
  // Adaptive config: links carry no testId, so resolve them via their levels.
  await tx.delete(adaptiveLevelLinks).where(
    sql`${adaptiveLevelLinks.levelId} IN (SELECT ${adaptiveLevels.id} FROM ${adaptiveLevels} WHERE ${adaptiveLevels.testId} = ${id})`,
  );
  await tx.delete(adaptiveLevels).where(eq(adaptiveLevels.testId, id));
  await tx.delete(adaptiveTopicSettings).where(eq(adaptiveTopicSettings.testId, id));

  // Structural dependents.
  await tx.delete(testSections).where(eq(testSections.testId, id));
  await tx.delete(testScenarios).where(eq(testScenarios.testId, id));
  await tx.delete(testAssignments).where(eq(testAssignments.testId, id));
  // Personal access links (attempt and review) lead nowhere without the test.
  await tx.delete(assignmentAccessTokens).where(eq(assignmentAccessTokens.testId, id));
  await tx.delete(testAccessGrants).where(eq(testAccessGrants.testId, id));
  // Saved analytics slices are bound to exactly one test (PRD-56); filters carry none.
  await tx.delete(analyticsSlices).where(eq(analyticsSlices.testId, id));

  // Media usage index: `media_usages` has no cascade on purpose, and a row left behind holds its
  // file for ever (`DELETE /api/media/:id` answers 409). BEFORE the snapshots and the content
  // pages go: their rows are keyed by ids that are read from those tables.
  await tx.delete(mediaUsages).where(or(
    and(
      inArray(mediaUsages.entityType, ["test_design", "test_feedback", "scale_feedback", "variable_feedback"]),
      eq(mediaUsages.entityId, id),
    ),
    and(
      eq(mediaUsages.entityType, "snapshot"),
      inArray(mediaUsages.entityId, tx.select({ id: testSnapshots.id }).from(testSnapshots).where(eq(testSnapshots.testId, id))),
    ),
    and(
      eq(mediaUsages.entityType, "content_page"),
      inArray(
        mediaUsages.entityId,
        tx.select({ id: sql<string>`${contentPages.id}::text` }).from(contentPages).where(eq(contentPages.testId, id)),
      ),
    ),
  ));

  // Delivery history. A hard delete is not restorable (archive is the
  // retention path), so attempts and snapshots go too. Attempts pin
  // snapshots, so drop attempts first.
  await tx.delete(attempts).where(eq(attempts.testId, id));
  await tx.delete(testSnapshots).where(eq(testSnapshots.testId, id));
  await tx.delete(questionExposure).where(eq(questionExposure.testId, id));

  // LMS trail. AFTER assignments and web attempts: the batch rollback keeps a
  // participant it created while anything still refers to them.
  await purgeTestLmsData(tx, id);

  const result = await tx.delete(tests).where(eq(tests.id, id)).returning();
  return result.length > 0;
}

/** Repository for the test aggregate (tests, sections, snapshots, lifecycle). */
export class TestsRepository {
  async getTestsUsingTopic(topicId: string): Promise<TestUsageRef[]> {
    return db
      .selectDistinct({
        id: tests.id,
        title: tests.title,
        ownerId: tests.ownerId,
        status: tests.status,
        mode: tests.mode,
      })
      .from(testSections)
      .innerJoin(tests, eq(testSections.testId, tests.id))
      .where(eq(testSections.topicId, topicId));
  }

  async getTestsUsingQuestion(questionId: string): Promise<TestUsageRef[]> {
    // A question is delivered through its topic's sections; scale contributions
    // (question_measurements) add direct per-test dependencies (PRD-5).
    const [question] = await db.select().from(questions).where(eq(questions.id, questionId));
    const byTopic = question ? await this.getTestsUsingTopic(question.topicId) : [];
    const viaMeasurements = await db
      .selectDistinct({
        id: tests.id,
        title: tests.title,
        ownerId: tests.ownerId,
        status: tests.status,
        mode: tests.mode,
      })
      .from(questionMeasurements)
      .innerJoin(tests, eq(questionMeasurements.testId, tests.id))
      .where(eq(questionMeasurements.questionId, questionId));
    const seen = new Map<string, TestUsageRef>();
    for (const ref of [...byTopic, ...viaMeasurements]) seen.set(ref.id, ref);
    return [...seen.values()];
  }

  // ─── Publication snapshots (PRD-15 block B) ────────────────────────────────

  /**
   * Publishes a test: the version, the status and everything that must appear together with them —
   * the annulled attempts of a forced republication, the record of the SCORM package — in one
   * transaction. The test row is locked first, so two publications cannot take the same number and
   * an edit cannot slip in between the check and the write.
   *
   * @param release What `prepareRelease` assembled, who publishes it and what goes with it.
   * @returns `changed` when the release went stale: the test was edited, moved in or out of the
   *   archive, or published by somebody else since it was assembled; `missing` when the test is
   *   gone. Nothing is written in either case.
   */
  async commitRelease(release: ReleaseCommit): Promise<ReleaseCommitResult> {
    const { testId } = release;
    return db.transaction(async (tx) => {
      const [current] = await tx
        .select({ version: tests.version, status: tests.status })
        .from(tests)
        .where(eq(tests.id, testId))
        .for("update");
      if (!current) return { ok: false, reason: "missing" };

      const [latest] = await tx
        .select({ version: testSnapshots.version })
        .from(testSnapshots)
        .where(eq(testSnapshots.testId, testId))
        .orderBy(desc(testSnapshots.version))
        .limit(1);
      if (
        current.version !== release.testVersion
        || (current.status === "archived") !== release.archived
        || (latest?.version ?? 0) + 1 !== release.version
      ) {
        return { ok: false, reason: "changed" };
      }

      const snapshotId = randomUUID();
      await tx.insert(testSnapshots).values({
        id: snapshotId,
        testId,
        version: release.version,
        contentJson: release.content,
        digestJson: release.digest,
        publishedBy: release.publishedBy,
      });
      const [updated] = await tx.update(tests)
        .set({ status: "published", published: true, updatedAt: new Date() })
        .where(eq(tests.id, testId))
        .returning({ id: tests.id, status: tests.status, version: tests.version });
      // Unfinished attempts never counted toward the retake limit (PRD-6 counts completed ones),
      // so deleting them annuls without consuming an attempt (PRD-15 FR-14).
      const annulled = release.annulInProgress
        ? await tx.delete(attempts)
          .where(and(eq(attempts.testId, testId), isNull(attempts.finishedAt)))
          .returning({ id: attempts.id })
        : [];
      if (release.scormPackage) await tx.insert(scormPackages).values(release.scormPackage);
      return { ok: true, snapshotId, annulled: annulled.length, updated };
    });
  }

  async getLatestSnapshot(testId: string): Promise<TestSnapshot | undefined> {
    const [row] = await db
      .select()
      .from(testSnapshots)
      .where(eq(testSnapshots.testId, testId))
      .orderBy(desc(testSnapshots.version))
      .limit(1);
    return row || undefined;
  }

  /**
   * PRD-56 FR-19a: снимок теста по НОМЕРУ версии — так прохождение из LMS находит свою
   * версию публикации. Пара (тест, версия) уникальна (`test_snapshots_test_version_idx`),
   * поэтому номера в пакете достаточно и идентификатор снимка наружу не уезжает.
   */
  async getSnapshotByVersion(testId: string, version: number): Promise<TestSnapshot | undefined> {
    const [row] = await db
      .select()
      .from(testSnapshots)
      .where(and(eq(testSnapshots.testId, testId), eq(testSnapshots.version, version)));
    return row || undefined;
  }

  async getSnapshot(id: string): Promise<TestSnapshot | undefined> {
    const [row] = await db.select().from(testSnapshots).where(eq(testSnapshots.id, id));
    return row || undefined;
  }

  /**
   * Versions of a test without their content, newest first. A version is never deleted while its
   * test exists, and one weighs as much as the whole test, so a list never reads the content.
   */
  async getSnapshotVersions(testId: string): Promise<SnapshotVersion[]> {
    return db
      .select({ id: testSnapshots.id, version: testSnapshots.version, publishedAt: testSnapshots.publishedAt })
      .from(testSnapshots)
      .where(eq(testSnapshots.testId, testId))
      .orderBy(desc(testSnapshots.version));
  }

  /**
   * The latest version of each test, without its content.
   *
   * @param testIds tests; one without versions gives no row
   */
  async getLatestSnapshotDigests(testIds: string[]): Promise<SnapshotDigestRow[]> {
    if (testIds.length === 0) return [];
    return db
      .selectDistinctOn([testSnapshots.testId], {
        id: testSnapshots.id, testId: testSnapshots.testId, digest: testSnapshots.digestJson,
      })
      .from(testSnapshots)
      .where(inArray(testSnapshots.testId, testIds))
      .orderBy(testSnapshots.testId, desc(testSnapshots.version));
  }

  /** Remembers the digest of a version that had none. The content of a version is never touched. */
  async saveSnapshotDigest(id: string, digest: PublicationDigest): Promise<void> {
    await db.update(testSnapshots)
      .set({ digestJson: digest })
      .where(and(eq(testSnapshots.id, id), isNull(testSnapshots.digestJson)));
  }

  /**
   * Everything the publication state of these tests is judged by besides the test rows and the bank.
   *
   * @param testIds tests
   */
  async getPublishableParts(testIds: string[]): Promise<PublishableParts> {
    if (testIds.length === 0) {
      return { contentPages: [], scales: [], measurements: [], resultVariables: [], excludedQuestions: [] };
    }
    const [pages, scaleRows, measurements, variables, excludedQuestions] = await Promise.all([
      db.select().from(contentPages).where(inArray(contentPages.testId, testIds)),
      db.select().from(scales).where(inArray(scales.testId, testIds)),
      db.select().from(questionMeasurements).where(inArray(questionMeasurements.testId, testIds)),
      db.select().from(resultVariables).where(inArray(resultVariables.testId, testIds)),
      db.select({ testId: testQuestionScoring.testId, questionId: testQuestionScoring.questionId })
        .from(testQuestionScoring)
        .where(and(inArray(testQuestionScoring.testId, testIds), eq(testQuestionScoring.excludedFromDelivery, true))),
    ]);
    return { contentPages: pages, scales: scaleRows, measurements, resultVariables: variables, excludedQuestions };
  }

  /** Ids of every version in the database: the media re-sync reads the versions one by one. */
  async getSnapshotIds(): Promise<string[]> {
    return (await db.select({ id: testSnapshots.id }).from(testSnapshots)).map((row) => row.id);
  }

  // ─── Test rows + sections ──────────────────────────────────────────────────

  async getTests(): Promise<Test[]> {
    const rows = await db.select().from(tests);
    return rows.map(mapLegacyTest);
  }

  /**
   * Titles of several tests in one query, for lists that only name a test.
   *
   * @param ids Tests asked for.
   * @returns Title by test id; a deleted test has no entry.
   */
  async getTestTitles(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db.select({ id: tests.id, title: tests.title }).from(tests).where(inArray(tests.id, [...ids]));
    return new Map(rows.map(row => [row.id, row.title]));
  }

  async getTest(id: string): Promise<Test | undefined> {
    const [row] = await db.select().from(tests).where(eq(tests.id, id));
    return row ? mapLegacyTest(row) : undefined;
  }

  /**
   * Step П4б (П4б-15): the decisions «оценивать ли сценарий» of the given tests, for the learner's
   * list in two small queries — only the `graded` flag is read out of the jsonb, and only rows that set it.
   */
  async getSimGradedOverrides(testIds: string[]): Promise<SimGradedOverride[]> {
    if (testIds.length === 0) return [];
    const [defaults, overrides] = await Promise.all([
      db
        .select({ testId: tests.id, graded: sql<string | null>`${tests.simScoringJson} ->> 'graded'` })
        .from(tests)
        .where(and(inArray(tests.id, testIds), sql`jsonb_typeof(${tests.simScoringJson} -> 'graded') = 'boolean'`)),
      db
        .select({
          testId: testQuestionScoring.testId,
          questionId: testQuestionScoring.questionId,
          graded: sql<string | null>`${testQuestionScoring.scoringJson} ->> 'graded'`,
        })
        .from(testQuestionScoring)
        .where(and(
          inArray(testQuestionScoring.testId, testIds),
          sql`${testQuestionScoring.scoringJson} ->> 'kind' = 'simulation'`,
          sql`jsonb_typeof(${testQuestionScoring.scoringJson} -> 'graded') = 'boolean'`,
        )),
    ]);
    return [
      ...defaults.map((row) => ({ testId: row.testId, questionId: null, graded: row.graded === "true" })),
      ...overrides.map((row) => ({ testId: row.testId, questionId: row.questionId, graded: row.graded === "true" })),
    ];
  }

  /** The public link of a test, if one is enabled. */
  async getTestPublicLink(testId: string): Promise<TestPublicLink | undefined> {
    const [row] = await db.select().from(testPublicLinks).where(eq(testPublicLinks.testId, testId));
    return row;
  }

  /** Resolve a public-link token to its link row. */
  async getTestPublicLinkByToken(token: string): Promise<TestPublicLink | undefined> {
    const [row] = await db.select().from(testPublicLinks).where(eq(testPublicLinks.token, token));
    return row;
  }

  /**
   * Issue the test's public link or replace the one it has: one row per test, and the token, the
   * group and the telemetry package change together. The package of the previous link stops
   * recording in the same transaction, so a failure leaves the old link working and recording.
   * The test row is locked: of two replacements at once the later one wins as a whole.
   *
   * @param input The new link and the package it reports with.
   */
  async replaceTestPublicLink(input: PublicLinkReplacement): Promise<TestPublicLink> {
    const { testId, token, createdBy, groupId, pkg } = input;
    return db.transaction(async (tx) => {
      await tx.select({ id: tests.id }).from(tests).where(eq(tests.id, testId)).for("update");
      const [previous] = await tx.select({ packageId: testPublicLinks.packageId })
        .from(testPublicLinks)
        .where(eq(testPublicLinks.testId, testId));
      if (previous?.packageId) {
        await tx.update(scormPackages).set({ isActive: false }).where(eq(scormPackages.id, previous.packageId));
      }
      await tx.insert(scormPackages).values(pkg);
      const link = { token, createdBy, createdAt: new Date(), groupId, packageId: pkg.id };
      const [row] = await tx.insert(testPublicLinks)
        .values({ id: randomUUID(), testId, ...link })
        .onConflictDoUpdate({ target: testPublicLinks.testId, set: link })
        .returning();
      return row;
    });
  }

  /** The public link a telemetry package belongs to, if any (stage 2). */
  async getTestPublicLinkByPackage(packageId: string): Promise<TestPublicLink | undefined> {
    const [row] = await db.select().from(testPublicLinks).where(eq(testPublicLinks.packageId, packageId));
    return row;
  }

  /** Disable the test's public link: the address and its telemetry package go together. */
  async removeTestPublicLink(testId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [removed] = await tx.delete(testPublicLinks)
        .where(eq(testPublicLinks.testId, testId))
        .returning({ packageId: testPublicLinks.packageId });
      if (removed?.packageId) {
        await tx.update(scormPackages).set({ isActive: false }).where(eq(scormPackages.id, removed.packageId));
      }
    });
  }

  /**
   * Returns counts of legacy rows not yet covered by migration 003.
   * `legacyStartPageCount` — tests with non-empty `start_page_content` that have
   * no intro `content_pages` row (position='before', topic_id IS NULL).
   */
  async getMigrationHealth(): Promise<{ legacyStartPageCount: number }> {
    const [{ count }] = await db.select({ count: sql<number>`count(*)::int` })
      .from(tests)
      .where(
        and(
          sql`${tests.startPageContent} IS NOT NULL`,
          sql`length(trim(coalesce(${tests.startPageContent}, ''))) > 0`,
          sql`NOT EXISTS (
            SELECT 1 FROM content_pages cp
            WHERE cp.test_id = ${tests.id}
              AND cp.type = 'intro'
              AND cp.topic_id IS NULL
          )`,
        ),
      );
    return { legacyStartPageCount: count ?? 0 };
  }

  async updateTest(id: string, updates: Partial<InsertTest>): Promise<Test | undefined> {
    return db.transaction(async (tx) => {
      // PRD-7 §4.1: keep status and published in sync on every write.
      const patch: Partial<InsertTest> = { ...updates };
      if (patch.status !== undefined) {
        patch.published = patch.status === "published";
      } else if (patch.published !== undefined) {
        patch.status = patch.published ? "published" : "draft";
      }

      const [updated] = await tx.update(tests)
        .set({ ...patch, version: sql`${tests.version} + 1`, updatedAt: new Date() })
        .where(eq(tests.id, id))
        .returning();
      if (!updated) return undefined;
      // Section writes go exclusively through TestSettingsService (the single
      // section writer). updateTest only patches the test row.
      return updated;
    });
  }

  /**
   * Change the status of a test without a new version (PRD-7 §9).
   *
   * @param id The test.
   * @param status The status to set.
   * @param expectedVersion The version the caller decided on; the write itself requires it.
   * @returns The changed row; `conflict` with the current version when the test was edited since;
   *   `undefined` when there is no such test.
   */
  async patchTestStatus(
    id: string,
    status: "draft" | "published" | "archived",
    expectedVersion?: number,
  ): Promise<TestStatusPatch | { conflict: number } | undefined> {
    const [row] = await db.update(tests)
      .set({ status, published: status === "published", updatedAt: new Date() })
      .where(expectedVersion === undefined ? eq(tests.id, id) : and(eq(tests.id, id), eq(tests.version, expectedVersion)))
      .returning({ id: tests.id, status: tests.status, version: tests.version });
    if (row || expectedVersion === undefined) return row ?? undefined;
    const [current] = await db.select({ version: tests.version }).from(tests).where(eq(tests.id, id));
    return current ? { conflict: current.version } : undefined;
  }

  /**
   * Delete a test and every row that has no meaning without it, atomically —
   * the single owner of test deletion (callers no longer clean up adaptive rows
   * themselves). FK ON DELETE CASCADE removes content_pages, scales,
   * result_variables, question_measurements and test_question_scoring when the
   * test row goes. The LMS trail (telemetry, import batches with the participants
   * they created, packages) goes too — PRD-15 FR-07a, revised 2026-10-07: it used
   * to be kept "for administrators", but without the test it explains nothing,
   * the LMS keeps its own record, and archive is the retention path.
   */
  async deleteTest(id: string): Promise<boolean> {
    return db.transaction((tx) => purgeTest(tx, id));
  }

  /**
   * What {@link deleteTest} would take with the test — the numbers the delete
   * dialog names (PRD-15 FR-07a). Read-only; counts every attempt, finished or
   * abandoned, since all of them go.
   */
  async getTestDeleteImpact(id: string): Promise<TestDeleteImpact> {
    const [[web], lms] = await Promise.all([
      db.select({ n: sql<number>`count(*)::int` }).from(attempts).where(eq(attempts.testId, id)),
      countTestLmsTrail(id),
    ]);
    return { webAttempts: Number(web?.n ?? 0), ...lms };
  }

  async getTestSections(testId: string): Promise<TestSection[]> {
    return db
      .select()
      .from(testSections)
      .where(eq(testSections.testId, testId))
      .orderBy(testSections.sortOrder);
  }

  /**
   * Sections of several tests in one query, each test's in the author's order.
   *
   * @param testIds tests
   */
  async getTestSectionsByTests(testIds: string[]): Promise<TestSection[]> {
    if (testIds.length === 0) return [];
    return db
      .select()
      .from(testSections)
      .where(inArray(testSections.testId, testIds))
      .orderBy(testSections.testId, testSections.sortOrder);
  }

  /** «Сценарий в ИС»: пункты-сценарии теста в порядке автора. */
  async getTestScenarios(testId: string): Promise<TestScenario[]> {
    return db
      .select()
      .from(testScenarios)
      .where(eq(testScenarios.testId, testId))
      .orderBy(testScenarios.sortOrder);
  }

  /** Пункты-сценарии нескольких тестов одним запросом — счётчики списка тестов и главной. */
  async getTestScenariosByTests(testIds: string[]): Promise<TestScenario[]> {
    if (testIds.length === 0) return [];
    return db
      .select()
      .from(testScenarios)
      .where(inArray(testScenarios.testId, testIds))
      .orderBy(testScenarios.testId, testScenarios.sortOrder);
  }

  /** Пункты-сценарии, для которых тема служит банком — «где используется тема». */
  async getTestScenariosByTopic(topicId: string): Promise<TestScenario[]> {
    return db.select().from(testScenarios).where(eq(testScenarios.topicId, topicId));
  }

  async getTestSectionsByTopic(topicId: string): Promise<TestSection[]> {
    return db.select().from(testSections).where(eq(testSections.topicId, topicId));
  }

  /**
   * Разделы сразу по НЕСКОЛЬКИМ темам — PRD-54: определение теста по вопросам из шапки выгрузки.
   *
   * Одним запросом, а не циклом из `getTestSectionsByTopic`: тем в выгрузке столько же, сколько
   * различных тем у её вопросов, и опрос по одной превратил бы опознание файла в N обращений к базе.
   *
   * @param topicIds идентификаторы тем
   * @returns разделы, ссылающиеся на любую из них; пустой массив на пустом списке
   */
  async getTestSectionsByTopicIds(topicIds: string[]): Promise<TestSection[]> {
    // Пустой список проверяется отдельно: `inArray` с пустым массивом даёт `IN ()` — синтаксическую
    // ошибку Postgres, а не пустую выборку.
    if (topicIds.length === 0) return [];
    return db.select().from(testSections).where(inArray(testSections.topicId, topicIds));
  }

  async getTopicPageRefs(topicId: string): Promise<Array<{ testId: string }>> {
    return db
      .select({ testId: contentPages.testId })
      .from(contentPages)
      .where(eq(contentPages.topicId, topicId));
  }
}
