/**
 * @module tests/it/workbook-import-atomic.it.test
 * @description FIX-028: an import from a workbook is written whole or not at all, and a row the database refuses
 * does not take the following rows with it. Runs the real routes over the real schema.
 *
 * `server/db` is NOT mocked: the request runs inside `transactionContext`, so the real `db` and the real
 * `runInTransaction` work on the harness database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import express from "express";
import session from "express-session";
import request from "supertest";
import { sql } from "drizzle-orm";
import { userRoles, users } from "@shared/schema";
import { db, transactionContext } from "../../server/db";
import questionsRouter from "../../server/routes/questions";
import testsWorkbookRouter from "../../server/routes/tests-workbook";
import workbookRouter from "../../server/routes/workbook";
import { storage } from "../../server/storage";
import { addAoaSheet, workbookToBuffer } from "../../server/utils/excel";
import { createHarness, type Harness } from "./db-harness";

const AUTHOR = "author-1";
/** Beyond the `integer` column: the row passes every check of the importer and is refused by the database. */
const TOO_BIG = 99999999999;

let h: Harness;
const app = express();
app.use(express.json());
app.use(session({ secret: "it", resave: false, saveUninitialized: true }));
app.use((req, _res, next) => {
  req.session.userId = AUTHOR;
  transactionContext.run(h.db, next);
});
app.use("/api/workbook", workbookRouter);
app.use("/api/tests", testsWorkbookRouter);
app.use("/api", questionsRouter);
app.use("/api/questions", questionsRouter);

type QuestionRow = { topic: string; text: string; index?: number };

/** A book with «Вопросы» and, unless told otherwise, one scale. */
async function book(rows: QuestionRow[], withScale = true): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  addAoaSheet(wb, "Вопросы", [
    ["Тема", "Тип вопроса", "Текст вопроса", "Индекс в теме", "Тексты вариантов ответа", "Номера правильных ответов"],
    ...rows.map((r) => [r.topic, "multiple_choice", r.text, r.index ?? 1, "Да # Нет", "1"]),
  ]);
  if (withScale) addAoaSheet(wb, "Шкалы", [["Ключ", "Название", "Тип"], ["goal", "Цель", "number"]]);
  return workbookToBuffer(wb);
}

const post = (url: string, file: Buffer, fields: Record<string, string> = {}) =>
  request(app).post(url).field(fields).attach("file", file, "book.xlsx");

const count = async (table: string) =>
  Number((await h.client.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

const texts = async () =>
  (await h.client.query<{ prompt: string }>("SELECT prompt FROM questions ORDER BY prompt")).rows.map((r) => r.prompt);

beforeAll(async () => { h = await createHarness(); });
afterAll(async () => { await h.close(); });
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => {
  await h.reset();
  await h.db.insert(users).values({
    id: AUTHOR, email: "a@x.y", passwordHash: "x", name: "Автор", gdprConsent: true, mustChangePassword: false,
  } as never);
  await h.db.insert(userRoles).values({ id: "r1", userId: AUTHOR, role: "administrator" } as never);
});

const GOOD: QuestionRow[] = [{ topic: "Тема А", text: "Первый" }, { topic: "Тема Б", text: "Второй" }];

describe("import into a new test", () => {
  it("writes the test with everything the book holds", async () => {
    const res = await post("/api/workbook/import-new", await book(GOOD), { newTestTitle: "Из книги" });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ errors: [], questions: { created: 2 }, scales: { created: 1 } });
    expect([await count("tests"), await count("topics"), await count("questions"), await count("scales")])
      .toEqual([1, 2, 2, 1]);
  });

  it("a failure after the test was created leaves neither the test nor questions nor topics", async () => {
    vi.spyOn(storage, "createScale").mockRejectedValue(new Error("connection lost"));

    const res = await post("/api/workbook/import-new", await book(GOOD), { newTestTitle: "Из книги" });

    expect(res.status).toBe(500);
    expect([await count("tests"), await count("topics"), await count("questions")]).toEqual([0, 0, 0]);
  });
});

describe("import into an existing test", () => {
  beforeEach(async () => {
    await h.client.exec("INSERT INTO tests (id, title, overall_pass_rule_json) VALUES ('t1', 'Тест', '{}');");
  });

  it("a failure leaves the bank and the test as they were", async () => {
    vi.spyOn(storage, "createScale").mockRejectedValue(new Error("connection lost"));

    const res = await post("/api/tests/t1/workbook/import", await book(GOOD));

    expect(res.status).toBe(500);
    expect([await count("topics"), await count("questions")]).toEqual([0, 0]);
  });

  it("a row refused by the database is reported, the rows after it are written", async () => {
    const res = await post("/api/tests/t1/workbook/import", await book([
      { topic: "Тема А", text: "Первый" },
      { topic: "Новая", text: "Негодный", index: TOO_BIG },
      { topic: "Новая", text: "Третий" },
    ]));

    expect(res.status).toBe(200);
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0]).toMatch(/Строка 3/);
    expect(res.body.questions.created).toBe(2);
    expect(await texts()).toEqual(["Первый", "Третий"]);
    expect([await count("topics"), await count("scales")]).toEqual([2, 1]);
  });

  it("a topic created for a refused row alone is not left behind empty", async () => {
    await post("/api/tests/t1/workbook/import", await book([
      { topic: "Новая", text: "Негодный", index: TOO_BIG },
      { topic: "Тема А", text: "Первый" },
    ]));

    expect((await h.client.query("SELECT name FROM topics")).rows).toEqual([{ name: "Тема А" }]);
  });

  it("a failed index of files does not cost the import", async () => {
    vi.spyOn(storage, "replaceMediaUsages").mockImplementation(async () => {
      await db.execute(sql`SELECT 1 / 0`);
    });

    const res = await post("/api/tests/t1/workbook/import", await book(GOOD));

    expect(res.status).toBe(200);
    expect(res.body.errors).toEqual([]);
    expect(await texts()).toEqual(["Второй", "Первый"]);
    expect(await count("scales")).toBe(1);
  });

  it("the preview writes nothing", async () => {
    const res = await post("/api/tests/t1/workbook/import?dryRun=true", await book(GOOD));

    expect(res.body).toMatchObject({ dryRun: true, questions: { created: 2 } });
    expect([await count("topics"), await count("questions")]).toEqual([0, 0]);
  });
});

describe("import of questions alone", () => {
  it("a failure outside a row leaves nothing; a refused row does not stop the others", async () => {
    const rows = await book([{ topic: "Новая", text: "Негодный", index: TOO_BIG }, ...GOOD], false);
    const res = await post("/api/questions/import", rows);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ created: 2, errors: [expect.stringMatching(/Строка 2/)] });
    expect(await texts()).toEqual(["Второй", "Первый"]);
  });
});
