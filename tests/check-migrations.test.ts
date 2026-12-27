/**
 * @module tests/check-migrations
 * @description Стартовая проверка схемы dev-БД (`scripts/db/check-migrations`).
 *
 * Она решает две вещи, и обе — молча идти нельзя: ЧТО ещё не применено (сверка журнала
 * с базой по хешу файла) и МОЖНО ЛИ применить это без человека. Второе важно потому, что
 * dev-БД одна на все рабочие копии: `ADD COLUMN` со значением по умолчанию соседняя сессия
 * не заметит, а `DROP COLUMN` сломает её мгновенно.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { describeError, isMissingLedgerError } from "../scripts/db/check-migrations";
import { classifyMigration, migrationsAfter, migrationsMissingFrom, pendingFromJournal } from "../scripts/db/pending-migrations";

describe("разбор миграции", () => {
  it("добавление колонки применимо без человека", () => {
    const r = classifyMigration(`ALTER TABLE "tests" ADD COLUMN "lms_attempt_result" text DEFAULT 'best' NOT NULL;`);
    expect(r.destructive).toBe(false);
    expect(r.reasons).toEqual([]);
  });

  it("создание таблицы применимо без человека", () => {
    expect(classifyMigration(`CREATE TABLE "scales" ("id" uuid PRIMARY KEY);`).destructive).toBe(false);
  });

  it("снятие колонки требует решения человека", () => {
    const r = classifyMigration(`ALTER TABLE "questions" DROP COLUMN "points";`);
    expect(r.destructive).toBe(true);
    expect(r.reasons).toContain("DROP COLUMN");
  });

  it("переименование требует решения человека", () => {
    expect(classifyMigration(`ALTER TABLE "tests" RENAME COLUMN "a" TO "b";`).reasons).toContain("RENAME");
  });

  it("смена типа колонки требует решения человека", () => {
    expect(classifyMigration(`ALTER TABLE "tests" ALTER COLUMN "points" SET DATA TYPE numeric;`).destructive).toBe(true);
  });

  // Прежний код о такой колонке не знает и строку без неё вставить не сможет.
  it("обязательная колонка без значения по умолчанию требует решения человека", () => {
    expect(classifyMigration(`ALTER TABLE "tests" ADD COLUMN "owner" uuid NOT NULL;`).reasons).toEqual(["ADD NOT NULL COLUMN"]);
    expect(classifyMigration(`ALTER TABLE "tests" ADD COLUMN "a" text;\nALTER TABLE "tests" ADD COLUMN "n" int DEFAULT 1 NOT NULL;`))
      .toEqual({ destructive: false, reasons: [] });
    expect(classifyMigration(`ALTER TABLE "tests" ADD COLUMN "n" int NOT NULL DEFAULT 1;`).destructive).toBe(false);
    expect(classifyMigration(`ALTER TABLE "tests" ALTER COLUMN "name" SET NOT NULL;`).reasons).toEqual(["SET NOT NULL"]);
  });

  it("в одной миграции видны все опасные операции сразу", () => {
    const r = classifyMigration(`DROP TABLE "topic_courses";\nALTER TABLE "t" DROP COLUMN "x";`);
    expect(r.reasons).toEqual(expect.arrayContaining(["DROP TABLE", "DROP COLUMN"]));
  });
});

/** Каталог `drizzle/` с журналом и файлами — как его пишет drizzle-kit. */
function makeRepo(files: Array<{ tag: string; sql: string }>): string {
  const root = mkdtempSync(path.join(tmpdir(), "mig-"));
  mkdirSync(path.join(root, "drizzle", "meta"), { recursive: true });
  const entries = files.map((f, i) => ({ idx: i, version: "7", when: 1000 + i, tag: f.tag, breakpoints: true }));
  writeFileSync(path.join(root, "drizzle", "meta", "_journal.json"), JSON.stringify({ version: "7", dialect: "postgresql", entries }));
  for (const f of files) writeFileSync(path.join(root, "drizzle", `${f.tag}.sql`), f.sql);
  return root;
}

const hashOf = (sql: string) => createHash("sha256").update(sql).digest("hex");

describe("что осталось применить", () => {
  const added = `ALTER TABLE "tests" ADD COLUMN "a" text;`;
  const dropped = `ALTER TABLE "tests" DROP COLUMN "b";`;

  it("применённое по хешу не попадает в список", () => {
    const root = makeRepo([{ tag: "0001_a", sql: added }, { tag: "0002_b", sql: dropped }]);
    const pending = pendingFromJournal(new Set([hashOf(added)]), root);
    expect(pending.map((p) => p.tag)).toEqual(["0002_b"]);
  });

  it("пустой журнал базы означает «не применено ничего»", () => {
    const root = makeRepo([{ tag: "0001_a", sql: added }]);
    expect(pendingFromJournal(new Set(), root)).toHaveLength(1);
  });

  it("применённое с другим текстом узнаётся по времени из журнала", () => {
    // Миграцию накатили на dev до финальной правки текста: хеш в строке журнала другой, но
    // её `created_at` равен `when` из журнала — мигратор считает её применённой, и проверка
    // обязана думать так же, иначе требует повторить уже сделанное (0037/0038, 2026-10-01).
    const root = makeRepo([{ tag: "0001_a", sql: added }, { tag: "0002_b", sql: dropped }]);
    expect(pendingFromJournal(new Set(["старый-хеш"]), root, new Set([1000]))
      .map((p) => p.tag)).toEqual(["0002_b"]);
  });

  it("строка журнала с чужим временем миграцию не закрывает", () => {
    const root = makeRepo([{ tag: "0001_a", sql: dropped }]);
    expect(pendingFromJournal(new Set(), root, new Set([999, 1001]))).toHaveLength(1);
  });

  it("всё применено — список пуст", () => {
    const root = makeRepo([{ tag: "0001_a", sql: added }]);
    expect(pendingFromJournal(new Set([hashOf(added)]), root)).toEqual([]);
  });

  it("опасность определяется по каждой миграции отдельно", () => {
    const root = makeRepo([{ tag: "0001_a", sql: added }, { tag: "0002_b", sql: dropped }]);
    const pending = pendingFromJournal(new Set(), root);
    expect(pending.map((p) => p.destructive)).toEqual([false, true]);
  });

  it("репозиторий без журнала проверку не роняет", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mig-empty-"));
    expect(pendingFromJournal(new Set(), root)).toEqual([]);
  });
});

describe("чего нет в журнале другой версии", () => {
  const files = [
    { tag: "0001_a", sql: `ALTER TABLE "tests" ADD COLUMN "a" text;` },
    { tag: "0002_b", sql: `ALTER TABLE "tests" DROP COLUMN "b";` },
    { tag: "0003_c", sql: `CREATE TABLE "c" ("id" uuid);` },
  ];
  /** Журнал прежней версии: первые `count` миграций. */
  const journalOf = (root: string, count: number) => {
    const journal = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8"));
    return JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) });
  };

  it("названы лишние миграции, каждая со своей пометкой", () => {
    const root = makeRepo(files);
    expect(migrationsMissingFrom(journalOf(root, 1), root)).toEqual([
      { tag: "0002_b", destructive: true, reasons: ["DROP COLUMN"] },
      { tag: "0003_c", destructive: false, reasons: [] },
    ]);
    expect(migrationsMissingFrom(journalOf(root, 3), root)).toEqual([]);
  });

  it("журнал, который не читается, — ошибка, а не «лишнего нет»", () => {
    const root = makeRepo(files);
    expect(() => migrationsMissingFrom("", root)).toThrow();
    expect(() => migrationsMissingFrom("{}", root)).toThrow();
  });

  it("миграция без файла считается необратимой: сказать о ней нечего", () => {
    const root = makeRepo(files);
    rmSync(path.join(root, "drizzle", "0003_c.sql"));
    expect(migrationsMissingFrom(journalOf(root, 2), root)).toEqual([
      { tag: "0003_c", destructive: true, reasons: ["no SQL file"] },
    ]);
  });

  it("неприменённые — те, что новее последней применённой: так же решает мигратор", () => {
    const root = makeRepo(files);
    expect(migrationsAfter(1000, root).map((p) => p.tag)).toEqual(["0002_b", "0003_c"]);
    expect(migrationsAfter(0, root)).toHaveLength(3);
    expect(migrationsAfter(1002, root)).toEqual([]);
  });

  it("команда выкатки печатает список и не требует базы", () => {
    const root = makeRepo(files);
    const old = path.join(root, "old.json");
    writeFileSync(old, journalOf(root, 1));
    const run = (...args: string[]) => execFileSync(
      process.execPath,
      ["--import", pathToFileURL(createRequire(path.resolve("package.json")).resolve("tsx")).href, path.resolve("scripts/db/migrate.ts"), ...args],
      { cwd: root, encoding: "utf8", env: { ...process.env, DATABASE_URL: "", TSX_TSCONFIG_PATH: path.resolve("tsconfig.json") }, stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(run("--compare", old)).toBe("destructive\t0002_b\tDROP COLUMN\nadditive\t0003_c\t\n");
    expect(run("--pending-after", "1001")).toBe("additive\t0003_c\t\n");
    expect(run("--pending-after", "1002")).toBe("");
    expect(() => run("--compare", path.join(root, "нет.json"))).toThrow();
  }, 30_000);
});

/**
 * Недоступная база и база без журнала — РАЗНЫЕ вещи, и путать их дорого: пока обе
 * читались как «применено ничего», остановленный контейнер печатал список из всех
 * миграций разом, включая снятие колонок, и предлагал применить их руками. Ответом
 * на такой совет была бы порча схемы, а настоящей причиной — потушенный docker.
 */
describe("почему журнал недоступен", () => {
  it("отсутствующая таблица журнала — это «журнала ещё нет»", () => {
    expect(isMissingLedgerError(Object.assign(new Error("relation does not exist"), { code: "42P01" }))).toBe(true);
  });

  it("код ищется и во вложенной причине, как его прячет драйвер", () => {
    const cause = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    expect(isMissingLedgerError(new Error("Failed query", { cause }))).toBe(true);
  });

  it("отказ в соединении журналом не является", () => {
    expect(isMissingLedgerError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))).toBe(false);
  });

  it("ошибка без кода журналом не является", () => {
    expect(isMissingLedgerError(new Error("boom"))).toBe(false);
  });

  it("рассказ об ошибке достаёт настоящую причину из-под обёртки drizzle", () => {
    const cause = new Error("connect ECONNREFUSED 127.0.0.1:55432");
    const text = describeError(new Error("Failed query: SELECT hash FROM ...", { cause }));
    expect(text).toContain("Failed query");
    expect(text).toContain("ECONNREFUSED");
  });

  // Так недоступность базы и выглядит на самом деле: AggregateError без текста, весь
  // смысл — в коде. Пока уровень без сообщения пропускался, строка обрывалась на
  // «Failed query» — то есть до причины.
  it("причина без текста представлена своим кодом", () => {
    const cause = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
    const text = describeError(new Error("Failed query: SELECT hash FROM ...", { cause }));
    expect(text).toContain("ECONNREFUSED");
  });
});
