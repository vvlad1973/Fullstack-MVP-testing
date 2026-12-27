/**
 * @module tests/it/test-publication.it.test
 * @description The life of a test between the editor and the learner, proven on a real schema.
 *
 * Saving: the version is compared by the write itself, so of two saves made from the same state
 * the second is refused and leaves nothing behind. The status belongs to its own actions — a save,
 * a creation or an imported book never publishes a test, takes it off or returns it from the archive.
 *
 * Publishing: a page the template requires a text on must have it before the test reaches anybody.
 * What is checked is the very content that is written, not the test as it was a moment before.
 * The version, the status, the annulled attempts and the record of the SCORM package are one
 * write: a failure anywhere leaves the test as it was. Versions are never deleted — a package
 * built from one of them lives in somebody's LMS for years.
 *
 * The public link: the token, the group and the telemetry package change together, so a failed
 * change leaves the old address working and recording.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { createHarness, type Harness } from "./db-harness";
import {
  adaptiveLevels, attempts, contentPages, questions, scormPackages, templates, testScenarios, testSections, testSnapshots,
  tests, topics, users,
} from "@shared/schema";

const h = vi.hoisted(() => ({
  current: null as Harness | null,
  userId: "",
  generateScormPackage: vi.fn(),
}));
vi.mock("../../server/db", () => ({
  get db() {
    if (!h.current) throw new Error("harness not initialized");
    return h.current.db;
  },
}));

// Who may publish is not the subject here: every request comes from the author of the test.
vi.mock("../../server/middleware/auth", () => {
  const asAuthor = () => (req: any, _res: unknown, next: () => void) => {
    req.currentUser = { id: h.userId };
    req.effectiveRoles = ["administrator"];
    next();
  };
  return { requirePermission: asAuthor, requireUserContext: asAuthor() };
});
vi.mock("../../server/middleware/test-scope", () => ({
  requireTestScope: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// The archive itself is covered by the SCORM suites; here it is «a build that may fail».
vi.mock("../../server/scorm-exporter", () => ({ generateScormPackage: h.generateScormPackage }));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { DatabaseStorage, storage as sharedStorage } from "../../server/storage";
// eslint-disable-next-line import/first
import { TestSettingsService, VersionConflictError } from "../../server/services/test-settings";
// eslint-disable-next-line import/first
import { publishTest } from "../../server/services/test-publish";
// eslint-disable-next-line import/first
import { buildSnapshotContent, prepareRelease } from "../../server/services/test-snapshot";
// eslint-disable-next-line import/first
import { assessTestPublish, checkPublishContent } from "../../server/services/draw-feasibility";
// eslint-disable-next-line import/first
import { config } from "../../server/config";
// eslint-disable-next-line import/first
import { buildTestJson } from "../../server/scorm/builders/test-json";
// eslint-disable-next-line import/first
import testsRouter from "../../server/routes/tests";
// eslint-disable-next-line import/first
import publicLinkRouter from "../../server/routes/public-link";

let storage: DatabaseStorage;
let service: TestSettingsService;
let userId: string;
let topicA: string;
let topicB: string;

beforeAll(async () => {
  h.current = await createHarness();
  storage = new DatabaseStorage();
  service = new TestSettingsService();
});
afterAll(async () => {
  await h.current!.close();
});
beforeEach(async () => {
  await h.current!.reset();
  userId = randomUUID();
  await h.current!.db.insert(users).values({ id: userId, email: "a@b.c", passwordHash: "x", name: "Морозова Анна" } as never);
  h.userId = userId;
  h.generateScormPackage.mockReset().mockResolvedValue(Buffer.from("PK"));
  topicA = await addTopic("Охрана труда");
  topicB = await addTopic("Пожарная безопасность");
});

async function addTopic(name: string): Promise<string> {
  const id = randomUUID();
  await h.current!.db.insert(topics).values({ id, name, nameNormalized: name.toLowerCase() } as never);
  return id;
}

async function addTest(over: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await h.current!.db.insert(tests).values({
    id, title: "Тест", overallPassRuleJson: { type: "percent", value: 70 }, createdBy: userId, version: 1, ...over,
  } as never);
  return id;
}

/** The built-in template with one page variant whose heading is required. */
async function addTemplate(): Promise<void> {
  await h.current!.db.insert(templates).values({
    id: "default", name: "Стандартный", version: "1.0.0", isBuiltin: true,
    manifest: {
      id: "default",
      contentTemplates: [{
        key: "info.hero", label: "Обложка", kind: "info",
        placeholders: [
          { key: "title", label: "Заголовок", type: "text", required: true },
          { key: "note", label: "Примечание", type: "text" },
        ],
      }],
    },
  } as never);
}

async function addPage(testId: string, values: Record<string, unknown>): Promise<string> {
  const [row] = await h.current!.db.insert(contentPages).values({
    testId, position: "before", type: "info", kind: "info", templateKey: "info.hero", valuesJson: { values },
  } as never).returning({ id: contentPages.id });
  return row.id;
}

async function versions(testId: string): Promise<number[]> {
  const rows = await h.current!.db.select().from(testSnapshots).where(eq(testSnapshots.testId, testId));
  return rows.map((r) => r.version).sort((a, b) => a - b);
}

async function testRow(id: string) {
  const [row] = await h.current!.db.select().from(tests).where(eq(tests.id, id));
  return row;
}

async function sectionTopics(testId: string): Promise<string[]> {
  const rows = await h.current!.db.select().from(testSections).where(eq(testSections.testId, testId));
  return rows.map((r) => r.topicId);
}

describe("два сохранения из одного состояния", () => {
  it("второе отклоняется и ничего не оставляет в базе", async () => {
    const testId = await addTest();
    await service.save(testId, {
      test: { title: "Первый автор" },
      sections: [{ topicId: topicA, drawCount: 1 }],
      expectedVersion: 1,
    });

    const second = service.save(testId, {
      test: { title: "Второй автор" },
      sections: [{ topicId: topicB, drawCount: 1 }],
      expectedVersion: 1,
    });

    await expect(second).rejects.toBeInstanceOf(VersionConflictError);
    await expect(second).rejects.toMatchObject({ currentVersion: 2, expectedVersion: 1 });
    expect(await testRow(testId)).toMatchObject({ title: "Первый автор", version: 2 });
    expect(await sectionTopics(testId)).toEqual([topicA]);
  });

  it("сохранение исчезнувшего теста — «не найден», а не конфликт версий", async () => {
    await expect(service.save(randomUUID(), { test: { title: "X" }, expectedVersion: 1 }))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe("статус теста не меняется сохранением", () => {
  it.each(["published", "archived", "draft"] as const)("тест в состоянии «%s» остаётся в нём", async (status) => {
    const testId = await addTest({ status, published: status === "published" });
    await service.save(testId, { test: { title: "Правка" }, expectedVersion: 1 });
    expect(await testRow(testId)).toMatchObject({ title: "Правка", status, published: status === "published" });
  });

  it("новый тест — всегда черновик", async () => {
    const created = await service.create({ test: { title: "Новый" }, sections: [] });
    expect(await testRow(created.id)).toMatchObject({ status: "draft", published: false });
  });
});

describe("смена статуса сверяет версию в самой записи", () => {
  it("меняет статус, когда версия та же", async () => {
    const testId = await addTest({ version: 4 });
    expect(await storage.patchTestStatus(testId, "archived", 4)).toEqual({ id: testId, status: "archived", version: 4 });
    expect(await testRow(testId)).toMatchObject({ status: "archived", published: false });
  });

  it("отвечает конфликтом и ничего не пишет, когда тест успели изменить", async () => {
    const testId = await addTest({ version: 5, status: "published", published: true });
    expect(await storage.patchTestStatus(testId, "archived", 4)).toEqual({ conflict: 5 });
    expect(await testRow(testId)).toMatchObject({ status: "published", published: true });
  });

  it("нет теста — нет и конфликта", async () => {
    expect(await storage.patchTestStatus(randomUUID(), "draft", 1)).toBeUndefined();
  });
});

describe("обязательные поля страниц проверяются при публикации", () => {
  it("черновик с пустым обязательным полем остаётся черновиком без версии", async () => {
    await addTemplate();
    const testId = await addTest();
    const pageId = await addPage(testId, { title: "  ", note: "Текст" });

    expect(await publishTest(testId, userId)).toEqual({
      ok: false,
      reason: "required_fields",
      violations: [{
        pageId, pageTitle: "Информационная", templateKey: "info.hero", missingFields: [{ key: "title", label: "Заголовок" }],
      }],
    });
    expect(await testRow(testId)).toMatchObject({ status: "draft", published: false });
    expect(await versions(testId)).toEqual([]);
  });

  it("после заполнения публикуется", async () => {
    await addTemplate();
    const testId = await addTest();
    await addPage(testId, { title: "Введение" });

    expect(await publishTest(testId, userId)).toMatchObject({ ok: true });
    expect(await testRow(testId)).toMatchObject({ status: "published", published: true });
    expect(await versions(testId)).toEqual([1]);
  });

  it("опубликованный тест с пустым полем обновляется: участники его уже проходят", async () => {
    await addTemplate();
    const testId = await addTest({ status: "published", published: true });
    await addPage(testId, {});

    expect(await publishTest(testId, userId)).toMatchObject({ ok: true });
    expect(await versions(testId)).toEqual([1]);
  });

  it("шаблон без описания полей ничего не запрещает", async () => {
    const testId = await addTest({ designSettingsJson: { templateId: "gone" } });
    await addPage(testId, {});
    expect(await publishTest(testId, userId)).toMatchObject({ ok: true });
  });
});

/** Makes every new version fail to be written, the way a dropped connection or a full disk would. */
async function breakSnapshotInsert(): Promise<void> {
  await h.current!.client.exec(`
    CREATE OR REPLACE FUNCTION refuse_snapshot() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no space left'; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER refuse_snapshot BEFORE INSERT ON test_snapshots FOR EACH ROW EXECUTE FUNCTION refuse_snapshot();
  `);
}
async function repairSnapshotInsert(): Promise<void> {
  await h.current!.client.exec("DROP TRIGGER IF EXISTS refuse_snapshot ON test_snapshots;");
}

async function addAttempt(testId: string, finishedAt: Date | null = null): Promise<string> {
  const id = randomUUID();
  await h.current!.db.insert(attempts).values({
    id, userId: randomUUID(), testId, testVersion: 1, variantJson: { sections: [] }, startedAt: new Date(), finishedAt,
  } as never);
  return id;
}

async function attemptIds(testId: string): Promise<string[]> {
  return (await h.current!.db.select().from(attempts).where(eq(attempts.testId, testId))).map((r) => r.id).sort();
}

async function packages(testId: string) {
  return h.current!.db.select().from(scormPackages).where(eq(scormPackages.testId, testId));
}

function appWith(router: express.Router) {
  const instance = express();
  instance.use(express.json());
  instance.use((req: any, _res, next) => { req.session = { userId }; next(); });
  instance.use("/api/tests", router);
  return instance;
}
const app = () => appWith(testsRouter);
const linkApp = () => appWith(publicLinkRouter);

describe("публикация — одна операция", () => {
  afterEach(repairSnapshotInsert);

  it("версия не записалась — тест остаётся черновиком", async () => {
    const testId = await addTest();
    await breakSnapshotInsert();

    await expect(publishTest(testId, userId)).rejects.toThrow();
    expect(await testRow(testId)).toMatchObject({ status: "draft", published: false });
    expect(await versions(testId)).toEqual([]);
  });

  it("принудительная перепубликация: версия не записалась — идущие попытки на месте", async () => {
    const testId = await addTest({ status: "published", published: true });
    const open = [await addAttempt(testId), await addAttempt(testId)].sort();
    await breakSnapshotInsert();

    const res = await request(app()).post(`/api/tests/${testId}/republish-force`);
    expect(res.status).toBe(500);
    expect(await attemptIds(testId)).toEqual(open);
  });

  it("принудительная перепубликация удаляет идущие попытки, а завершённые оставляет", async () => {
    const testId = await addTest({ status: "published", published: true });
    await addAttempt(testId);
    await addAttempt(testId);
    const finished = await addAttempt(testId, new Date());

    const res = await request(app()).post(`/api/tests/${testId}/republish-force`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, annulledAttempts: 2 });
    expect(await attemptIds(testId)).toEqual([finished]);
    expect(await versions(testId)).toEqual([1]);
  });

  it("тест сохранили между сборкой и записью версии — не записано ничего", async () => {
    const testId = await addTest();
    const release = (await prepareRelease(testId))!;
    expect(release).toMatchObject({ testId, testVersion: 1, version: 1 });
    expect(release.content.test).toMatchObject({ status: "published", published: true });
    await service.save(testId, { test: { title: "Правка" }, expectedVersion: 1 });

    expect(await storage.commitRelease({ ...release, publishedBy: userId })).toEqual({ ok: false, reason: "changed" });
    expect(await testRow(testId)).toMatchObject({ status: "draft", title: "Правка" });
    expect(await versions(testId)).toEqual([]);
  });

  it("тест удалили между сборкой и записью версии", async () => {
    const testId = await addTest();
    const release = (await prepareRelease(testId))!;
    await h.current!.db.delete(tests).where(eq(tests.id, testId));
    expect(await storage.commitRelease({ ...release, publishedBy: userId })).toEqual({ ok: false, reason: "missing" });
    expect(await versions(testId)).toEqual([]);
  });

  it("тест убрали в архив между сборкой и записью версии — из архива он не возвращается", async () => {
    const testId = await addTest({ status: "published", published: true });
    const release = (await prepareRelease(testId))!;
    await storage.patchTestStatus(testId, "archived");
    expect(await storage.commitRelease({ ...release, publishedBy: userId })).toEqual({ ok: false, reason: "changed" });
    expect(await testRow(testId)).toMatchObject({ status: "archived" });
  });

  it("правка в момент публикации — версия собирается заново и несёт эту правку", async () => {
    const testId = await addTest();
    const commit = sharedStorage.commitRelease.bind(sharedStorage);
    const spy = vi.spyOn(sharedStorage, "commitRelease").mockImplementationOnce(async (input) => {
      await service.save(testId, { test: { title: "Успели до записи" } });
      return commit(input);
    });
    try {
      expect(await publishTest(testId, userId)).toMatchObject({ ok: true });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    const frozen = (await storage.getLatestSnapshot(testId))!.contentJson as { test: { title: string; version: number } };
    expect(frozen.test).toMatchObject({ title: "Успели до записи", version: 2 });
    expect(await versions(testId)).toEqual([1]);
  });

  it("правят без остановки — после трёх сборок отказ 409, тест прежний", async () => {
    const testId = await addTest();
    const commit = sharedStorage.commitRelease.bind(sharedStorage);
    const spy = vi.spyOn(sharedStorage, "commitRelease").mockImplementation(async (input) => {
      await service.save(testId, { test: { title: "Ещё правка" } });
      return commit(input);
    });
    try {
      const res = await request(app()).patch(`/api/tests/${testId}/status`).send({ status: "published" });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "publish_changed", message: "Тест изменили во время публикации. Повторите" });
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
    expect(await testRow(testId)).toMatchObject({ status: "draft" });
    expect(await versions(testId)).toEqual([]);
  });

  it("названная версия устарела за время публикации — конфликт версий, а не чужая правка в публикации", async () => {
    const testId = await addTest();
    const commit = sharedStorage.commitRelease.bind(sharedStorage);
    const spy = vi.spyOn(sharedStorage, "commitRelease").mockImplementationOnce(async (input) => {
      await service.save(testId, { test: { title: "Чужая правка" } });
      return commit(input);
    });
    try {
      const res = await request(app()).patch(`/api/tests/${testId}/status`).send({ status: "published", expectedVersion: 1 });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "version_conflict", currentVersion: 2, expectedVersion: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await testRow(testId)).toMatchObject({ status: "draft" });
  });

  it("две публикации разом дают две разные версии", async () => {
    const testId = await addTest();
    const both = await Promise.all([publishTest(testId, userId), publishTest(testId, userId)]);
    expect(both.map((outcome) => outcome?.ok)).toEqual([true, true]);
    expect(await versions(testId)).toEqual([1, 2]);
  });
});

describe("публикуется то, что проверено", () => {
  const addQuestions = async (count: number, over: (i: number) => Record<string, unknown> = () => ({})) => {
    const rows = Array.from({ length: count }, (_, i) => ({
      id: randomUUID(), topicId: topicA, type: "single", prompt: `Вопрос ${i + 1}`,
      dataJson: { options: ["да", "нет"] }, correctJson: { correctIndex: 0 }, ...over(i),
    }));
    await h.current!.db.insert(questions).values(rows as never);
    return rows.map((row) => row.id);
  };
  const addSection = (testId: string, over: Record<string, unknown> = {}) =>
    h.current!.db.insert(testSections).values({ id: randomUUID(), testId, topicId: topicA, drawCount: 5, ...over } as never);

  /** `edit` lands at the last moment: the version is being assembled, its pages and pools are not read yet. */
  async function publishWhile(testId: string, edit: () => Promise<unknown>, build?: () => Promise<null>) {
    const getScales = sharedStorage.getScales.bind(sharedStorage);
    const spy = vi.spyOn(sharedStorage, "getScales").mockImplementationOnce(async (id) => {
      await edit();
      return getScales(id);
    });
    try {
      return await publishTest(testId, userId, { annulInProgress: true, build });
    } finally {
      spy.mockRestore();
    }
  }

  it("обязательное поле очистили при сборке — отказ, и ничего не записано", async () => {
    await addTemplate();
    const testId = await addTest();
    const pageId = await addPage(testId, { title: "Введение" });
    const open = await addAttempt(testId);
    const build = vi.fn(async () => null);

    const outcome = await publishWhile(
      testId, () => storage.updateContentPage(pageId, { valuesJson: { values: { title: "" } } } as never), build,
    );

    expect(outcome).toMatchObject({ ok: false, reason: "required_fields", violations: [{ pageId }] });
    expect(await testRow(testId)).toMatchObject({ status: "draft", version: 1 });
    expect(await versions(testId)).toEqual([]);
    expect(await attemptIds(testId)).toEqual([open]);
    expect(build).not.toHaveBeenCalled();
  });

  it("вопрос удалили при сборке, а выдать надо все пять — отказ, и ничего не записано", async () => {
    const testId = await addTest();
    const [first] = await addQuestions(5);
    await addSection(testId);
    const open = await addAttempt(testId);
    const build = vi.fn(async () => null);

    const outcome = await publishWhile(testId, () => storage.deleteQuestion(first), build);

    expect(outcome).toMatchObject({ ok: false, reason: "infeasible", findings: [{ topicId: topicA, topicName: "Охрана труда" }] });
    expect(await testRow(testId)).toMatchObject({ status: "draft" });
    expect(await versions(testId)).toEqual([]);
    expect(await attemptIds(testId)).toEqual([open]);
    expect(build).not.toHaveBeenCalled();
  });

  it("страницу изменили во время сборки пакета — в версии проверенный текст", async () => {
    await addTemplate();
    const testId = await addTest();
    const pageId = await addPage(testId, { title: "Введение" });

    const outcome = await publishTest(testId, userId, {
      build: async () => {
        await storage.updateContentPage(pageId, { valuesJson: { values: { title: "" } } } as never);
        return null;
      },
    });

    expect(outcome).toMatchObject({ ok: true });
    const frozen = (await storage.getLatestSnapshot(testId))!.contentJson as { contentPages: Array<{ valuesJson: unknown }> };
    expect(frozen.contentPages.map((p) => p.valuesJson)).toEqual([{ values: { title: "Введение" } }]);
  });

  it("опубликованный тест сняли с публикации между сборкой и записью — выпуск собирается заново и проверяется как черновик", async () => {
    await addTemplate();
    const testId = await addTest({ status: "published", published: true });
    await addPage(testId, {});
    const commit = sharedStorage.commitRelease.bind(sharedStorage);
    const spy = vi.spyOn(sharedStorage, "commitRelease").mockImplementationOnce(async (input) => {
      await storage.patchTestStatus(testId, "draft");
      return commit(input);
    });
    try {
      expect(await publishTest(testId, userId)).toMatchObject({ ok: false, reason: "required_fields" });
    } finally {
      spy.mockRestore();
    }
    expect(await testRow(testId)).toMatchObject({ status: "draft", published: false });
    expect(await versions(testId)).toEqual([]);
  });

  describe("проверка собранного состава говорит то же, что проверка теста", () => {
    const router = { mode: "router_by_topics", router: { completionPolicy: "all_required_completed", sectionUnlockRules: {} } };
    const levels = (testId: string, questionsCount: number) => h.current!.db.insert(adaptiveLevels).values(
      [[0, 49], [50, 100]].map(([minDifficulty, maxDifficulty], levelIndex) => ({
        id: randomUUID(), testId, topicId: topicA, levelIndex, levelName: `Уровень ${levelIndex + 1}`,
        minDifficulty, maxDifficulty, questionsCount, passThreshold: 50,
      })) as never,
    );
    /** Each case prepares the test and says whether it can be delivered. */
    const CASES: Array<[string, boolean, () => Promise<string>]> = [
      ["обычный, вопросов хватает", true, async () => {
        const testId = await addTest();
        await addQuestions(5);
        await addSection(testId);
        return testId;
      }],
      ["обычный, один вопрос снят с выдачи", false, async () => {
        const testId = await addTest();
        const [first] = await addQuestions(5);
        await addSection(testId);
        await storage.setQuestionDelivery(testId, first, true);
        return testId;
      }],
      ["адаптивный, уровни набираются", true, async () => {
        const testId = await addTest({ mode: "adaptive" });
        await addQuestions(4, (i) => ({ difficulty: i < 2 ? 10 : 90 }));
        await addSection(testId, { drawAll: true });
        await levels(testId, 2);
        return testId;
      }],
      ["адаптивный, сложность изменена в тесте, и уровень не набирается", false, async () => {
        const testId = await addTest({ mode: "adaptive" });
        const ids = await addQuestions(4, (i) => ({ difficulty: i < 2 ? 10 : 90 }));
        await addSection(testId, { drawAll: true });
        await levels(testId, 2);
        await storage.upsertTestQuestionScoring(testId, ids[0], { difficulty: 80 } as never);
        return testId;
      }],
      ["варианты, вопрос одного из них удалён", false, async () => {
        const testId = await addTest();
        const ids = await addQuestions(4);
        await addSection(testId, {
          formSetJson: { forms: [{ id: "v1", label: "1", questionIds: ids.slice(0, 2) }, { id: "v2", label: "2", questionIds: ids.slice(2) }] },
        });
        await h.current!.db.delete(questions).where(eq(questions.id, ids[3]));
        return testId;
      }],
      ["квоты по подтемам, одна не набирается", false, async () => {
        const testId = await addTest();
        await addQuestions(5, (i) => ({ tags: [i < 4 ? "охрана" : "пожар"] }));
        await addSection(testId, { drawCount: 4, drawBlueprintJson: { strata: [{ tag: "охрана", count: 2 }, { tag: "пожар", count: 2 }] } });
        return testId;
      }],
      ["пункт-сценарий без опубликованного сценария", false, async () => {
        const testId = await addTest({ flowPolicyJson: router });
        await addQuestions(1, () => ({ type: "simulation", dataJson: {}, correctJson: {} }));
        await h.current!.db.insert(testScenarios).values({ id: randomUUID(), testId, topicId: topicA } as never);
        return testId;
      }],
      ["пункт-сценарий в тесте без меню разделов не выдаётся", true, async () => {
        const testId = await addTest();
        await h.current!.db.insert(testScenarios).values({ id: randomUUID(), testId, topicId: topicA } as never);
        return testId;
      }],
    ];

    it.each(CASES)("%s", async (_name, feasible, prepare) => {
      const testId = await prepare();
      const byTest = await assessTestPublish(testId);
      expect(byTest.length === 0).toBe(feasible);
      expect(checkPublishContent((await buildSnapshotContent(testId))!)).toEqual(byTest);
      expect(checkPublishContent((await prepareRelease(testId))!.content)).toEqual(byTest);
    });
  });
});

describe("версии не удаляются", () => {
  it("три публикации без единой попытки — три версии на месте", async () => {
    const testId = await addTest();
    for (let i = 0; i < 3; i += 1) expect(await publishTest(testId, userId)).toMatchObject({ ok: true });

    expect(await versions(testId)).toEqual([1, 2, 3]);
    // Так прохождение пакета, собранного из первой версии, находит её (PRD-56 FR-19a).
    expect(await storage.getSnapshotByVersion(testId, 1)).toBeDefined();
  });

  it("список версий читается без содержимого, новые первыми", async () => {
    const testId = await addTest();
    await publishTest(testId, userId);
    await publishTest(testId, userId);

    const list = await storage.getSnapshotVersions(testId);
    expect(list.map((v) => v.version)).toEqual([2, 1]);
    for (const row of list) {
      expect(Object.keys(row).sort()).toEqual(["id", "publishedAt", "version"]);
      expect(row.publishedAt).toBeInstanceOf(Date);
    }
    expect((await storage.getSnapshotIds()).sort()).toEqual(list.map((v) => v.id).sort());
  });
});

describe("выгрузка SCORM публикует тест, только когда пакет собран", () => {
  const scorm = { ...config.scorm };
  const appUrl = config.server.appUrl;
  let testId: string;

  beforeEach(async () => {
    config.scorm.telemetryBaseUrl = "https://telemetry.example";
    testId = await addTest({ telemetryEnabled: true });
    await h.current!.db.insert(testSections).values({ id: randomUUID(), testId, topicId: topicA, drawCount: 1 } as never);
    await h.current!.db.insert(questions).values({
      id: randomUUID(), topicId: topicA, type: "single", prompt: "Вопрос", dataJson: { options: ["да", "нет"] }, correctJson: { index: 0 },
    } as never);
  });
  afterEach(() => {
    config.scorm.telemetryBaseUrl = scorm.telemetryBaseUrl;
    config.server.appUrl = appUrl;
  });
  const exportScorm = () => request(app()).get(`/api/tests/${testId}/export/scorm`);

  it("адреса телеметрии нет — отказ, тест остаётся черновиком", async () => {
    config.scorm.telemetryBaseUrl = "";
    config.server.appUrl = "";
    const res = await exportScorm();
    expect(res.status).toBe(422);
    expect(res.body.field).toBe("telemetryBaseUrl");
    expect(await testRow(testId)).toMatchObject({ status: "draft" });
    expect(await versions(testId)).toEqual([]);
    expect(await packages(testId)).toEqual([]);
  });

  it("сборка упала — статус, версии и пакеты прежние", async () => {
    h.generateScormPackage.mockRejectedValue(new Error("zip boom"));
    expect((await exportScorm()).status).toBe(500);
    expect(await testRow(testId)).toMatchObject({ status: "draft" });
    expect(await versions(testId)).toEqual([]);
    expect(await packages(testId)).toEqual([]);
  });

  it("удача: в пакете тот же номер версии, что в базе, и ключ записанного пакета", async () => {
    const res = await exportScorm();
    expect(res.status).toBe(200);
    expect(await testRow(testId)).toMatchObject({ status: "published" });
    expect(await versions(testId)).toEqual([1]);
    const [pkg] = await packages(testId);
    expect(h.generateScormPackage).toHaveBeenCalledTimes(1);
    expect(h.generateScormPackage.mock.calls[0][0]).toMatchObject({
      publicationVersion: 1,
      test: { status: "published" },
      telemetry: { enabled: true, packageId: pkg.id, secretKey: pkg.secretKey, apiBaseUrl: "https://telemetry.example" },
    });
  });

  it("пакет из ещё не записанной публикации тот же, что из записанной", async () => {
    await exportScorm();
    const before = h.generateScormPackage.mock.calls[0][0];
    await exportScorm();
    const after = h.generateScormPackage.mock.calls[1][0];
    expect(await versions(testId)).toEqual([1]);
    expect(after.telemetry.packageId).not.toBe(before.telemetry.packageId);
    // Telemetry identifies the package itself; everything else comes from the version.
    expect(JSON.parse(buildTestJson({ ...before, telemetry: null }))).toEqual(JSON.parse(buildTestJson({ ...after, telemetry: null })));
  });

  it("неизменённый опубликованный тест: новой версии нет, сборка упала — нет и записи пакета", async () => {
    await publishTest(testId, userId);
    h.generateScormPackage.mockRejectedValueOnce(new Error("zip boom"));
    expect((await exportScorm()).status).toBe(500);
    expect(await packages(testId)).toEqual([]);

    expect((await exportScorm()).status).toBe(200);
    expect(await versions(testId)).toEqual([1]);
    expect(await packages(testId)).toHaveLength(1);
    expect(h.generateScormPackage.mock.calls[1][0]).toMatchObject({ publicationVersion: 1 });
  });

  it("тест изменили во время сборки — собирается ещё раз и несёт правку", async () => {
    h.generateScormPackage.mockImplementationOnce(async () => {
      await service.save(testId, { test: { title: "Правка во время сборки" } });
      return Buffer.from("PK");
    });
    expect((await exportScorm()).status).toBe(200);
    expect(h.generateScormPackage).toHaveBeenCalledTimes(2);
    expect(h.generateScormPackage.mock.calls[1][0]).toMatchObject({ test: { title: "Правка во время сборки" } });
    expect(await versions(testId)).toEqual([1]);
    expect(await packages(testId)).toHaveLength(1);
  });

  it("изменили и во второй раз — отказ 409, тест не опубликован", async () => {
    h.generateScormPackage.mockImplementation(async () => {
      await service.save(testId, { test: { title: "Правят без остановки" } });
      return Buffer.from("PK");
    });
    const res = await exportScorm();
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "publish_changed", message: "Тест изменили во время выгрузки. Повторите" });
    expect(h.generateScormPackage).toHaveBeenCalledTimes(2);
    expect(await testRow(testId)).toMatchObject({ status: "draft" });
    expect(await packages(testId)).toEqual([]);
  });
});

describe("публичная ссылка меняется целиком", () => {
  let testId: string;
  const pkg = () => ({
    id: randomUUID(), testId, testTitle: "Т", testMode: "standard", secretKey: randomUUID(), apiBaseUrl: "",
    exportedAt: new Date(), createdBy: userId, isActive: true,
  });
  const issue = async () => {
    const scormPackage = pkg();
    const token = randomUUID();
    await storage.replaceTestPublicLink({ testId, token, createdBy: userId, groupId: null, pkg: scormPackage });
    return { token, packageId: scormPackage.id };
  };
  const refuse = async (table: string, event: string) => {
    await h.current!.client.exec(`
      CREATE OR REPLACE FUNCTION refuse_link() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'link boom'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_link BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_link();
    `);
    return () => h.current!.client.exec(`DROP TRIGGER refuse_link ON ${table};`);
  };
  const active = async () => (await packages(testId)).filter((p) => p.isActive).map((p) => p.id);

  beforeEach(async () => {
    testId = await addTest({ status: "published", published: true });
  });

  it.each([
    ["гашение прежнего пакета", "scorm_packages", "UPDATE"],
    ["запись нового пакета", "scorm_packages", "INSERT"],
    ["замена ссылки", "test_public_links", "UPDATE"],
  ])("сбой: %s — прежняя ссылка открывается и пишет прохождения", async (_step, table, event) => {
    const old = await issue();
    const repair = await refuse(table, event);
    try {
      const res = await request(linkApp()).post(`/api/tests/${testId}/public-link`).send({});
      expect(res.status).toBe(500);
    } finally {
      await repair();
    }
    expect(await storage.getTestPublicLinkByToken(old.token)).toMatchObject({ packageId: old.packageId });
    expect(await active()).toEqual([old.packageId]);
    expect(await packages(testId)).toHaveLength(1);
  });

  it("новая ссылка гасит прежнюю: старого адреса нет, пишет один пакет", async () => {
    const old = await issue();
    const res = await request(linkApp()).post(`/api/tests/${testId}/public-link`).send({});
    expect(res.status).toBe(200);
    expect(await storage.getTestPublicLinkByToken(old.token)).toBeUndefined();
    const link = await storage.getTestPublicLink(testId);
    expect(res.body.url).toContain(`/p/${link!.token}`);
    expect(await active()).toEqual([link!.packageId]);
  });

  it("две замены разом оставляют одну рабочую ссылку и один пакет", async () => {
    const issued = await Promise.all([issue(), issue()]);
    const link = await storage.getTestPublicLink(testId);
    expect(issued.map((one) => one.token)).toContain(link!.token);
    expect(await active()).toEqual([link!.packageId]);
  });

  it("отключение убирает ссылку и гасит пакет, а при сбое не делает ничего", async () => {
    const old = await issue();
    const repair = await refuse("scorm_packages", "UPDATE");
    try {
      expect((await request(linkApp()).delete(`/api/tests/${testId}/public-link`)).status).toBe(500);
    } finally {
      await repair();
    }
    expect(await storage.getTestPublicLinkByToken(old.token)).toBeDefined();
    expect(await active()).toEqual([old.packageId]);

    expect((await request(linkApp()).delete(`/api/tests/${testId}/public-link`)).status).toBe(200);
    expect(await storage.getTestPublicLink(testId)).toBeUndefined();
    expect(await active()).toEqual([]);
    // Отключать нечего — тоже успех.
    expect((await request(linkApp()).delete(`/api/tests/${testId}/public-link`)).status).toBe(200);
  });
});
