/**
 * @module tests/it/attempt-write-guard.it.test
 * @description The two writes an attempt's life depends on, proven on a real schema.
 *
 * `updateOpenAttempt` writes only while the attempt is open: a repeated finish, a late answer
 * or a lost save must not touch a result the learner has already been given. `replaceOpenAttempt`
 * drops the learner's abandoned run and opens the next one in ONE transaction: a failed insert
 * must leave the abandoned run, with its progress, where it was. `saveAttemptStep` writes only what
 * was computed from the attempt as it is NOW: of two requests that read the same attempt the second
 * one is refused and has to read it again.
 *
 * And the rule itself, kept by the database (FIX-008): a learner has at most one open attempt of
 * a test. Its migration removes the duplicates an older version could leave behind.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { createHarness, type Harness } from "./db-harness";
import { attempts, tests, users } from "@shared/schema";

const h = vi.hoisted(() => ({ current: null as Harness | null }));
vi.mock("../../server/db", () => ({
  get db() {
    if (!h.current) throw new Error("harness not initialized");
    return h.current.db;
  },
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { DatabaseStorage } from "../../server/storage";

const STARTED = new Date("2026-12-01T10:00:00Z");
const FINISHED = new Date("2026-12-01T10:30:00Z");

let storage: DatabaseStorage;
let userId: string;
let testId: string;

beforeAll(async () => {
  h.current = await createHarness();
  storage = new DatabaseStorage();
});
afterAll(async () => {
  await h.current!.close();
});
beforeEach(async () => {
  await h.current!.reset();
  userId = await addUser("a@b.c");
  testId = await addTest();
});

async function addUser(email: string): Promise<string> {
  const id = randomUUID();
  await h.current!.db.insert(users).values({ id, email, passwordHash: "x", name: "Морозова Анна" } as never);
  return id;
}

async function addTest(): Promise<string> {
  const id = randomUUID();
  await h.current!.db.insert(tests).values({
    id, title: "Тест", overallPassRuleJson: { type: "percent", value: 70 }, createdBy: userId,
  } as never);
  return id;
}

function attemptRow(over: Record<string, unknown> = {}) {
  return {
    userId, testId, testVersion: 1, variantJson: { sections: [] },
    answersJson: null, resultJson: null, startedAt: STARTED, finishedAt: null,
    ...over,
  } as never;
}

async function openIds(): Promise<string[]> {
  const rows = await h.current!.db.select().from(attempts).where(eq(attempts.testId, testId));
  return rows.filter((row) => row.finishedAt === null).map((row) => row.id);
}

describe("updateOpenAttempt — a finished attempt never changes", () => {
  it("writes the progress of an open attempt", async () => {
    const { id } = await storage.createAttempt(attemptRow());
    const updated = await storage.updateOpenAttempt(id, { answersJson: { q1: 0 } });
    expect(updated?.answersJson).toEqual({ q1: 0 });
  });

  it("refuses a finished attempt and leaves the row as it was", async () => {
    const { id } = await storage.createAttempt(
      attemptRow({ answersJson: { q1: 0 }, resultJson: { overallPercent: 80 }, finishedAt: FINISHED }),
    );
    const updated = await storage.updateOpenAttempt(id, {
      answersJson: { q1: 3 }, resultJson: { overallPercent: 0 } as never, finishedAt: new Date(),
    });
    expect(updated).toBeUndefined();
    const row = await storage.getAttempt(id);
    expect(row?.answersJson).toEqual({ q1: 0 });
    expect(row?.resultJson).toEqual({ overallPercent: 80 });
    expect(row?.finishedAt?.toISOString()).toBe(FINISHED.toISOString());
  });

  it("of two finishes only the first one is written", async () => {
    const { id } = await storage.createAttempt(attemptRow());
    const writes = await Promise.all([
      storage.updateOpenAttempt(id, { resultJson: { overallPercent: 80 } as never, finishedAt: FINISHED }),
      storage.updateOpenAttempt(id, { resultJson: { overallPercent: 10 } as never, finishedAt: new Date() }),
    ]);
    expect(writes.filter(Boolean)).toHaveLength(1);
    expect((await storage.getAttempt(id))?.resultJson).toEqual(writes.find(Boolean)!.resultJson);
  });

  it("does not reopen a finished attempt with finishedAt: null", async () => {
    const { id } = await storage.createAttempt(attemptRow({ finishedAt: FINISHED }));
    expect(await storage.updateOpenAttempt(id, { finishedAt: null })).toBeUndefined();
    expect((await storage.getAttempt(id))?.finishedAt).not.toBeNull();
  });

  it("answers undefined for an attempt that does not exist, even with nothing to write", async () => {
    expect(await storage.updateOpenAttempt(randomUUID(), { answersJson: {} })).toBeUndefined();
    const { id } = await storage.createAttempt(attemptRow({ finishedAt: FINISHED }));
    expect(await storage.updateOpenAttempt(id, {})).toBeUndefined();
  });
});

describe("saveAttemptStep — a step is written over the attempt it was computed from", () => {
  it("writes at the revision that was read and raises it by one", async () => {
    const read = await storage.createAttempt(attemptRow());
    expect(read.revision).toBe(0);
    const saved = await storage.saveAttemptStep(read, { answersJson: { q1: 0 } });
    expect(saved).toMatchObject({ revision: 1, answersJson: { q1: 0 } });
  });

  it("refuses the second write from the same reading and leaves the row as it was", async () => {
    const read = await storage.createAttempt(attemptRow());
    const writes = await Promise.all([
      storage.saveAttemptStep(read, { answersJson: { q1: 0 } }),
      storage.saveAttemptStep(read, { answersJson: { q2: 1 } }),
    ]);
    expect(writes.filter(Boolean)).toHaveLength(1);
    const row = await storage.getAttempt(read.id);
    expect(row).toMatchObject({ revision: 1, answersJson: writes.find(Boolean)!.answersJson });
  });

  it("is refused after a write made without a revision", async () => {
    const read = await storage.createAttempt(attemptRow());
    expect((await storage.updateOpenAttempt(read.id, { answersJson: { q1: 0 } }))?.revision).toBe(1);
    expect(await storage.saveAttemptStep(read, { answersJson: { q2: 1 } })).toBeUndefined();
    expect((await storage.getAttempt(read.id))?.answersJson).toEqual({ q1: 0 });
  });

  it("does not take the revision from the caller", async () => {
    const read = await storage.createAttempt(attemptRow());
    const saved = await storage.saveAttemptStep(read, { answersJson: {}, revision: 40 });
    expect(saved?.revision).toBe(1);
  });

  it("refuses a finished and a deleted attempt", async () => {
    const finished = await storage.createAttempt(attemptRow({ finishedAt: FINISHED }));
    expect(await storage.saveAttemptStep(finished, { answersJson: { q1: 0 } })).toBeUndefined();
    expect((await storage.getAttempt(finished.id))?.answersJson).toBeNull();
    expect(await storage.saveAttemptStep({ id: randomUUID(), revision: 0 }, { answersJson: {} })).toBeUndefined();
  });
});

describe("replaceOpenAttempt — a start never costs the abandoned run", () => {
  it("drops the learner's open attempt and opens the new one", async () => {
    const old = await storage.createAttempt(attemptRow({ answersJson: { q1: 0 } }));
    const created = await storage.replaceOpenAttempt(attemptRow());
    expect(await storage.getAttempt(old.id)).toBeUndefined();
    expect(await openIds()).toEqual([created.id]);
  });

  it("keeps the abandoned run with its progress when the insert fails", async () => {
    const old = await storage.createAttempt(attemptRow({ answersJson: { q1: 0 } }));
    await expect(storage.replaceOpenAttempt(attemptRow({ variantJson: null }))).rejects.toThrow();
    expect((await storage.getAttempt(old.id))?.answersJson).toEqual({ q1: 0 });
  });

  it("touches neither finished attempts, nor another learner, nor another test", async () => {
    const other = await addUser("c@d.e");
    const otherTest = await addTest();
    const finished = await storage.createAttempt(attemptRow({ finishedAt: FINISHED }));
    const theirs = await storage.createAttempt(attemptRow({ userId: other }));
    const elsewhere = await storage.createAttempt(attemptRow({ testId: otherTest }));
    await storage.replaceOpenAttempt(attemptRow());
    for (const kept of [finished, theirs, elsewhere]) {
      expect(await storage.getAttempt(kept.id)).toBeDefined();
    }
  });

  it("leaves one open attempt after two starts", async () => {
    const started = await Promise.all([
      storage.replaceOpenAttempt(attemptRow()),
      storage.replaceOpenAttempt(attemptRow()),
    ]);
    const open = await openIds();
    expect(open).toHaveLength(1);
    expect(started.map((a) => a.id)).toContain(open[0]);
  });
});

describe("one open attempt per learner and test", () => {
  it("the database refuses the second open attempt of the same test", async () => {
    await storage.createAttempt(attemptRow());
    await expect(storage.createAttempt(attemptRow())).rejects.toMatchObject({ cause: { code: "23505" } });
    expect(await openIds()).toHaveLength(1);
  });

  it("finished attempts are not counted: any number of them beside the open one", async () => {
    for (let i = 0; i < 3; i++) await storage.createAttempt(attemptRow({ finishedAt: FINISHED }));
    await storage.createAttempt(attemptRow());
    expect(await openIds()).toHaveLength(1);
  });
});

describe("0083_one_open_attempt on a database with duplicates", () => {
  const MIGRATION = readFileSync(path.resolve("drizzle/0083_one_open_attempt.sql"), "utf8");
  const migrate = async () => {
    for (const statement of MIGRATION.split("--> statement-breakpoint")) await h.current!.db.execute(sql.raw(statement));
  };
  const at = (minutes: number) => new Date(STARTED.getTime() + minutes * 60_000);
  /** Written past the repository: it would fill in `lastActivityAt`, absent from old rows. */
  const insert = async (id: string, over: Record<string, unknown> = {}) => {
    await h.current!.db.insert(attempts).values({ ...(attemptRow(over) as object), id } as never);
    return id;
  };

  it("keeps the open attempt used last and touches nothing else", async () => {
    await h.current!.db.execute(sql`DROP INDEX attempts_open_idx`);
    const other = await addUser("c@d.e");
    // The one started last is not the one used last; a row without the activity counts by its start.
    await insert("a-old", { startedAt: at(0), lastActivityAt: at(50) });
    await insert("a-late-start", { startedAt: at(40), lastActivityAt: at(40) });
    await insert("a-no-activity", { startedAt: at(45), lastActivityAt: null });
    const finished = [
      await insert("a-finished-1", { finishedAt: FINISHED, lastActivityAt: at(99) }),
      await insert("a-finished-2", { finishedAt: FINISHED }),
    ];
    // Another learner: two rows used at the same moment, and the greater id stays.
    await insert("b-1", { userId: other });
    await insert("b-2", { userId: other });

    await migrate();

    const left = (await h.current!.db.select().from(attempts)).map((row) => row.id).sort();
    expect(left).toEqual(["a-old", "b-2", ...finished].sort());
    await expect(storage.createAttempt(attemptRow())).rejects.toThrow();
  });
});
