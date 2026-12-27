/**
 * @module tests/helpers/adaptive-attempt-storage
 * @description An in-memory storage with one adaptive attempt, for the tests that drive the real
 * attempt routes. Three topics (`a`, `b`, `c`), each with two levels of one question: `<topic>2` is
 * asked first (level «Профи»), `<topic>1` after a miss (level «База»); option 0 is right. A write
 * follows the rules of the repository: only an open attempt, and a step only at the revision it was
 * computed from.
 */
import { vi } from "vitest";

export const db: { attempt: any; test: any; sections: any[]; pages: any[]; snapshot: any } = {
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
/** Both writes of the repository: only an open attempt, and its revision grows. */
const write = (id: string, patch: any) => {
  if (!db.attempt || db.attempt.id !== id || db.attempt.finishedAt) return undefined;
  Object.assign(db.attempt, clone(patch), { revision: db.attempt.revision + 1 });
  return clone(db.attempt);
};
export const storageMock: Record<string, any> = {
  getTest: vi.fn(async () => clone(db.test)),
  getLatestSnapshot: vi.fn(async () => clone(db.snapshot)),
  getTestSnapshot: vi.fn(async () => clone(db.snapshot)),
  getSnapshot: vi.fn(async () => clone(db.snapshot)),
  getTestScenarios: vi.fn(async () => []),
  getTestSections: vi.fn(async () => clone(db.sections)),
  getAttempt: vi.fn(async (id: string) => (db.attempt?.id === id ? clone(db.attempt) : undefined)),
  getAttemptsByUserAndTest: vi.fn(async () => (db.attempt ? [clone(db.attempt)] : [])),
  replaceOpenAttempt: vi.fn(async (row: any) => {
    db.attempt = clone({
      id: "at1", revision: 0, sectionTimerJson: null, timerStartedAt: null, lastActivityAt: null, ...row,
    });
    return clone(db.attempt);
  }),
  updateOpenAttempt: vi.fn(async (id: string, patch: any) => write(id, patch)),
  saveAttemptStep: vi.fn(async (read: any, patch: any) =>
    (read.revision === db.attempt?.revision ? write(read.id, patch) : undefined)),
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
