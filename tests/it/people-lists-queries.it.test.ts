/**
 * @module tests/it/people-lists-queries.it.test
 *
 * FIX-033 on the real schema: the counters of the home page and the lists of people and groups take a
 * fixed number of queries, read only the rows they count, and keep the numbers they showed before.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import session from "express-session";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attempts, groups, scormAttempts, testAssignments, tests, userGroups, userRoles, users,
} from "@shared/schema";
import { createHarness, type Harness } from "./db-harness";

const h = vi.hoisted(() => ({ current: undefined as Harness | undefined }));
vi.mock("../../server/db", () => ({
  get db() { return h.current!.db; },
  runInTransaction: (work: () => Promise<unknown>) => work(),
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import usersRouter from "../../server/routes/users";
// eslint-disable-next-line import/first
import groupsRouter from "../../server/routes/groups";
// eslint-disable-next-line import/first
import { buildPeople } from "../../server/services/home/people";
// eslint-disable-next-line import/first
import { buildSummary } from "../../server/services/home/summary";
// eslint-disable-next-line import/first
import { encryptEmail } from "../../server/utils/crypto";

const app = express();
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use((req: any, _res, next) => { req.session.userId = "admin"; next(); });
app.use("/api/users", usersRouter);
app.use("/api/groups", groupsRouter);

const insert = (table: unknown, values: unknown) => h.current!.db.insert(table as never).values(values as never);
const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000);

/** What `work` returned and the queries it took. */
async function counted<T>(work: () => Promise<T>): Promise<{ value: T; queries: string[] }> {
  const spy = vi.spyOn(h.current!.client, "query");
  const value = await work();
  const queries = spy.mock.calls.map(([text]) => String(text));
  spy.mockRestore();
  return { value, queries };
}
const list = (path: string) => counted(async () => {
  const res = await request(app).get(path);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as any;
});

async function addUser(id: string, over: Record<string, unknown> = {}, roles: string[] = ["learner"]): Promise<void> {
  await insert(users, {
    id, email: await encryptEmail(`${id}@x.y`), passwordHash: "x", name: id, gdprConsent: true, mustChangePassword: false,
    createdAt: daysFromNow(-30), ...over,
  });
  for (const role of roles) await insert(userRoles, { id: randomUUID(), userId: id, role });
}
const join = (userId: string, groupId: string) => insert(userGroups, { id: randomUUID(), userId, groupId });
const attempt = (over: Record<string, unknown>) => insert(attempts, {
  id: randomUUID(), userId: "anna", testId: "t1", testVersion: 1, variantJson: { sections: [] }, answersJson: {},
  startedAt: daysFromNow(-2), finishedAt: daysFromNow(-1), resultJson: null, ...over,
});

beforeAll(async () => { h.current = await createHarness(); });
afterAll(async () => { await h.current!.close(); });
beforeEach(async () => {
  await h.current!.reset();
  await addUser("admin", {}, ["administrator"]);
  await addUser("anna", { createdAt: daysFromNow(-1) }, ["learner", "manager"]);
  await addUser("outsider", { isExternal: true, email: null, passwordHash: null });
  await addUser("gone", { status: "deleted", createdAt: daysFromNow(-1) });
  for (const id of ["t1", "t2"]) {
    await insert(tests, { id, title: id, overallPassRuleJson: { type: "percent", value: 70 }, createdBy: "admin", ownerId: id === "t1" ? "anna" : null });
  }
});

describe("«Сводка»", () => {
  const passed = { overallPercent: 80.4, overallPassed: true };
  const failed = { overallPercent: 61, overallPassed: false };

  it("counts finished attempts of the last thirty days", async () => {
    await attempt({ resultJson: passed });
    await attempt({ userId: "outsider", testId: "t2", resultJson: failed });
    await attempt({ resultJson: { mode: "adaptive", overallPassed: false } });
    await attempt({ finishedAt: null, resultJson: passed });
    await attempt({ finishedAt: daysFromNow(-31), resultJson: failed });
    expect(await buildSummary("admin", ["administrator"]))
      .toEqual({ attempts30d: 3, passRate: 50, avgPercent: 71, activeUsers: 2 });
    expect(await buildSummary("anna", ["author"]))
      .toEqual({ attempts30d: 2, passRate: 100, avgPercent: 80, activeUsers: 1 });
  });

  it("keeps an attempt without a result as a zero, and an adaptive one out of both averages", async () => {
    await attempt({});
    expect(await buildSummary("admin", ["administrator"]))
      .toEqual({ attempts30d: 1, passRate: 0, avgPercent: 0, activeUsers: 1 });
    await h.current!.db.delete(attempts);
    await attempt({ resultJson: { mode: "adaptive", overallPassed: true } });
    expect(await buildSummary("admin", ["administrator"]))
      .toEqual({ attempts30d: 1, passRate: null, avgPercent: null, activeUsers: 1 });
  });

  it("is all zeros where there is nothing to count", async () => {
    const zeros = { attempts30d: 0, passRate: 0, avgPercent: 0, activeUsers: 0 };
    expect(await buildSummary("admin", ["administrator"])).toEqual(zeros);
    await attempt({ testId: "t2", resultJson: passed });
    expect(await buildSummary("anna", ["author"])).toEqual(zeros);
    expect(await buildSummary("outsider", ["author"])).toEqual(zeros);
  });

  it("asks the database for that window alone and leaves answers and variants there", async () => {
    await attempt({ resultJson: passed });
    const { queries } = await counted(() => buildSummary("admin", ["administrator"]));
    const reads = queries.filter((q) => q.includes('from "attempts"'));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/where .*"finished_at"/);
    expect(reads[0]).not.toMatch(/answers_json|variant_json/);
  });
});

describe("«Люди и назначения»", () => {
  const assign = (over: Record<string, unknown>) => insert(testAssignments, {
    id: randomUUID(), testId: "t1", assignedBy: "admin", assignedAt: daysFromNow(-3), ...over,
  });

  it("counts what is active, not started and new in a fixed number of queries", async () => {
    await insert(groups, { id: "g", name: "Группа" });
    await assign({ userId: "anna" });
    await attempt({ finishedAt: null });
    await assign({ userId: "outsider", dueDate: daysFromNow(2) });
    await assign({ userId: "outsider", dueDate: daysFromNow(-2) });
    await assign({ groupId: "g" });
    const few = await counted(buildPeople);
    expect(few.value).toEqual({ activeAssignments: 3, notStarted: 1, newUsers7d: 1 });

    for (let i = 0; i < 10; i += 1) await assign({ userId: "anna", testId: "t2" });
    const many = await counted(buildPeople);
    expect(many.value).toEqual({ activeAssignments: 13, notStarted: 11, newUsers7d: 1 });
    expect(many.queries.length).toBe(few.queries.length);
  });
});

describe("GET /api/users", () => {
  it("lists people with their roles and groups in a fixed number of queries", async () => {
    await insert(groups, [{ id: "g1", name: "Первая", description: "О группе" }, { id: "g2", name: "Вторая" }]);
    await join("anna", "g1");
    await join("anna", "g2");
    const few = await list("/api/users");
    const anna = few.value.find((u: any) => u.id === "anna");
    expect(anna).toMatchObject({ email: "anna@x.y", name: "anna", credentialsLocked: false });
    expect([...anna.roles].sort()).toEqual(["learner", "manager"]);
    expect(anna.groups.map((g: any) => [g.id, g.name, g.description]).sort()).toEqual([["g1", "Первая", "О группе"], ["g2", "Вторая", null]]);
    expect(few.value.map((u: any) => u.id).sort()).toEqual(["admin", "anna", "outsider"]);
    expect(few.value.find((u: any) => u.id === "admin")).toMatchObject({ groups: [], roles: ["administrator"], credentialsLocked: true });

    for (let i = 0; i < 10; i += 1) {
      await addUser(`u${i}`);
      await join(`u${i}`, "g1");
    }
    const many = await list("/api/users");
    expect(many.value).toHaveLength(13);
    expect(many.queries.length).toBe(few.queries.length);
  });
});

describe("GET /api/groups", () => {
  it("lists groups with their people and imported passages in a fixed number of queries", async () => {
    await insert(groups, [{ id: "g1", name: "Первая" }, { id: "empty", name: "Пустая" }]);
    for (const id of ["anna", "outsider", "gone"]) await join(id, "g1");
    for (const [batchId, origin] of [["b1", "import"], ["b1", "import"], ["b2", "import"], [null, "telemetry"]]) {
      await insert(scormAttempts, {
        id: randomUUID(), testId: "t1", origin, batchId, groupId: "g1", sessionId: randomUUID(), attemptNumber: 1,
        startedAt: daysFromNow(-1), lastActivityAt: daysFromNow(-1),
      });
    }
    const few = await list("/api/groups");
    const byId = Object.fromEntries(few.value.map((g: any) => [g.id, g]));
    expect(byId.empty).toMatchObject({ userCount: 0, externalCount: 0, users: [], importSummary: { attempts: 0, batches: 0 } });
    expect(byId.g1).toMatchObject({ userCount: 2, externalCount: 1, importSummary: { attempts: 3, batches: 2 } });
    expect(byId.g1.users.sort((a: any, b: any) => a.id.localeCompare(b.id))).toEqual([
      { id: "anna", email: "anna@x.y", name: "anna", isExternal: false },
      { id: "outsider", email: null, name: "outsider", isExternal: true },
    ]);

    for (let i = 0; i < 10; i += 1) {
      await insert(groups, { id: `more${i}`, name: `Группа ${i}` });
      await join("anna", `more${i}`);
    }
    const many = await list("/api/groups");
    expect(many.value).toHaveLength(12);
    expect(many.queries.length).toBe(few.queries.length);
  });

  it("opens a group of two and of twelve in the same number of queries", async () => {
    await insert(groups, { id: "g1", name: "Первая" });
    await join("anna", "g1");
    const few = await list("/api/groups/g1");
    expect([...few.value.users[0].roles].sort()).toEqual(["learner", "manager"]);
    for (let i = 0; i < 10; i += 1) {
      await addUser(`u${i}`);
      await join(`u${i}`, "g1");
    }
    const many = await list("/api/groups/g1");
    expect(many.value.users).toHaveLength(11);
    expect(many.queries.length).toBe(few.queries.length);
  });
});
