/**
 * @module tests/routes.attempts-adaptive-race
 * @description Requests of one adaptive attempt that arrive together: the answer, the end of the
 * topic's time, the end of the test and the ping of the section timer. In every case both requests
 * have read the attempt before either is written, and the test says which one is written first.
 * Whoever is first stands; the second one takes it into account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request, { type Response, type Test } from "supertest";
import express from "express";
import session from "express-session";

vi.mock("../server/storage", async () => ({ storage: (await import("./helpers/adaptive-attempt-storage")).storageMock }));
vi.mock("../server/db", () => ({ db: {} }));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import attemptsRouter from "../server/routes/attempts";
import { db, storageMock } from "./helpers/adaptive-attempt-storage";

const app = express();
app.use(express.json());
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use((req: any, _res: any, next: any) => {
  req.session.userId = "learner1";
  next();
});
app.use("/api", attemptsRouter);

const post = (action: string, body: Record<string, unknown>) =>
  request(app).post(`/api/attempts/at1/${action}`).send(body);
const answer = (questionId: string, option = 0) => post("answer-adaptive", { questionId, answer: option });
const expire = (topicId: string) => post("expire-topic-adaptive", { topicId });
const finish = () => post("finish-adaptive", {});
const ping = (topicId: string | null, seq?: unknown) => post("section-timer", { topicId, runId: "run-1", seq });

const WRITES = ["updateOpenAttempt", "saveAttemptStep"] as const;
const originals = Object.fromEntries(WRITES.map((name) => [name, storageMock[name].getMockImplementation()]));

/**
 * Both requests read the same attempt; `first` is written before `second`. The first write of
 * `second` is held until `first` has been answered.
 */
async function race(first: () => Test, second: () => Test): Promise<[Response, Response]> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let arrived!: () => void;
  const atWrite = new Promise<void>((resolve) => { arrived = resolve; });
  let hold = true;
  for (const name of WRITES) {
    storageMock[name].mockImplementation(async (...args: unknown[]) => {
      if (hold) {
        hold = false;
        arrived();
        await released;
      }
      return originals[name](...args);
    });
  }
  const late = second().then((res) => res);
  await atWrite;
  const early = await first();
  release();
  return [early, await late];
}

/** The levels of a topic that have answers, as the attempt stores them. */
const answeredIn = (topicId: string): string[] =>
  db.attempt.variantJson.topics
    .find((t: any) => t.topicId === topicId).levelsState.flatMap((l: any) => l.answeredQuestionIds);
const currentTopic = () => db.attempt.variantJson.topics[db.attempt.variantJson.currentTopicIndex]?.topicId;

beforeEach(async () => {
  vi.clearAllMocks();
  for (const name of WRITES) storageMock[name].mockImplementation(originals[name]);
  db.attempt = null;
  db.sections = ["a", "b", "c"].map((topicId) => ({ topicId, required: true, timeLimitMinutes: 5 }));
  db.test = {
    id: "test1", title: "Адаптивный", mode: "adaptive", status: "draft", version: 1, maxAttempts: null,
    timeLimitMinutes: 30, showCorrectAnswers: false, showDifficultyLevel: true, closeSectionOnLeave: true,
    overallPassRuleJson: null, flowPolicyJson: { mode: "linear_by_topics" }, createdAt: new Date(),
  };
  await request(app).post("/api/tests/test1/attempts/start-adaptive").send({}).expect(201);
  storageMock.recordDeliveries.mockClear();
});

describe("an answer and the end of the test", () => {
  it("the answer is first: it is in the answers, in the level and in the result", async () => {
    const [answered, finished] = await race(() => answer("a2"), finish);
    expect([answered.status, finished.status]).toEqual([200, 200]);
    expect(db.attempt.answersJson).toEqual({ a2: 0 });
    expect(answeredIn("a")).toEqual(["a2"]);
    const topic = db.attempt.resultJson.topicResults.find((t: any) => t.topicId === "a");
    expect(topic.achievedLevelName).toBe("Профи");
    expect(finished.body.result).toEqual(JSON.parse(JSON.stringify(db.attempt.resultJson)));
  });

  it("the end is first: the answer is refused and nothing changes", async () => {
    let kept: unknown;
    const [finished, answered] = await race(() => finish().then((res) => {
      kept = structuredClone(db.attempt);
      return res;
    }) as unknown as Test, () => answer("a2"));
    expect(finished.status).toBe(200);
    expect(answered.status).toBe(400);
    expect(answered.body.code).toBe("attempt_finished");
    expect(db.attempt).toEqual(kept);
  });
});

describe("an answer and the end of the topic's time", () => {
  it("the answer is first: it stays in the level of the topic, and the topic closes", async () => {
    // A miss leaves the topic open: the level below is still to be asked.
    const [answered, expired] = await race(() => answer("a2", 1), () => expire("a"));
    expect([answered.status, expired.status]).toEqual([200, 200]);
    expect(answeredIn("a")).toEqual(["a2"]);
    expect(db.attempt.answersJson).toEqual({ a2: 1 });
    expect(currentTopic()).toBe("b");
    expect(expired.body.nextQuestion.id).toBe("b2");
  });

  it("the end is first: the topic is not opened again, and the next question can be answered", async () => {
    const [expired, answered] = await race(() => expire("a"), () => answer("a2", 1));
    expect(expired.body.nextQuestion.id).toBe("b2");
    expect(answered.status).toBe(400);
    expect(db.attempt.answersJson ?? {}).toEqual({});
    expect(answeredIn("a")).toEqual([]);
    expect(currentTopic()).toBe("b");
    await answer("b2").expect(200);
  });

  it("the answer has closed the topic itself: the next topic is not skipped", async () => {
    const [answered, expired] = await race(() => answer("a2"), () => expire("a"));
    expect(answered.body.nextQuestion.id).toBe("b2");
    expect(expired.body.nextQuestion.id).toBe("b2");
    expect(currentTopic()).toBe("b");
    expect(answeredIn("a")).toEqual(["a2"]);
  });
});

describe("an answer and a ping of the section timer", () => {
  it.each([["the answer", true], ["the ping", false]])("%s is first: both are stored", async (_name, answerFirst) => {
    const requests = [() => answer("a2", 1), () => ping("a", 1)] as const;
    const [one, two] = await race(requests[answerFirst ? 0 : 1], requests[answerFirst ? 1 : 0]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(answeredIn("a")).toEqual(["a2"]);
    expect(db.attempt.sectionTimerJson).toMatchObject({ seq: 1, gate: { open: "a" } });
    // The step was decided twice, the question was handed out once.
    expect(storageMock.recordDeliveries.mock.calls.filter(([ids]: any) => ids[0] === "a1")).toHaveLength(1);
  });
});

describe("two pings of the section timer", () => {
  it("«left A» is written after «entered B»: B stays open and its time runs", async () => {
    await ping("a", 1).expect(200);
    const [entered, left] = await race(() => ping("b", 3), () => ping(null, 2));
    expect([entered.status, left.status]).toEqual([200, 200]);
    expect(db.attempt.sectionTimerJson.gate).toEqual({ open: "b", closed: ["a"] });
    expect(db.attempt.sectionTimerJson.budgets.b).toMatchObject({ remainingMs: 300_000, runningSince: expect.any(Number) });
  });

  it.each([["5"], [0], [-1], [1.5], [null]])("the number %j is not a number of a ping", async (seq) => {
    await ping("a", 1).expect(200);
    await ping("a", seq).expect(200);
    expect(db.attempt.sectionTimerJson.seq).toBe(1);
  });
});

describe("other requests keep writing the attempt", () => {
  it.each([
    ["answer", () => answer("a2")],
    ["end of the topic", () => expire("a")],
    ["end of the test", finish],
    ["ping", () => ping("a", 1)],
  ])("%s: 503 attempt_busy, and nothing is stored", async (_name, send) => {
    for (const name of WRITES) storageMock[name].mockImplementation(async () => undefined);
    const before = structuredClone(db.attempt);
    const res = await send();
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("attempt_busy");
    expect(db.attempt).toEqual(before);
    expect(storageMock.recordDeliveries).not.toHaveBeenCalled();
  });
});
