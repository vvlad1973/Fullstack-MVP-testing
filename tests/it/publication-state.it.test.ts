/**
 * @module tests/it/publication-state.it.test
 *
 * FIX-012 on the real schema: which edits after a publication mark the test as changed.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  contentPages, questions, resultVariables, scales, testSections, testSnapshots, tests, topics, users,
} from "@shared/schema";
import { createHarness, type Harness } from "./db-harness";

const h = vi.hoisted(() => ({ current: undefined as Harness | undefined }));
vi.mock("../../server/db", () => ({
  get db() { return h.current!.db; },
  runInTransaction: (work: () => Promise<unknown>) => work(),
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { storage } from "../../server/storage";
// eslint-disable-next-line import/first
import { publishTest } from "../../server/services/test-publish";
// eslint-disable-next-line import/first
import { getPublicationState } from "../../server/services/test-snapshot";
// eslint-disable-next-line import/first
import { publicationStates } from "../../server/services/publication-digest";

let userId: string;
let topicId: string;
let testId: string;
let questionId: string;
let pageId: string;
let scaleId: string;

beforeAll(async () => { h.current = await createHarness(); });
afterAll(async () => { await h.current!.close(); });

async function addSectionRow(values: { testId: string; topicId: string; drawCount: number }): Promise<void> {
  await h.current!.db.insert(testSections).values({ id: randomUUID(), ...values } as never);
}

async function addQuestion(prompt: string): Promise<string> {
  const created = await storage.createQuestion({
    topicId, type: "single", prompt, dataJson: { options: ["a", "b"] }, correctJson: { correctIndex: 0 },
    contentHash: `hash-${prompt}`,
  } as never);
  return created.id;
}

beforeEach(async () => {
  await h.current!.reset();
  const { db } = h.current!;
  userId = randomUUID();
  topicId = randomUUID();
  testId = randomUUID();
  await db.insert(users).values({ id: userId, email: "a@b.c", passwordHash: "x", name: "Автор" } as never);
  await db.insert(topics).values({ id: topicId, name: "Тема", nameNormalized: "тема" } as never);
  await db.insert(tests).values({
    id: testId, title: "Тест", overallPassRuleJson: { type: "percent", value: 70 }, createdBy: userId, version: 1,
  } as never);
  await addSectionRow({ testId, topicId, drawCount: 1 });
  questionId = await addQuestion("Первый");
  await addQuestion("Второй");
  [{ id: pageId }] = await db.insert(contentPages).values({
    testId, position: "before", type: "info", kind: "info", valuesJson: { values: { title: "Введение" } },
  } as never).returning({ id: contentPages.id });
  [{ id: scaleId }] = await db.insert(scales).values({ testId, key: "logic", label: "Логика", type: "number" } as never)
    .returning({ id: scales.id });
  await storage.upsertQuestionMeasurements(testId, questionId, [
    { testId, questionId, scaleId, sourceType: "question", valueJson: 2 },
  ] as never);
  await db.insert(resultVariables).values({ testId, name: "total", label: "Итог", type: "number", formula: "1" } as never);
  expect(await publishTest(testId, userId)).toMatchObject({ ok: true });
});

const state = async () => (await getPublicationState(testId)).state;

describe("состояние публикации", () => {
  it("сразу после публикации — «опубликован», и повторная публикация это не меняет", async () => {
    expect(await state()).toBe("published");
    await publishTest(testId, userId);
    expect(await state()).toBe("published");
  });

  it("сохранение страницы, шкалы и вклада без изменений ничего не отмечает", async () => {
    const page = (await storage.getContentPage(pageId))!;
    await storage.updateContentPage(pageId, { valuesJson: page.valuesJson, sortOrder: page.sortOrder } as never);
    const [scale] = await storage.getScales(testId);
    await storage.updateScale(scaleId, { label: scale.label, configJson: scale.configJson });
    await storage.upsertQuestionMeasurements(testId, questionId, [
      { testId, questionId, scaleId, sourceType: "question", valueJson: 2 },
    ] as never);
    expect(await state()).toBe("published");
  });

  const edits: Array<[string, () => Promise<unknown>]> = [
    ["текст страницы", () => storage.updateContentPage(pageId, { valuesJson: { values: { title: "Начало" } } } as never)],
    ["порядок страниц", () => storage.reorderContentPages([{ id: pageId, sortOrder: 5 }])],
    ["шкала", () => storage.updateScale(scaleId, { label: "Анализ" })],
    ["вклад вопроса", () => storage.upsertQuestionMeasurements(testId, questionId, [
      { testId, questionId, scaleId, sourceType: "question", valueJson: 3 },
    ] as never)],
    ["показатель", async () => {
      const [row] = await storage.getResultVariables(testId);
      await storage.updateResultVariable(row.id, { formula: "2" });
    }],
  ];
  it.each(edits)("правка после публикации отмечает тест изменённым: %s", async (_name, edit) => {
    await edit();
    expect(await getPublicationState(testId)).toEqual({
      state: "published_with_changes", editedAfterPublish: true, poolDrift: false,
    });
    await publishTest(testId, userId);
    expect(await state()).toBe("published");
  });

  it("новый вопрос в теме — расхождение пула", async () => {
    await addQuestion("Третий");
    expect(await getPublicationState(testId)).toEqual({
      state: "published_with_changes", editedAfterPublish: false, poolDrift: true,
    });
  });

  it("исключённый из выдачи вопрос сам по себе не делает тест изменённым", async () => {
    await storage.setQuestionDelivery(testId, questionId, true);
    expect(await state()).toBe("published_with_changes");
    await publishTest(testId, userId);
    expect(await state()).toBe("published");
  });
});

describe("версия без отпечатка", () => {
  const snapshot = async () =>
    (await h.current!.db.select().from(testSnapshots).where(eq(testSnapshots.testId, testId)))[0];

  it("получает версию и пулы из содержимого при первом чтении, части остаются неизвестны", async () => {
    const written = (await snapshot()).digestJson as { pools: unknown };
    await h.current!.db.update(testSnapshots).set({ digestJson: null }).where(eq(testSnapshots.testId, testId));

    await storage.updateContentPage(pageId, { valuesJson: { values: { title: "Начало" } } } as never);
    expect(await state()).toBe("published");
    expect((await snapshot()).digestJson).toEqual({ v: 1, testVersion: 1, pools: written.pools, parts: null });

    await h.current!.db.delete(questions).where(eq(questions.id, questionId));
    expect((await getPublicationState(testId)).poolDrift).toBe(true);
  });
});

describe("много тестов сразу", () => {
  it("число запросов не зависит от числа тестов", async () => {
    const more = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of more) {
      await h.current!.db.insert(tests).values({
        id, title: id, overallPassRuleJson: { type: "percent", value: 70 }, createdBy: userId, version: 1,
      } as never);
      await addSectionRow({ testId: id, topicId, drawCount: 1 });
      await publishTest(id, userId);
    }
    const all = await storage.getTests();
    const spy = vi.spyOn(h.current!.client, "query");
    await publicationStates(all.filter((t) => t.id === testId));
    const forOne = spy.mock.calls.length;
    spy.mockClear();
    const states = await publicationStates(all);
    expect(forOne).toBeGreaterThan(0);
    expect(spy.mock.calls.length).toBe(forOne);
    spy.mockRestore();
    expect([...states.values()].map((s) => s.state)).toEqual(all.map(() => "published"));
  });
});
