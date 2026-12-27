/**
 * @module tests/routes.attempts-adaptive-hub
 * @description PRD-4 (4.7) on the web: an adaptive test with a sections menu. The learner
 * chooses the topic, the server decides whether it may be opened, the run returns to the
 * menu after each topic and ends when the learner finishes it from there. The storage is a
 * small in-memory attempt, so every test drives the real sequence of requests.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import session from "express-session";

const { storageMock, db } = vi.hoisted(() => {
  const db: { attempt: any; test: any; sections: any[]; pages: any[]; snapshot: any } = {
    attempt: null, test: null, sections: [], pages: [], snapshot: null,
  };
  const clone = <T,>(v: T): T => (v === null || v === undefined ? v : structuredClone(v));
  const levels = ["a", "b", "c"].flatMap((topicId) => [
    { id: `${topicId}-l1`, topicId, levelIndex: 0, levelName: "База", minDifficulty: 0, maxDifficulty: 49, questionsCount: 1, passThreshold: 100, passThresholdType: "percent" },
    { id: `${topicId}-l2`, topicId, levelIndex: 1, levelName: "Профи", minDifficulty: 50, maxDifficulty: 100, questionsCount: 1, passThreshold: 100, passThresholdType: "percent" },
  ]);
  const question = (id: string, topicId: string, difficulty: number) => ({
    id, topicId, type: "single", prompt: id, dataJson: { options: ["A", "B"] },
    correctJson: { correctIndex: 0 }, difficulty, shuffleAnswers: true,
    feedback: null, feedbackMode: "general", feedbackCorrect: null, feedbackIncorrect: null,
  });
  const questions = ["a", "b", "c"].flatMap((t) => [question(`${t}1`, t, 10), question(`${t}2`, t, 90)]);
  const storageMock: Record<string, any> = {
    getTest: vi.fn(async () => clone(db.test)),
    getLatestSnapshot: vi.fn(async () => clone(db.snapshot)),
    getTestSnapshot: vi.fn(async () => clone(db.snapshot)),
    getSnapshot: vi.fn(async () => clone(db.snapshot)),
    getTestScenarios: vi.fn(async () => []),
    getTestSections: vi.fn(async () => clone(db.sections)),
    getAttempt: vi.fn(async (id: string) => (db.attempt?.id === id ? clone(db.attempt) : undefined)),
    getAttemptsByUserAndTest: vi.fn(async () => (db.attempt ? [clone(db.attempt)] : [])),
    replaceOpenAttempt: vi.fn(async (row: any) => {
      db.attempt = clone({ id: "at1", sectionTimerJson: null, timerStartedAt: null, lastActivityAt: null, ...row });
      return clone(db.attempt);
    }),
    updateOpenAttempt: vi.fn(async (id: string, patch: any) => {
      if (!db.attempt || db.attempt.id !== id || db.attempt.finishedAt) return undefined;
      Object.assign(db.attempt, clone(patch));
      return clone(db.attempt);
    }),
    getCurrentAssignmentId: vi.fn(async () => null),
    getUser: vi.fn(async () => ({
      id: "learner1", name: "Learner", status: "active", mustChangePassword: false, gdprConsent: true,
    })),
    getUserRoles: vi.fn(async () => ["learner"]),
    getTopics: vi.fn(async () => ["a", "b", "c"].map((id) => ({ id, name: `Тема ${id}` }))),
    getTopic: vi.fn(async (id: string) => ({ id, name: `Тема ${id}` })),
    getQuestionsByTopic: vi.fn(async (t: string) => clone(questions.filter((q) => q.topicId === t))),
    getQuestionsByIds: vi.fn(async (ids: string[]) => clone(questions.filter((q) => ids.includes(q.id)))),
    // The database returns the settings in an arbitrary order, not in the author's.
    getAdaptiveTopicSettingsByTest: vi.fn(async () => [{ topicId: "c" }, { topicId: "a" }, { topicId: "b" }]),
    getAdaptiveLevelsByTest: vi.fn(async () => clone(levels)),
    getAdaptiveLevelLinks: vi.fn(async () => []),
    getContentPages: vi.fn(async () => clone(db.pages)),
    getResultVariables: vi.fn(async () => []),
    getScales: vi.fn(async () => []),
    getQuestionMeasurements: vi.fn(async () => []),
    getTestQuestionScoring: vi.fn(async () => []),
    getTopicCourses: vi.fn(async () => []),
    getTopicEvents: vi.fn(async () => []),
    getDeliveryCounts: vi.fn(async () => new Map()),
    recordDeliveries: vi.fn(async () => undefined),
  };
  return { storageMock, db };
});

vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/db", () => ({ db: {} }));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import attemptsRouter from "../server/routes/attempts";

const app = (() => {
  const a = express();
  a.use(express.json());
  a.use(session({ secret: "test", resave: false, saveUninitialized: false }));
  a.use((req: any, _res: any, next: any) => {
    req.session.userId = req.headers["x-user"] ?? "learner1";
    next();
  });
  a.use("/api", attemptsRouter);
  return a;
})();

const start = () => request(app).post("/api/tests/test1/attempts/start-adaptive").send({});
const select = (topicId: unknown, user = "learner1") =>
  request(app).post("/api/attempts/at1/select-topic-adaptive").set("x-user", user).send({ topicId });
const answer = (questionId: string, right: boolean, extra: Record<string, unknown> = {}) =>
  request(app).post("/api/attempts/at1/answer-adaptive").send({ questionId, answer: right ? 0 : 1, ...extra });
const expire = (topicId: string) =>
  request(app).post("/api/attempts/at1/expire-topic-adaptive").send({ topicId });
const finish = (body: Record<string, unknown> = {}) =>
  request(app).post("/api/attempts/at1/finish-adaptive").send(body);
const resume = () => request(app).get("/api/tests/test1/resume");

/** Close a topic: with the top level, or with none. */
async function play(topicId: string, right: boolean) {
  await select(topicId).expect(200);
  if (right) return answer(`${topicId}2`, true).expect(200);
  await answer(`${topicId}2`, false).expect(200);
  return answer(`${topicId}1`, false).expect(200);
}

const router = (over: Record<string, unknown> = {}) => ({
  mode: "router_by_topics",
  router: { completionPolicy: "all_required_completed", sectionUnlockRules: {}, ...over },
});

beforeEach(() => {
  vi.clearAllMocks();
  db.attempt = null;
  db.snapshot = null;
  db.pages = [];
  db.sections = [
    { topicId: "a", required: true, timeLimitMinutes: 5 },
    { topicId: "b", required: true, timeLimitMinutes: null },
    { topicId: "c", required: false, timeLimitMinutes: null },
  ];
  db.test = {
    id: "test1", title: "Адаптивный", mode: "adaptive", status: "draft", version: 1, maxAttempts: null,
    timeLimitMinutes: null, showCorrectAnswers: false, showDifficultyLevel: true,
    overallPassRuleJson: null, flowPolicyJson: router(), createdAt: new Date(),
  };
});

describe("adaptive test with a sections menu — start", () => {
  it("hands out the menu instead of the first question", async () => {
    db.pages = [{ id: "p1", kind: "author", position: "before", topicId: null, sortOrder: 0 }];
    const res = await start().expect(201);
    expect(res.body.currentQuestion).toBeNull();
    expect(res.body.flowMode).toBe("router_by_topics");
    expect(res.body.routerPolicy.completionPolicy).toBe("all_required_completed");
    expect(res.body.contentPages.map((p: any) => p.id)).toEqual(["p1"]);
    // In the author's order, with the obligation and the limit.
    expect(res.body.topics).toEqual([
      { topicId: "a", topicName: "Тема a", required: true, timeLimitMinutes: 5 },
      { topicId: "b", topicName: "Тема b", required: true, timeLimitMinutes: null },
      { topicId: "c", topicName: "Тема c", required: false, timeLimitMinutes: null },
    ]);
    expect(res.body.hub).toEqual({
      topicStates: { a: "notStarted", b: "notStarted", c: "notStarted" }, sectionResults: {}, currentTopicId: null,
    });
    expect(db.attempt.variantJson).toMatchObject({
      flowMode: "router_by_topics", currentTopicIndex: -1, currentQuestionId: null,
    });
    // Nothing was shown yet, so nothing is counted as delivered.
    expect(storageMock.recordDeliveries).not.toHaveBeenCalled();
  });

  it("topic after topic: the first question at once, in the author's order, with the structure", async () => {
    db.test.flowPolicyJson = { mode: "linear_by_topics" };
    db.pages = [{ id: "p1", kind: "author", position: "before_topic", topicId: "a", sortOrder: 0 }];
    const res = await start().expect(201);
    expect(res.body.currentQuestion).toMatchObject({ id: "a2", topicId: "a" });
    expect(res.body.flowMode).toBe("linear_by_topics");
    expect(res.body.contentPages).toHaveLength(1);
    expect(res.body.topics.map((t: any) => t.topicId)).toEqual(["a", "b", "c"]);
    expect(storageMock.recordDeliveries).toHaveBeenCalledTimes(1);
  });

  it("the answer key leaves the server only when the test shows correct answers", async () => {
    await start();
    const hidden = await select("a").expect(200);
    expect(hidden.body.currentQuestion.question.correctJson).toBeUndefined();
    db.test.showCorrectAnswers = true;
    await start();
    const shown = await select("a").expect(200);
    expect(shown.body.currentQuestion.question.correctJson).toEqual({ correctIndex: 0 });
  });

  it("a hidden key still tells how to draw a typed answer, and nothing of its rules", async () => {
    const typed = (type: string, correctJson: unknown) =>
      storageMock.getQuestionsByIds.mockImplementationOnce(async (ids: string[]) => [
        { id: ids[0], topicId: "a", type, prompt: "{{x}}", dataJson: {}, correctJson, feedbackMode: "general" },
      ]);
    await start();
    typed("short", { answerKind: "number", unit: "°C", rules: [{ kind: "number", op: "eq", value: 7 }] });
    const short = await select("a").expect(200);
    expect(short.body.currentQuestion.question.correctJson).toEqual({ answerKind: "number", unit: "°C" });
    typed("blanks", { blanks: [{ id: "x", answerKind: "number", rules: [{ kind: "number", op: "eq", value: 7 }] }] });
    const blanks = await select("a").expect(200);
    expect(blanks.body.currentQuestion.question.correctJson).toEqual({ blanks: [{ id: "x", answerKind: "number" }] });
  });
});

describe("adaptive test with a sections menu — choosing a topic", () => {
  it("starts the topic with its first question and counts the delivery once", async () => {
    await start();
    const res = await select("b").expect(200);
    expect(res.body.currentQuestion).toMatchObject({ id: "b2", topicId: "b", levelName: "Профи", questionNumber: 1 });
    expect(res.body.hub).toMatchObject({ topicStates: { b: "inProgress" }, currentTopicId: "b" });
    const again = await select("b").expect(200);
    expect(again.body.currentQuestion.id).toBe("b2");
    expect(storageMock.recordDeliveries).toHaveBeenCalledTimes(1);
  });

  it("refuses a second topic, a closed one, a locked one and an unknown one", async () => {
    db.test.flowPolicyJson = router({
      sectionUnlockRules: { c: { mode: "after_sections_passed", sectionIds: ["b"] } },
    });
    await start();
    expect((await select("c").expect(409)).body.code).toBe("topic_locked");
    await select("a").expect(200);
    expect((await select("b").expect(409)).body.code).toBe("topic_busy");
    await answer("a2", true);
    expect((await select("a").expect(409)).body.code).toBe("topic_closed");
    await select("zzz").expect(404);
    await select(undefined).expect(404);
    await play("b", false);
    expect((await select("c").expect(409)).body.code).toBe("topic_locked");
  });

  it("opens a dependent topic after the success of another", async () => {
    db.test.flowPolicyJson = router({
      sectionUnlockRules: { c: { mode: "after_sections_passed", sectionIds: ["b"] } },
    });
    await start();
    await play("b", true);
    await select("c").expect(200);
  });

  it("is refused for another learner, a finished attempt and a run without a menu", async () => {
    await start();
    await select("a", "other").expect(403);
    db.attempt.finishedAt = new Date();
    await select("a").expect(400);
    db.test.flowPolicyJson = { mode: "linear_by_topics" };
    await start();
    await select("a").expect(400);
  });

  it("follows the published version, not today's edits", async () => {
    await start();
    // The draft is edited while the attempt is open: an unpinned attempt follows it...
    db.test.flowPolicyJson = router({ sectionUnlockRules: { b: { mode: "after_sections_completed", sectionIds: ["a"] } } });
    await select("b").expect(409);
    // ...but the order it was started with stays, whatever the test says now.
    db.test.flowPolicyJson = { mode: "linear_by_topics" };
    await select("b").expect(200);
  });

  it("an answer sent from the menu is refused, not a crash", async () => {
    await start();
    await answer("a2", true).expect(400);
  });
});

describe("adaptive test with a sections menu — end of a topic", () => {
  it("returns to the menu without a level screen", async () => {
    await start();
    const res = await play("a", true);
    expect(res.body).toMatchObject({ nextQuestion: null, isFinished: false, levelTransition: null, topicTransition: null });
    expect(res.body.hub).toEqual({
      topicStates: { a: "completed", b: "notStarted", c: "notStarted" },
      sectionResults: { a: { passed: true } }, currentTopicId: null,
    });
    expect(db.attempt.finishedAt).toBeNull();
  });

  it("keeps the level screen between levels inside the topic", async () => {
    await start();
    await select("a");
    const res = await answer("a2", false).expect(200);
    expect(res.body.levelTransition.type).toBe("down");
    expect(res.body.nextQuestion.id).toBe("a1");
  });

  it("the last topic returns to the menu too: the learner finishes the test", async () => {
    await start();
    await play("a", true);
    await play("b", true);
    const res = await play("c", true);
    expect(res.body.isFinished).toBe(false);
    expect(db.attempt.finishedAt).toBeNull();
  });

  it("time ran out: the topic closes with what it confirmed and the menu comes back", async () => {
    await start();
    await select("a");
    const res = await expire("a").expect(200);
    expect(res.body).toMatchObject({ nextQuestion: null, isFinished: false, levelTransition: null });
    expect(res.body.hub.sectionResults).toEqual({ a: { passed: false } });
    // A repeated request changes nothing and still tells where the learner is.
    const again = await expire("a").expect(200);
    expect(again.body.nextQuestion).toBeNull();
    expect(again.body.hub.topicStates.a).toBe("completed");
  });

  it("keeps the time measured before a reload", async () => {
    await start();
    await select("a");
    await answer("a2", false, { latencyMs: { a2: 1000 } });
    await answer("a1", true, { latencyMs: { a1: 2000 } });
    expect(db.attempt.variantJson.latencyMs).toEqual({ a2: 1000, a1: 2000 });
  });
});

describe("adaptive test with a sections menu — finishing", () => {
  it("waits for the required topics, then finishes; an unopened topic has no level", async () => {
    await start();
    await play("a", true);
    expect((await finish({ fromHub: true }).expect(409)).body.code).toBe("not_ready_to_finish");
    expect(db.attempt.finishedAt).toBeNull();
    await select("b");
    await finish({ fromHub: true }).expect(409);
    await answer("b2", false);
    await answer("b1", true);
    const res = await finish({ fromHub: true }).expect(200);
    const levels = Object.fromEntries(res.body.result.topicResults.map((t: any) => [t.topicId, t.achievedLevelName]));
    expect(levels).toEqual({ a: "Профи", b: "База", c: null });
    expect(db.attempt.finishedAt).not.toBeNull();
  });

  it("the test time running out finishes from anywhere", async () => {
    await start();
    await finish().expect(200);
    await start();
    await select("a");
    const res = await finish().expect(200);
    expect(res.body.result.topicResults.map((t: any) => t.achievedLevelIndex)).toEqual([null, null, null]);
  });
});

describe("resuming an adaptive attempt", () => {
  it("from the menu: progress over topics, no question", async () => {
    await start();
    await play("a", true);
    const res = await resume().expect(200);
    expect(res.body.hasInProgress).toBe(true);
    expect(res.body.attempt).toMatchObject({ id: "at1", testTitle: "Адаптивный", mode: "adaptive", flowMode: "router_by_topics" });
    expect(res.body.attempt.topics).toHaveLength(3);
    expect(res.body.hub.topicStates.a).toBe("completed");
    expect(res.body.currentQuestion).toBeNull();
    expect(res.body.serverNow).toBeTruthy();
    // The set of questions of every level is not the learner's business.
    expect(res.body.attempt.variantJson).toBeUndefined();
    expect(res.body.attempt.answersJson).toBeUndefined();
  });

  it("inside a topic: the question the learner stopped at", async () => {
    await start();
    await select("a");
    await answer("a2", false);
    const res = await resume().expect(200);
    expect(res.body.currentQuestion).toMatchObject({ id: "a1", topicId: "a", sectionTimeLimitMinutes: 5 });
    expect(res.body.hub.currentTopicId).toBe("a");
    expect(storageMock.recordDeliveries).toHaveBeenCalledTimes(2);
  });

  it("an attempt made before the menu existed goes on topic after topic", async () => {
    db.test.flowPolicyJson = { mode: "linear_by_topics" };
    await start();
    delete db.attempt.variantJson.flowMode;
    db.test.flowPolicyJson = router();
    const res = await resume().expect(200);
    expect(res.body.attempt.flowMode).toBe("linear_by_topics");
    expect(res.body.attempt.routerPolicy).toBeUndefined();
    expect(res.body.currentQuestion.id).toBe("a2");
    await answer("a2", true);
    expect(db.attempt.variantJson.currentTopicIndex).toBe(1);
  });

  it("an attempt past its return term is not resumed; its adaptive nature is named", async () => {
    db.test.attemptReturnTermHours = 1;
    await start();
    db.attempt.startedAt = new Date(Date.now() - 2 * 3_600_000);
    const res = await resume().expect(200);
    expect(res.body.closedByTerm).toEqual({ hours: 1 });
    expect(res.body.attempt.mode).toBe("adaptive");
  });

  it("every step of the run moves the return term", async () => {
    await start();
    const old = new Date(Date.now() - 3_600_000);
    for (const step of [() => select("a"), () => answer("a2", false), () => expire("a")]) {
      db.attempt.lastActivityAt = old;
      await step();
      expect(new Date(db.attempt.lastActivityAt).getTime()).toBeGreaterThan(old.getTime());
    }
  });
});
