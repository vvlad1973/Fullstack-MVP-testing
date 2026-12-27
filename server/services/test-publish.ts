/**
 * @module server/services/test-publish
 * @description Publishing a test as one operation shared by the two places that publish:
 * the «Опубликовать» action (`PATCH /api/tests/:id/status`) and the SCORM export.
 *
 * Owner decision Р7а (2026-10-31, plan `docs/plans/2026-10-01-analytics-ux-plan.md`, Э5):
 * a SCORM export IS a publication. A draft, or a published test edited after its last
 * publication, is published by the export, and the package is baked from the new snapshot —
 * so every package carries the publication version it was built from (PRD-56 FR-19a). A
 * published test without changes exports its active snapshot and gets no new version.
 * Archived tests are outside the decision and keep their previous behaviour (live bake, no
 * publication) until the archive workflow is designed.
 *
 * Publishing is one write. Everything that may fail — assembling the version, checking it, building
 * the SCORM package — happens before it, and the version, the status, the annulled attempts and the
 * record of the package are then stored together or not at all.
 */
import { storage } from "../storage";
import { logger } from "../logger";
import { checkPublishContent, type PublishCheckFinding } from "./draw-feasibility";
import { assessBreakdownPublish } from "./breakdown-warnings";
import { assessScoringPublish, type ScoringWarning } from "./scoring-warnings";
import { assessRequiredFields, type RequiredFieldsViolation } from "./required-fields-validator";
import { getPublicationState, indexReleaseMedia, prepareRelease, type PreparedRelease } from "./test-snapshot";
import type { NewScormPackage } from "../storage/tests-repository";

/** Result of {@link publishTest}. */
export type PublishOutcome =
  | {
    ok: true;
    /** The test row right after the publication. */
    updated: { id: string; status: string; version: number };
    /** The publication version that was written. */
    publicationVersion: number;
    /** Attempts in progress deleted by a forced republication. */
    annulled: number;
    /** PRD-50 FR-45 - FR-47: advisory notes, never a reason to refuse. */
    breakdownWarnings: Awaited<ReturnType<typeof assessBreakdownPublish>>;
    /** Advisory notes about answer scoring (weighted reference mismatch); never a refusal. */
    scoringWarnings: ScoringWarning[];
  }
  | {
    ok: false;
    reason: "infeasible";
    /** PRD-15 FR-06 (E-12): why the draw cannot be delivered with the current pools. */
    findings: PublishCheckFinding[];
  }
  | {
    ok: false;
    /** PRD-1 §4.3.6: pages of a test that is not published yet leave required fields empty. */
    reason: "required_fields";
    violations: RequiredFieldsViolation[];
  }
  | {
    ok: false;
    /** The test was edited since the caller read `expectedVersion`. */
    reason: "conflict";
    currentVersion: number;
  }
  | {
    ok: false;
    /** The test kept changing while it was being published: every assembled version went stale. */
    reason: "changed";
  };

/** How {@link publishTest} publishes. */
export interface PublishOptions {
  /** The test version the caller decided on; absent — publish whatever is there. */
  expectedVersion?: number;
  /**
   * The caller may bring the test back from the archive and means to. Without it a test found in
   * the archive is refused: its owner has put it away since the caller looked.
   */
  fromArchive?: boolean;
  /** Delete the attempts in progress together with the publication (PRD-15 FR-14). */
  annulInProgress?: boolean;
  /**
   * Work that must succeed before the test is published — building the SCORM package. It runs
   * again when the test was edited meanwhile; whatever it throws reaches the caller and nothing is
   * published. The package it returns is recorded together with the publication.
   */
  build?: (release: PreparedRelease) => Promise<NewScormPackage | null>;
  /** How many times to assemble a version before giving up on a test that keeps changing. */
  attempts?: number;
}

/** Assemblies tried by default: an edit that lands between two of them is rare, two in a row rarer. */
const PUBLISH_ATTEMPTS = 3;

/**
 * Publish a test: assemble the next version, check that very version and write it.
 *
 * @param testId test
 * @param publishedBy user recorded on the version
 * @param options see {@link PublishOptions}
 * @returns the outcome; `null` when the test is missing
 */
export async function publishTest(
  testId: string,
  publishedBy: string | null,
  options: PublishOptions = {},
): Promise<PublishOutcome | null> {
  const { expectedVersion, fromArchive, annulInProgress, build, attempts = PUBLISH_ATTEMPTS } = options;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // PRD-15 FR-10: publishing freezes the test. Delivery reads the version from now on; edits to
    // the bank do not reach it until the next publication. Everything below looks at the assembled
    // version and never at the test again: what is checked is what the learner gets.
    const release = await prepareRelease(testId);
    if (!release) return null;
    if (expectedVersion !== undefined && release.testVersion !== expectedVersion) {
      return { ok: false, reason: "conflict", currentVersion: release.testVersion };
    }
    if (release.status === "archived" && !fromArchive) return { ok: false, reason: "changed" };

    // PRD-15 FR-06 (E-12): a test must not be published with an infeasible draw — pools,
    // blueprint quotas and adaptive levels.
    const findings = checkPublishContent(release.content);
    if (findings.length > 0) return { ok: false, reason: "infeasible", findings };

    // A test that is already published is republished as it is: people are taking it, and a
    // refusal would keep every other fix away from them.
    if (release.status !== "published") {
      const violations = await assessRequiredFields(release.content);
      if (violations.length > 0) return { ok: false, reason: "required_fields", violations };
    }

    const scormPackage = build ? await build(release) : null;
    const committed = await storage.commitRelease({ ...release, publishedBy, annulInProgress, scormPackage });
    if (!committed.ok) {
      if (committed.reason === "missing") return null;
      continue;
    }

    await indexReleaseMedia(committed.snapshotId, release.content);
    return {
      ok: true,
      updated: committed.updated,
      publicationVersion: release.version,
      annulled: committed.annulled,
      ...(await publishNotes(testId)),
    };
  }
  return { ok: false, reason: "changed" };
}

/**
 * Advisory notes about a test that has just been published. Gathered after the fact, so a failure
 * to gather them is logged rather than turned into an error of a publication that succeeded.
 *
 * @param testId test
 */
async function publishNotes(
  testId: string,
): Promise<Pick<Extract<PublishOutcome, { ok: true }>, "breakdownWarnings" | "scoringWarnings">> {
  // PRD-50 FR-45 - FR-47: warnings, not prohibitions.
  let breakdownWarnings: Awaited<ReturnType<typeof assessBreakdownPublish>> = [];
  try {
    breakdownWarnings = await assessBreakdownPublish(testId);
  } catch (error) {
    logger.error("breakdown publish warnings failed: " + (error as Error).message, "tests");
  }
  // Same policy for the scoring notes: they speak after the fact and never fail the publish.
  let scoringWarnings: ScoringWarning[] = [];
  try {
    scoringWarnings = await assessScoringPublish(testId);
  } catch (error) {
    logger.error("scoring publish warnings failed: " + (error as Error).message, "tests");
  }
  return { breakdownWarnings, scoringWarnings };
}

/** What a SCORM export of a test does with its publication (decision Р7а). */
export interface ScormPublicationPlan {
  /** The export publishes the test first. */
  publishes: boolean;
  /**
   * The publication version the package will carry: the next one when {@link publishes},
   * the active one otherwise. `null` — the package is baked live without a version
   * (archived test, outside the decision).
   */
  version: number | null;
}

/**
 * Decide what a SCORM export of `testId` does with its publication. The export route and
 * the «Сохранить как…» window both read this, so the window promises exactly what happens.
 *
 * @param testId test
 * @returns the plan; `null` when the test is missing
 */
export async function planScormPublication(testId: string): Promise<ScormPublicationPlan | null> {
  const test = await storage.getTest(testId);
  if (!test) return null;
  if (test.status === "archived") return { publishes: false, version: null };

  const [latest] = await storage.getSnapshotVersions(testId);
  const next = (latest?.version ?? 0) + 1;
  // A test published before snapshots existed has nothing to bake from: it is published anew.
  if (test.status !== "published" || !latest) return { publishes: true, version: next };

  const { state } = await getPublicationState(testId);
  return state === "published_with_changes"
    ? { publishes: true, version: next }
    : { publishes: false, version: latest.version };
}
