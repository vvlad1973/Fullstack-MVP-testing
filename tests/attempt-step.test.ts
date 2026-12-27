/**
 * @module tests/attempt-step.test
 * @description One step of an attempt: read it, decide, write over the very attempt that was read —
 * or read again and decide anew. The storage is an in-memory attempt that keeps revisions the way
 * the repository does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { row, storageMock } = vi.hoisted(() => {
  const row: { current: any } = { current: null };
  return {
    row,
    storageMock: {
      getAttempt: vi.fn(async () => (row.current ? { ...row.current } : undefined)),
      saveAttemptStep: vi.fn(async (read: any, patch: any) => {
        if (!row.current || row.current.finishedAt || read.revision !== row.current.revision) return undefined;
        row.current = { ...row.current, ...patch, revision: row.current.revision + 1 };
        return { ...row.current };
      }),
    },
  };
});
vi.mock("../server/storage", () => ({ storage: storageMock }));

import { AttemptBusyError, stepAttempt } from "../server/services/attempt-step";

beforeEach(() => {
  row.current = { id: "a1", revision: 0, finishedAt: null, answersJson: {} };
  vi.clearAllMocks();
});

/** Another request writes between the reading and the write of the step. */
const foreignWrite = (answersJson: Record<string, number>) => {
  row.current = { ...row.current, answersJson, revision: row.current.revision + 1 };
};

describe("stepAttempt", () => {
  it("writes the patch and answers with what `done` returns", async () => {
    const answer = await stepAttempt("a1", async () => ({ patch: { answersJson: { q1: 0 } }, done: () => "ok" }));
    expect(answer).toBe("ok");
    expect(row.current).toMatchObject({ revision: 1, answersJson: { q1: 0 } });
  });

  it("writes nothing without a patch", async () => {
    expect(await stepAttempt("a1", async () => ({ done: () => "refused" }))).toBe("refused");
    expect(storageMock.saveAttemptStep).not.toHaveBeenCalled();
  });

  it("hands a missing attempt over as undefined", async () => {
    row.current = null;
    expect(await stepAttempt("a1", async (attempt) => ({ done: () => attempt }))).toBeUndefined();
  });

  it("after another write decides anew from the fresh attempt, and `done` runs once", async () => {
    const done = vi.fn(() => "ok");
    const seen: unknown[] = [];
    await stepAttempt("a1", async (attempt) => {
      seen.push(attempt!.answersJson);
      if (seen.length === 1) foreignWrite({ q1: 5 });
      return { patch: { answersJson: { ...(attempt!.answersJson as object), q2: 1 } }, done };
    });
    expect(seen).toEqual([{}, { q1: 5 }]);
    expect(row.current.answersJson).toEqual({ q1: 5, q2: 1 });
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("gives up after eight tries, and `done` never runs", async () => {
    const done = vi.fn();
    const decide = vi.fn(async () => {
      foreignWrite({});
      return { patch: { answersJson: { q1: 0 } }, done };
    });
    await expect(stepAttempt("a1", decide)).rejects.toBeInstanceOf(AttemptBusyError);
    expect(decide).toHaveBeenCalledTimes(8);
    expect(done).not.toHaveBeenCalled();
  });
});
