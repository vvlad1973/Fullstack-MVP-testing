/**
 * @module tests/it/lms-import-atomic.it.test
 * @description FIX-027: a load of an LMS report export is written whole or not at all — by the button and by the
 * script alike, since both call `importExport`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { transactionContext } from "../../server/db";
import { importExport } from "../../server/services/lms-export-import";
import { storage } from "../../server/storage";
import type { LmsExportBook, LmsExportRow } from "@shared/lms-export/parse";
import { createHarness, type Harness } from "./db-harness";

let h: Harness;
const count = async (table: string) =>
  Number((await h.client.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
const written = async () =>
  Promise.all(["users", "lms_import_batches", "scorm_attempts"].map(count));

/** One passage of the export without answers; the person is known by the `external_id` of the file. */
const passage = (key: string): LmsExportRow => ({
  participantName: "Участник", participantCode: "", org: "Компания", unit: "Отдел", position: "Инженер",
  learnerId: "", externalId: key.repeat(64), courseActivatedAt: "", moduleActivatedAt: "09.09.2026 13:39",
  passed: true, points: 80, answers: {}, results: {}, latencySeconds: {}, scales: {}, scaleLevels: {},
  variables: {}, formIds: [], topicLevels: {}, topicCourses: {}, attemptId: "", testVersion: null,
} as unknown as LmsExportRow);

const load = (dryRun = false) => transactionContext.run(h.db, () => importExport(
  {
    questionIds: [], scaleKeys: [], variableNames: [], unknownColumns: [], hasExternalId: true,
    rows: [passage("a"), passage("b"), passage("c")],
  } as LmsExportBook,
  { anonymize: true },
  { testId: "t1", groupId: null, fileName: "f.xlsx", fileBuffer: Buffer.from("f"), userId: "u1", dryRun },
  storage,
));

beforeAll(async () => { h = await createHarness(); });
afterAll(async () => { await h.close(); });
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => { await h.reset(); });

it("writes the batch, the people and their passages", async () => {
  await load();
  expect(await written()).toEqual([3, 1, 3]);
});

it("a failure in the middle of a batch leaves no passages, no batch and no people", async () => {
  const upsert = storage.upsertImportedAttempt.bind(storage);
  let calls = 0;
  vi.spyOn(storage, "upsertImportedAttempt").mockImplementation(async (data) => {
    calls += 1;
    if (calls === 3) throw new Error("connection lost");
    return upsert(data);
  });

  await expect(load()).rejects.toThrow("connection lost");

  expect(calls).toBe(3);
  expect(await written()).toEqual([0, 0, 0]);
});

it("a dry run writes nothing", async () => {
  expect(await load(true)).toMatchObject({ rowsCreated: 3 });
  expect(await written()).toEqual([0, 0, 0]);
});
