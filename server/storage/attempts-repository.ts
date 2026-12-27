/**
 * @module server/storage/attempts-repository
 * @description Data access for the attempt domain (`attempts`): creation, lookup
 * by id/user/(user,test), the whitelisted progress/result update and two deletes.
 * `updateOpenAttempt` accepts only the mutable progress/result fields — identity and
 * pinning columns (userId/testId/testVersion/snapshotId/startedAt) are fixed at
 * creation — and writes only while the attempt is open: a finished one never changes.
 * `saveAttemptStep` writes the same fields, and only over the attempt it was computed from
 * (`attempts.revision`; see `services/attempt-step`).
 * `replaceOpenAttempt` opens the learner's next run and drops the abandoned one in a
 * single transaction. The attempts a forced republication annuls are deleted together with
 * the publication itself (`TestsRepository.commitRelease`). Exposed through the `IStorage`
 * facade, never imported by routes.
 */
import { randomUUID } from "crypto";
import { eq, and, gte, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { attempts, type Attempt, type InsertAttempt } from "@shared/schema";
import { pickDefined } from "./shared";

/** What a finished attempt ended with, as stored: an old or empty result may lack any of the values. */
export interface AttemptOutcome {
  userId: string;
  mode: unknown;
  overallPassed: unknown;
  overallPercent: unknown;
}

/** The row a new attempt is written as — shared by a plain insert and by the replacing start. */
function attemptValues(attempt: InsertAttempt): typeof attempts.$inferInsert {
  return {
    id: randomUUID(),
    userId: attempt.userId,
    testId: attempt.testId,
    testVersion: attempt.testVersion || 1,
    snapshotId: attempt.snapshotId ?? null,
    // PRD-31 (FR-12): the assignment the attempt was taken under. Omitting it here
    // left every row NULL while `getCurrentAssignmentId` returned a real id, so the
    // whole assignment scope silently collapsed: `inside` was always empty, which
    // means barrier B never fired, barrier A fired between EVERY attempt, and
    // `maxAttempts` — counted inside the assignment — never reached its limit.
    assignmentId: attempt.assignmentId ?? null,
    variantJson: attempt.variantJson,
    answersJson: attempt.answersJson || null,
    resultJson: attempt.resultJson || null,
    startedAt: new Date(attempt.startedAt),
    // PRD-74: the first activity is the start itself. The app clock, like `startedAt`.
    lastActivityAt: attempt.lastActivityAt ? new Date(attempt.lastActivityAt) : new Date(attempt.startedAt),
    finishedAt: attempt.finishedAt ? new Date(attempt.finishedAt) : null,
  };
}

/**
 * Whitelist of a write: only the mutable progress/result fields. userId/testId/testVersion/
 * snapshotId/startedAt are fixed at creation and must not move; `revision` is set by the
 * repository alone.
 */
function progressOf(updates: Partial<Attempt>) {
  return pickDefined(updates, [
    // `sectionTimerJson` is progress too: the server-owned remaining time of each
    // section (see services/section-timer), moved here off the learner's browser.
    "variantJson", "answersJson", "resultJson", "sectionTimerJson", "finishedAt",
    // PRD-74: when the learner last touched the attempt (the return term counts from it).
    "lastActivityAt",
  ] as const);
}

/** Repository for the `attempts` table. */
export class AttemptsRepository {
  /**
   * Question ids that already carry an answer in an attempt of this test.
   *
   * Used by the selective import to WARN before deleting a question: the answers live as
   * keys of `answers_json`, so the question is asked of the jsonb rather than of a join
   * table — there is none. Rows whose payload is not an object are skipped instead of
   * failing the query.
   */
  async getAnsweredQuestionIds(testId: string): Promise<string[]> {
    const rows = await db
      .select({ questionId: sql<string>`jsonb_object_keys(${attempts.answersJson})` })
      .from(attempts)
      .where(and(eq(attempts.testId, testId), sql`jsonb_typeof(${attempts.answersJson}) = 'object'`));
    return [...new Set(rows.map((row) => row.questionId))];
  }

  async createAttempt(attempt: InsertAttempt): Promise<Attempt> {
    const [created] = await db.insert(attempts).values(attemptValues(attempt)).returning();
    return created;
  }

  /**
   * Open the learner's next run of a test: drop their unfinished attempts and insert the
   * new one in ONE transaction. Two separate calls lost the abandoned run, with its
   * progress, whenever the insert failed after the delete.
   *
   * The advisory lock serialises the starts of one learner on one test, so two clicks (or
   * two tabs) cannot both miss the other's row and leave two attempts open. It is released
   * with the transaction.
   */
  async replaceOpenAttempt(attempt: InsertAttempt): Promise<Attempt> {
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`attempt:${attempt.userId}:${attempt.testId}`}, 0))`,
      );
      await tx.delete(attempts).where(and(
        eq(attempts.userId, attempt.userId),
        eq(attempts.testId, attempt.testId),
        isNull(attempts.finishedAt),
      ));
      const [created] = await tx.insert(attempts).values(attemptValues(attempt)).returning();
      return created;
    });
  }

  async getAttempt(id: string): Promise<Attempt | undefined> {
    const [attempt] = await db.select().from(attempts).where(eq(attempts.id, id));
    return attempt || undefined;
  }

  /**
   * Write progress or the result of an attempt that is still OPEN. The condition sits in the
   * UPDATE itself, not in a read before it: a repeated finish and a late answer arrive while
   * the first request is still being graded, and both have already read the attempt as open.
   *
   * @returns the updated row, or `undefined` when the attempt is finished or does not exist —
   *   nothing is written then, and the caller decides what to answer.
   */
  async updateOpenAttempt(id: string, updates: Partial<Attempt>): Promise<Attempt | undefined> {
    return this.writeOpen(and(eq(attempts.id, id), isNull(attempts.finishedAt)), updates);
  }

  /**
   * Write a step computed from the attempt as it was read: only while it is still OPEN and nobody
   * has written it since.
   *
   * @param attempt the attempt the step was computed from
   * @returns the updated row, or `undefined` — nothing is written then, and the step has to be
   *   computed again from a fresh reading.
   */
  async saveAttemptStep(
    attempt: Pick<Attempt, "id" | "revision">,
    updates: Partial<Attempt>,
  ): Promise<Attempt | undefined> {
    return this.writeOpen(and(
      eq(attempts.id, attempt.id),
      eq(attempts.revision, attempt.revision),
      isNull(attempts.finishedAt),
    ), updates);
  }

  /** Write the whitelisted fields where `target` holds, raising the revision with them. */
  private async writeOpen(target: SQL | undefined, updates: Partial<Attempt>): Promise<Attempt | undefined> {
    const set = progressOf(updates);
    const [row] = Object.keys(set).length === 0
      ? await db.select().from(attempts).where(target)
      : await db.update(attempts).set({ ...set, revision: sql`${attempts.revision} + 1` }).where(target).returning();
    return row || undefined;
  }

  /**
   * Stamp the start of the test-wide countdown — once. The first call on an
   * unfinished attempt writes the server's clock; every later call (a second tab,
   * a re-render, a reload) leaves the stamp alone and gets the stored one back. A
   * dedicated column and a single conditional UPDATE, so no concurrent whole-row
   * write (save-progress rewrites `variant_json`) can drop the stamp.
   * @returns the stamp, or null when the attempt is missing or already finished.
   */
  async startAttemptTimer(id: string): Promise<Date | null> {
    const [stamped] = await db
      .update(attempts)
      // The app clock, like `startedAt`: the column has no time zone, and the database
      // session's zone would shift a `now()` written there against the rest.
      .set({ timerStartedAt: new Date() })
      .where(and(eq(attempts.id, id), isNull(attempts.timerStartedAt), isNull(attempts.finishedAt)))
      .returning({ timerStartedAt: attempts.timerStartedAt });
    if (stamped?.timerStartedAt) return stamped.timerStartedAt;
    const existing = await this.getAttempt(id);
    if (!existing || existing.finishedAt) return null;
    return existing.timerStartedAt ?? null;
  }

  /**
   * PRD-66 FR-06: попытки, НАЗВАННЫЕ поимённо, — разложение выборки до уровня ответа.
   *
   * Отбор уже сделан слоем наблюдений; здесь дочитывается то, чего в наблюдении нет: карта
   * ответов, состав выдачи со штампами редакций и замером времени. Читать их по одной попытке
   * значило бы выдать запрос на каждое прохождение выборки.
   */
  async getAttemptsByIds(ids: string[]): Promise<Attempt[]> {
    if (ids.length === 0) return [];
    return db.select().from(attempts).where(inArray(attempts.id, ids));
  }

  async getAttemptsByUser(userId: string): Promise<Attempt[]> {
    return db.select().from(attempts).where(eq(attempts.userId, userId));
  }

  async getAttemptsByUserAndTest(userId: string, testId: string): Promise<Attempt[]> {
    return db.select().from(attempts).where(
      and(eq(attempts.userId, userId), eq(attempts.testId, testId))
    );
  }

  async deleteAttemptsByUserAndTest(userId: string, testId: string): Promise<void> {
    await db.delete(attempts).where(
      and(eq(attempts.userId, userId), eq(attempts.testId, testId))
    );
  }

  async getAllAttempts(): Promise<Attempt[]> {
    return db.select().from(attempts);
  }

  /**
   * Outcomes of the attempts finished since the moment. Only what a summary counts by is read: the answers
   * and the variant of an attempt are many times heavier than the row itself.
   *
   * @param since the start of the window
   * @param testIds tests to look at; `null` means all of them
   */
  async getFinishedOutcomes(since: Date, testIds: readonly string[] | null): Promise<AttemptOutcome[]> {
    if (testIds?.length === 0) return [];
    return db.select({
      userId: attempts.userId,
      mode: sql<unknown>`${attempts.resultJson} -> 'mode'`,
      overallPassed: sql<unknown>`${attempts.resultJson} -> 'overallPassed'`,
      overallPercent: sql<unknown>`${attempts.resultJson} -> 'overallPercent'`,
    }).from(attempts).where(and(
      gte(attempts.finishedAt, since),
      testIds ? inArray(attempts.testId, [...testIds]) : undefined,
    ));
  }

  /**
   * Attempts of the given tests — analytics reads one test (or a reader's scope), not the whole
   * table filtered in memory (PRD-70 FR-01). Served by `attempts_test_id_idx`.
   */
  async getAttemptsByTests(testIds: string[]): Promise<Attempt[]> {
    if (testIds.length === 0) return [];
    return db.select().from(attempts).where(inArray(attempts.testId, testIds));
  }
}
