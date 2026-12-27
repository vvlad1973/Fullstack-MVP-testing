/**
 * @module tests/it/tests-list-queries.it.test
 *
 * FIX-034 on the real schema: the tests list and «Мои тесты» of the home page read in a number of
 * queries that does not depend on how many tests there are, and never read question bodies or the
 * content of published versions. The numbers and rights of a row are pinned beside it.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import session from "express-session";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adaptiveLevelLinks, adaptiveLevels, adaptiveTopicSettings, questions, testAccessGrants, testFolderAccessGrants,
  testFolders, testQuestionScoring, testSections, tests, topics, userRoles, users,
} from "@shared/schema";
import { createHarness, type Harness } from "./db-harness";

const h = vi.hoisted(() => ({ current: undefined as Harness | undefined }));
vi.mock("../../server/db", () => ({
  get db() { return h.current!.db; },
  runInTransaction: (work: () => Promise<unknown>) => work(),
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import testsRouter from "../../server/routes/tests";
// eslint-disable-next-line import/first
import { buildMyTests } from "../../server/services/home/my-tests";
// eslint-disable-next-line import/first
import { publishTest } from "../../server/services/test-publish";

const app = express();
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use((req: any, _res, next) => { req.session.userId = req.headers["x-user"]; next(); });
app.use("/api/tests", testsRouter);

const insert = (table: unknown, values: unknown) => h.current!.db.insert(table as never).values(values as never);

/** The list as this person gets it, and the queries it took. */
async function list(user: string): Promise<{ rows: any[]; queries: string[] }> {
  const spy = vi.spyOn(h.current!.client, "query");
  const res = await request(app).get("/api/tests").set("x-user", user);
  const queries = spy.mock.calls.map(([text]) => String(text));
  spy.mockRestore();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { rows: res.body, queries };
}

/** An adaptive test on both shared topics, published and with an override of one price. */
async function addTest(id: string, over: Record<string, unknown> = {}): Promise<void> {
  await insert(tests, {
    id, title: id, mode: "adaptive", overallPassRuleJson: { type: "percent", value: 70 }, createdBy: "owner",
    ownerId: "owner", version: 1, defaultQuestionPoints: 2, ...over,
  });
  await insert(testSections, [
    { id: randomUUID(), testId: id, topicId: "second", drawCount: 1, sortOrder: 1 },
    { id: randomUUID(), testId: id, topicId: "first", drawCount: 2, sortOrder: 0, defaultPoints: 3 },
  ]);
  await insert(testQuestionScoring, { id: randomUUID(), testId: id, questionId: "first-1", points: 10 });
  await insert(adaptiveTopicSettings, { id: `${id}-s`, testId: id, topicId: "first", failureFeedback: "Нет" });
  for (const levelIndex of [1, 0]) {
    await insert(adaptiveLevels, {
      id: `${id}-l${levelIndex}`, testId: id, topicId: "first", levelIndex, levelName: `Уровень ${levelIndex}`,
      minDifficulty: 0, maxDifficulty: 100, questionsCount: 1, passThreshold: 50,
    });
    await insert(adaptiveLevelLinks, { id: `${id}-k${levelIndex}`, levelId: `${id}-l${levelIndex}`, title: "Курс", url: "/c" });
  }
  await publishTest(id, "owner");
}

beforeAll(async () => { h.current = await createHarness(); });
afterAll(async () => { await h.current!.close(); });
beforeEach(async () => {
  await h.current!.reset();
  for (const [id, roles] of [["owner", ["author"]], ["expert", ["author", "manager"]], ["boss", ["administrator"]]] as const) {
    await insert(users, {
      id, email: `${id}@x.y`, passwordHash: "x", name: id, gdprConsent: true, mustChangePassword: false,
    });
    for (const role of roles) await insert(userRoles, { id: randomUUID(), userId: id, role });
  }
  await insert(topics, [
    { id: "first", name: "Первая", nameNormalized: "первая" }, { id: "second", name: "Вторая", nameNormalized: "вторая" },
  ]);
  for (const [topicId, count] of [["first", 3], ["second", 2]] as const) {
    for (let i = 1; i <= count; i += 1) {
      await insert(questions, {
        id: `${topicId}-${i}`, topicId, type: "single", prompt: `Вопрос ${i}`, dataJson: { options: ["a", "b"] },
        correctJson: { correctIndex: 0 }, contentHash: `${topicId}-${i}`, difficulty: 50,
      });
    }
  }
});

describe("GET /api/tests", () => {
  it.each(["owner", "expert", "boss"])("reads one test and thirty in the same number of queries: %s", async (user) => {
    const grant = (testId: string) => insert(testAccessGrants, { id: randomUUID(), testId, userId: "expert", accessLevel: "edit" });
    await addTest("t-0");
    await grant("t-0");
    const one = await list(user);
    expect(one.rows).toHaveLength(1);
    for (let i = 1; i < 30; i += 1) {
      await addTest(`t-${i}`);
      await grant(`t-${i}`);
    }
    const thirty = await list(user);
    expect(thirty.rows).toHaveLength(30);
    expect(thirty.queries.length).toBe(one.queries.length);
    expect(thirty.queries.filter((q) => /"prompt"|"correct_json"|"content_json"/.test(q))).toEqual([]);
  });

  it("keeps the sections, prices and adaptive levels of a row in the author's order", async () => {
    await addTest("t");
    const { rows: [row] } = await list("owner");
    expect(row.sections.map((s: any) => [s.topicId, s.topicName, s.maxQuestions, s.maxPoints])).toEqual([
      ["first", "Первая", 3, 16], ["second", "Вторая", 2, 4],
    ]);
    expect(row.adaptiveSettings).toMatchObject([{
      topicId: "first", topicName: "Первая", failureFeedback: "Нет",
      levels: [
        { levelIndex: 0, links: [{ id: "t-k0" }] },
        { levelIndex: 1, links: [{ id: "t-k1" }] },
      ],
    }]);
    expect(row.publication).toEqual({ state: "published", editedAfterPublish: false, poolDrift: false });
  });

  it("answers what this person may do with each test, whatever the right comes from", async () => {
    await insert(testFolders, [
      { id: "root", name: "Своя", ownerId: "expert" }, { id: "nested", name: "Вложенная", parentId: "root" },
      { id: "shared", name: "Общая" },
    ]);
    await insert(testFolderAccessGrants, { id: randomUUID(), folderId: "shared", userId: "expert", accessLevel: "assign" });
    for (const [id, over] of Object.entries({
      own: { ownerId: "expert" }, edit: {}, assign: {}, review: {}, both: {}, below: { folderId: "nested" },
      folder: { folderId: "shared" }, foreign: {},
    })) await addTest(id, over);
    for (const [testId, accessLevel] of [["edit", "edit"], ["assign", "assign"], ["review", "review"], ["both", "assign"], ["both", "review"]]) {
      await insert(testAccessGrants, { id: randomUUID(), testId, userId: "expert", accessLevel });
    }
    const { rows } = await list("expert");
    const rights = Object.fromEntries(rows.map((r) => [
      r.id, ["canEdit", "canAssign", "canReview", "canDelete"].filter((right) => r[right]).join(" "),
    ]));
    expect(rights).toEqual({
      own: "canEdit canAssign canReview canDelete",
      edit: "canEdit canAssign canReview",
      assign: "canAssign",
      review: "canReview",
      both: "canAssign canReview",
      below: "canEdit canAssign canReview canDelete",
      folder: "canAssign",
    });
  });
});

describe("«Мои тесты» on the home page", () => {
  it("reads one test and six in the same number of queries", async () => {
    const count = async () => {
      const spy = vi.spyOn(h.current!.client, "query");
      const { items } = await buildMyTests("owner", ["author"]);
      const queries = spy.mock.calls.length;
      spy.mockRestore();
      return { items, queries };
    };
    await addTest("t-0");
    const one = await count();
    for (let i = 1; i < 6; i += 1) await addTest(`t-${i}`);
    const six = await count();
    expect(six.items).toHaveLength(6);
    expect(six.items[0]).toMatchObject({ topicCount: 2, questionCount: 3, status: "published", flags: [] });
    expect(six.queries).toBe(one.queries);
  });
});
