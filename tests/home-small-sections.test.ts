/**
 * @module tests/home-small-sections
 *
 * PRD-25 FR-11/FR-12/FR-13: the three counter-style home sections. These carry
 * real rules that no other suite exercises — the «active assignment» definition,
 * the personal-only «not started» count, the 30-day window with its scope filter
 * and its division-by-zero guard, and the per-capability document filter.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { storageMock, dbMock, scopeMock } = vi.hoisted(() => ({
  storageMock: {
    getAssignmentStarts: vi.fn(),
    countUsersCreatedSince: vi.fn(),
    getFinishedOutcomes: vi.fn(),
  },
  dbMock: { rows: [] as Array<{ name: string }>, where: vi.fn() },
  scopeMock: { readableTestScope: vi.fn() },
}));

vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/services/test-access", () => scopeMock);
vi.mock("../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (...args: unknown[]) => {
          dbMock.where(...args);
          return Promise.resolve(dbMock.rows);
        },
      }),
    }),
  },
}));

import { buildPeople } from "../server/services/home/people";
import { buildSummary } from "../server/services/home/summary";
import { buildMaterials } from "../server/services/home/materials";

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const daysAhead = (n: number) => new Date(Date.now() + n * DAY);

beforeEach(() => {
  vi.clearAllMocks();
  storageMock.getAssignmentStarts.mockResolvedValue([]);
  storageMock.countUsersCreatedSince.mockResolvedValue(0);
  storageMock.getFinishedOutcomes.mockResolvedValue([]);
  scopeMock.readableTestScope.mockResolvedValue({ all: true, ids: new Set() });
  dbMock.rows = [];
});

describe("buildPeople", () => {
  it("counts an assignment without a due date as active", async () => {
    storageMock.getAssignmentStarts.mockResolvedValue([
      { id: "a1", testId: "t1", userId: "u1", groupId: null, dueDate: null },
    ]);

    const result = await buildPeople();

    expect(result.activeAssignments).toBe(1);
  });

  it("drops an assignment whose due date has passed", async () => {
    storageMock.getAssignmentStarts.mockResolvedValue([
      { id: "a1", testId: "t1", userId: "u1", groupId: null, dueDate: daysAgo(1) },
      { id: "a2", testId: "t2", userId: "u2", groupId: null, dueDate: daysAhead(1) },
    ]);

    const result = await buildPeople();

    expect(result.activeAssignments).toBe(1);
  });

  it("keeps an assignment active through the end of its last day", async () => {
    // What the date field sends: midnight UTC of the day. The clock stands at noon of that day.
    const today = new Date("2026-09-14T00:00:00Z");
    const yesterday = new Date("2026-09-13T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 8, 14, 12) });
    storageMock.getAssignmentStarts.mockResolvedValue([
      { id: "a1", testId: "t1", userId: "u1", groupId: null, dueDate: today },
      { id: "a2", testId: "t2", userId: "u2", groupId: null, dueDate: yesterday },
    ]);

    try {
      expect((await buildPeople()).activeAssignments).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts «not started» only for personal assignments, never for group ones", async () => {
    storageMock.getAssignmentStarts.mockResolvedValue([
      { userId: "u1", dueDate: null, started: false },
      { userId: "u2", dueDate: null, started: true },
      // A group assignment carries a NULL userId and must not be counted.
      { userId: null, dueDate: null, started: false },
    ]);

    expect((await buildPeople()).notStarted).toBe(1);
  });

  it("asks for the accounts of the last seven days", async () => {
    storageMock.countUsersCreatedSince.mockResolvedValue(2);

    expect((await buildPeople()).newUsers7d).toBe(2);

    const [since] = storageMock.countUsersCreatedSince.mock.calls[0];
    expect(Math.round((Date.now() - since.getTime()) / DAY)).toBe(7);
  });
});

// Which attempts are counted (window, scope, finished only) is decided by the query and is pinned on the
// real schema in `tests/it/people-lists-queries.it.test.ts`.
describe("buildSummary", () => {
  const outcome = (over: Record<string, unknown> = {}) =>
    ({ userId: "u1", mode: null, overallPassed: true, overallPercent: 80, ...over });

  it("returns zeros instead of dividing by zero on an empty selection", async () => {
    expect(await buildSummary("u1", ["administrator"]))
      .toEqual({ attempts30d: 0, passRate: 0, avgPercent: 0, activeUsers: 0 });
  });

  it("asks for thirty days of the caller's tests, and of every test only for who sees them all", async () => {
    await buildSummary("u1", ["administrator"]);
    scopeMock.readableTestScope.mockResolvedValue({ all: false, ids: new Set(["t1"]) });
    await buildSummary("u1", ["author"]);

    const [[since, everyTest], [, ownTests]] = storageMock.getFinishedOutcomes.mock.calls;
    expect(Math.round((Date.now() - since.getTime()) / DAY)).toBe(30);
    expect(everyTest).toBeNull();
    expect(ownTests).toEqual(["t1"]);
  });

  it("rounds the pass rate and the average percent to whole percents", async () => {
    storageMock.getFinishedOutcomes.mockResolvedValue([
      outcome(),
      outcome({ userId: "u2", overallPercent: 70, overallPassed: false }),
      outcome({ userId: "u2", overallPercent: 61, overallPassed: false }),
    ]);

    expect(await buildSummary("u1", ["administrator"]))
      .toEqual({ attempts30d: 3, passRate: 33, avgPercent: 70, activeUsers: 2 });
  });

  it("treats an attempt without a result as zero percent instead of failing", async () => {
    storageMock.getFinishedOutcomes.mockResolvedValue([outcome({ overallPassed: null, overallPercent: null })]);

    expect(await buildSummary("u1", ["administrator"]))
      .toEqual({ attempts30d: 1, passRate: 0, avgPercent: 0, activeUsers: 1 });
  });
});

describe("buildSummary — adaptive attempts", () => {
  const adaptive = { userId: "u1", mode: "adaptive", overallPassed: false, overallPercent: null };

  it("counts as an attempt but neither as a failure nor as a zero percent", async () => {
    storageMock.getFinishedOutcomes.mockResolvedValue([
      adaptive, { userId: "u1", mode: null, overallPassed: true, overallPercent: 80 },
    ]);
    expect(await buildSummary("u1", ["administrator"]))
      .toEqual({ attempts30d: 2, passRate: 100, avgPercent: 80, activeUsers: 1 });
  });

  it("alone gives no pass rate and no average at all", async () => {
    storageMock.getFinishedOutcomes.mockResolvedValue([adaptive]);
    expect(await buildSummary("u1", ["administrator"]))
      .toEqual({ attempts30d: 1, passRate: null, avgPercent: null, activeUsers: 1 });
  });
});

describe("buildMaterials", () => {
  it("offers every document on the consolidated download route", async () => {
    const result = await buildMaterials(["administrator"]);

    expect(result.docs.map((d) => d.id)).toEqual([
      "test-authoring",
      "sim-scenario",
      "sim-scenario-kit",
      "sim-recorder",
      "import-workbook",
      "template-development",
      "template-spec",
    ]);
    expect(result.docs.every((d) => d.href === `/api/docs/${d.id}`)).toBe(true);
  });

  it("shows an author only the documents their rights cover", async () => {
    const result = await buildMaterials(["author"]);

    // An author holds tests.read and questions.importExport but not
    // adminTemplates.manage, so the two template documents are withheld.
    expect(result.docs.map((d) => d.id)).toEqual([
      "test-authoring",
      "sim-scenario",
      "sim-scenario-kit",
      "sim-recorder",
      "import-workbook",
    ]);
  });

  it("never touches the template registry — the block lists documents only", async () => {
    dbMock.rows = [{ name: "Стандартный" }];

    const result = await buildMaterials(["administrator"]);

    expect(dbMock.where).not.toHaveBeenCalled();
    expect(Object.keys(result)).toEqual(["docs"]);
  });

  it("gives a pure learner nothing to download", async () => {
    const result = await buildMaterials(["learner"]);

    expect(result.docs).toEqual([]);
  });
});
