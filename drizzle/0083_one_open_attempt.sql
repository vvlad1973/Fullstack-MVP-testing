-- FIX-008: at most one open attempt per learner and test. Duplicates left by versions before the start became
-- atomic are removed first, by the rule the next start applies anyway: the one used last stays, finished ones are
-- not touched.
DELETE FROM "attempts" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "user_id", "test_id"
      ORDER BY COALESCE("last_activity_at", "started_at") DESC, "id" DESC
    ) AS "place"
    FROM "attempts" WHERE "finished_at" IS NULL
  ) AS "open_attempts" WHERE "place" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "attempts_open_idx" ON "attempts" USING btree ("user_id","test_id") WHERE "attempts"."finished_at" IS NULL;