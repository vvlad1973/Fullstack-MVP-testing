/**
 * @module tests/it/attempt-protocol-version.it.test
 * @description The protocol of ONE web attempt shows the test the participant took, not the test as
 * it is now (FIX-009), proven on a real schema.
 *
 * The answer is stored as an index, so a protocol read from the live question gives the participant
 * another option as soon as the author reorders them. Everything the window and the Excel book print
 * is read from the version the attempt is pinned to; the title of the test, the rights and the name of
 * the participant stay live. The points of a row are the ones the attempt was credited with.
 *
 * An attempt without a version still opens — from the current test, and it says so: `contentSource`,
 * and `answersRecomputed` where the points had to be worked out now.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { createHarness, type Harness } from "./db-harness";
import {
  attempts, questionMeasurements, questions, resultVariables, scales, testQuestionScoring, testSections, testSnapshots,
  tests, topics, users,
} from "@shared/schema";
import { ExcelJS } from "../../server/utils/excel";

const h = vi.hoisted(() => ({ current: null as Harness | null, userId: "", roles: [] as string[] }));
vi.mock("../../server/db", () => ({
  get db() {
    if (!h.current) throw new Error("harness not initialized");
    return h.current.db;
  },
}));
// Which roles open the route is covered by the route suites; whose test it is gets decided by the handler.
vi.mock("../../server/middleware/auth", () => {
  const pass = () => (req: any, _res: unknown, next: () => void) => {
    req.currentUser = { id: h.userId };
    req.effectiveRoles = h.roles;
    next();
  };
  return { requirePermission: pass, requireUserContext: pass() };
});

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { storage } from "../../server/storage";
// eslint-disable-next-line import/first
import { publishTest } from "../../server/services/test-publish";
// eslint-disable-next-line import/first
import attemptsRouter from "../../server/routes/analytics/attempts";

const app = express();
app.use("/api/analytics", attemptsRouter);

let ownerId: string;
let testId: string;
let topicId: string;
let choice: string;
let several: string;
let scaleId: string;

const db = () => h.current!.db;

beforeAll(async () => {
  h.current = await createHarness();
});
afterAll(async () => {
  await h.current!.close();
});

/** A published test of two questions: four points for «Обязанности», a scale and an indicator over it. */
beforeEach(async () => {
  await h.current!.reset();
  [ownerId, testId, topicId, choice, several] = Array.from({ length: 5 }, () => randomUUID());
  await db().insert(users).values({ id: ownerId, email: "a@b.c", passwordHash: "x", name: "Морозова Анна" } as never);
  h.userId = ownerId;
  h.roles = ["administrator"];
  await db().insert(topics).values({ id: topicId, name: "Охрана труда", nameNormalized: "охрана труда" } as never);
  await db().insert(tests).values({
    id: testId, title: "Аттестация", overallPassRuleJson: { type: "percent", value: 40 }, createdBy: ownerId, version: 1,
  } as never);
  await db().insert(testSections).values({ id: randomUUID(), testId, topicId, drawCount: 2 } as never);
  await db().insert(questions).values([
    {
      id: choice, topicId, type: "single", prompt: "Кто выдаёт наряд?", difficulty: 30,
      dataJson: { options: ["Мастер", "Стажёр", "Диспетчер"] }, correctJson: { correctIndex: 0 },
    },
    {
      id: several, topicId, type: "multiple", prompt: "Что проверяют перед работой?", difficulty: 60,
      dataJson: { options: ["Каску", "Обувь", "Погоду"] }, correctJson: { correctIndices: [0, 1] },
    },
  ] as never);
  await db().insert(testQuestionScoring).values({ testId, questionId: choice, points: 4 } as never);
  [{ id: scaleId }] = await db().insert(scales)
    .values({ testId, key: "care", label: "Осторожность", type: "number" } as never).returning({ id: scales.id });
  await db().insert(questionMeasurements).values({
    testId, questionId: choice, scaleId, sourceType: "option", sourceKey: "0", valueJson: 3,
  } as never);
  await db().insert(resultVariables).values({
    testId, name: "total", label: "Итог", type: "number", formula: "attempt.percent",
  } as never);
  expect(await publishTest(testId, ownerId)).toMatchObject({ ok: true });
});

/** A finished attempt: «Мастер» with half of the points, and one of the two right options. */
async function addAttempt(over: { snapshotId?: string | null; result?: Record<string, unknown> } = {}): Promise<string> {
  const id = randomUUID();
  const snapshotId = over.snapshotId === undefined ? (await storage.getLatestSnapshot(testId))!.id : over.snapshotId;
  await db().insert(attempts).values({
    id, userId: ownerId, testId, snapshotId,
    variantJson: { sections: [{ topicId, topicName: "Охрана труда", questionIds: [choice, several] }] },
    answersJson: { [choice]: 0, [several]: [0, 2] },
    resultJson: {
      overallPercent: 40, overallPassed: true, totalEarnedPoints: 2, totalPossiblePoints: 5,
      topicResults: [{ topicId, topicName: "Охрана труда", percent: 40, passed: null, earnedPoints: 2, possiblePoints: 5 }],
      scaleResults: { care: { raw: 3 } }, resultVariables: { total: 40 },
      questionOutcomes: [
        { questionId: choice, result: "incorrect", earned: 2, possible: 4 },
        { questionId: several, result: "incorrect", earned: 0, possible: 1 },
      ],
      ...over.result,
    },
    startedAt: new Date("2026-12-01T10:00:00Z"), finishedAt: new Date("2026-12-01T10:05:00Z"),
  } as never);
  return id;
}

/** Everything an author can change after the attempt, at once. */
async function rewriteTest(): Promise<void> {
  await db().update(questions).set({
    prompt: "Кто закрывает наряд?", difficulty: 90,
    dataJson: { options: ["Диспетчер", "Мастер", "Стажёр"] }, correctJson: { correctIndex: 2 },
  } as never).where(eq(questions.id, choice));
  await db().update(testQuestionScoring).set({ points: 10 })
    .where(and(eq(testQuestionScoring.testId, testId), eq(testQuestionScoring.questionId, choice)));
  await db().update(questionMeasurements).set({ valueJson: 50 }).where(eq(questionMeasurements.testId, testId));
  await db().update(scales).set({ label: "Смелость" }).where(eq(scales.id, scaleId));
  await db().update(resultVariables).set({ label: "Другой итог" }).where(eq(resultVariables.testId, testId));
  await db().update(topics).set({ name: "Архив" }).where(eq(topics.id, topicId));
  await db().update(tests).set({ mode: "adaptive", overallPassRuleJson: { type: "none" } } as never).where(eq(tests.id, testId));
  await db().delete(questions).where(eq(questions.id, several));
}

async function detailOf(attemptId: string): Promise<Record<string, any>> {
  const res = await request(app).get(`/api/analytics/attempts/${attemptId}`);
  expect(res.status).toBe(200);
  return res.body;
}

/** Every cell of every sheet of the Excel protocol, as text. */
async function bookOf(attemptId: string): Promise<Record<string, string[][]>> {
  const res = await request(app).get(`/api/analytics/attempts/${attemptId}/export/excel`)
    .buffer(true).parse((r, done) => {
      const chunks: Buffer[] = [];
      r.on("data", (chunk: Buffer) => chunks.push(chunk));
      r.on("end", () => done(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(res.body);
  return Object.fromEntries(book.worksheets.map((sheet) => {
    const rows: string[][] = [];
    sheet.eachRow((row) => rows.push((row.values as unknown[]).slice(1).map((cell) => String(cell ?? ""))));
    return [sheet.name, rows];
  }));
}

const rowOf = (detail: Record<string, any>, questionId: string) =>
  detail.answers.find((answer: { questionId: string }) => answer.questionId === questionId);

describe("протокол веб-попытки по версии прохождения", () => {
  it("правка теста не меняет ни окно, ни книгу Excel", async () => {
    const attemptId = await addAttempt();
    const [detail, book] = [await detailOf(attemptId), await bookOf(attemptId)];
    expect(rowOf(detail, choice)).toMatchObject({
      questionPrompt: "Кто выдаёт наряд?", topicName: "Охрана труда", userAnswer: "Мастер", correctAnswer: "Мастер",
      difficulty: 30, contribs: [{ scaleKey: "care", delta: 3 }],
    });
    expect(rowOf(detail, several)).toMatchObject({ userAnswer: ["Каску", "Погоду"], correctAnswer: ["Каску", "Обувь"] });
    expect(detail).toMatchObject({ testMode: "standard", snapshotVersion: 1, passed: true, hasPassThreshold: true });

    await rewriteTest();
    expect(await detailOf(attemptId)).toEqual(detail);
    expect(await bookOf(attemptId)).toEqual(book);
  });

  it("название теста остаётся живым", async () => {
    const attemptId = await addAttempt();
    const detail = await detailOf(attemptId);
    await db().update(tests).set({ title: "Аттестация 2027" }).where(eq(tests.id, testId));
    expect(await detailOf(attemptId)).toEqual({ ...detail, testTitle: "Аттестация 2027" });
  });

  it("баллы строки — те, что засчитаны при прохождении", async () => {
    const detail = await detailOf(await addAttempt());
    expect(rowOf(detail, choice)).toMatchObject({ earnedPoints: 2, possiblePoints: 4, ratio: 0.5, isCorrect: false });
    expect(rowOf(detail, several)).toMatchObject({ earnedPoints: 0, possiblePoints: 1, ratio: 0 });
  });

  it("у попытки с версией и исходами нет ничего восстановленного", async () => {
    expect(await detailOf(await addAttempt())).toMatchObject({ contentSource: "version", answersRecomputed: false });
  });

  it("попытка без версии и попытка, чьей версии нет, открываются по текущему тесту и говорят об этом", async () => {
    const unpinned = await addAttempt({ snapshotId: null });
    const orphan = await addAttempt({ snapshotId: randomUUID() });
    await rewriteTest();
    for (const attemptId of [unpinned, orphan]) {
      const detail = await detailOf(attemptId);
      expect(detail).toMatchObject({ contentSource: "current", snapshotVersion: null, answersRecomputed: false });
      expect(rowOf(detail, choice)).toMatchObject({ userAnswer: "Диспетчер", earnedPoints: 2, possiblePoints: 4 });
      expect(rowOf(detail, several)).toBeUndefined();
    }
  });

  it("исходы не сохранены — баллы считаются по версии прохождения, и это видно", async () => {
    const attemptId = await addAttempt({ result: { questionOutcomes: undefined } });
    await rewriteTest();
    const detail = await detailOf(attemptId);
    expect(detail).toMatchObject({ contentSource: "version", answersRecomputed: true });
    expect(rowOf(detail, choice)).toMatchObject({ earnedPoints: 4, possiblePoints: 4, isCorrect: true });
  });

  it("без баллов пересчитывать нечего: вопрос-измерение не делает протокол восстановленным", async () => {
    await db().update(questions).set({ type: "scale", correctJson: {}, dataJson: { options: ["Да", "Нет"] } } as never)
      .where(eq(questions.topicId, topicId));
    expect(await publishTest(testId, ownerId)).toMatchObject({ ok: true });
    const attemptId = await addAttempt({ result: { questionOutcomes: undefined } });
    await db().update(attempts).set({ answersJson: { [choice]: 0 } }).where(eq(attempts.id, attemptId));
    const detail = await detailOf(attemptId);
    expect(rowOf(detail, choice)).toMatchObject({ measurementOnly: true });
    expect(detail.answersRecomputed).toBe(false);
  });

  it("адаптивная попытка баллов за ответы не хранит никогда: по версии она не восстановленная, без версии — да", async () => {
    await db().update(tests).set({ mode: "adaptive" }).where(eq(tests.id, testId));
    expect(await publishTest(testId, ownerId)).toMatchObject({ ok: true });
    const result = { mode: "adaptive", questionOutcomes: undefined };
    expect(await detailOf(await addAttempt({ result }))).toMatchObject({ testMode: "adaptive", answersRecomputed: false });
    expect(await detailOf(await addAttempt({ result, snapshotId: null }))).toMatchObject({ answersRecomputed: true });
  });

  it("незавершённая попытка ещё не оценена: по версии она не восстановленная", async () => {
    const attemptId = await addAttempt();
    await db().update(attempts).set({ resultJson: null, finishedAt: null }).where(eq(attempts.id, attemptId));
    expect(await detailOf(attemptId)).toMatchObject({ finished: false, contentSource: "version", answersRecomputed: false });
  });

  it("права решает живой тест, и чужому версия даже не читается", async () => {
    const attemptId = await addAttempt();
    h.userId = randomUUID();
    h.roles = ["author"];
    const read = vi.spyOn(storage, "getSnapshot");
    try {
      expect((await request(app).get(`/api/analytics/attempts/${attemptId}`)).status).toBe(403);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it("версия читается один раз на документ", async () => {
    const attemptId = await addAttempt();
    const read = vi.spyOn(storage, "getSnapshot");
    try {
      await detailOf(attemptId);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
    expect(await db().select().from(testSnapshots)).toHaveLength(1);
  });
});
