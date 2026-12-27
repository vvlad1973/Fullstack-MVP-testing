/**
 * @module tests/it/assignments-repository.it.test
 * @description The assignments on a real database. `countAssignmentsByTests`: the «Назначений» column
 * of the test list must show the same number as «Назначено (N)» of the assignment window. The term of
 * the link: what the author picked is stored with the assignment, a resend reads it back.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { groups, testAssignments, userGroups, users } from "@shared/schema";
import { createHarness, type Harness } from "./db-harness";

const h = vi.hoisted(() => ({ current: null as Harness | null }));
vi.mock("../../server/db", () => ({
  get db() {
    if (!h.current) throw new Error("harness not initialized");
    return h.current.db;
  },
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { AssignmentsRepository } from "../../server/storage/assignments-repository";

const repo = new AssignmentsRepository();
const insert = (table: unknown, values: unknown) => h.current!.db.insert(table as never).values(values as never);
const assign = (testId: string, target: { userId?: string; groupId?: string }) =>
  insert(testAssignments, { id: randomUUID(), testId, assignedBy: "anna", ...target });

beforeAll(async () => { h.current = await createHarness(); });
afterAll(async () => { await h.current!.close(); });
beforeEach(async () => {
  await h.current!.reset();
  await insert(users, [
    { id: "anna", email: "anna@x.y", passwordHash: "x", name: "anna" },
    { id: "boris", email: "boris@x.y", passwordHash: "x", name: "boris" },
    { id: "gone", email: null, passwordHash: null, name: "Удалённый пользователь", status: "deleted" },
  ]);
  await insert(groups, { id: "g1", name: "Склад" });
  for (const userId of ["anna", "boris"]) await insert(userGroups, { id: randomUUID(), userId, groupId: "g1" });
});

describe("countAssignmentsByTests", () => {
  it("counts a group once and leaves out the assignments of deleted users", async () => {
    await assign("t1", { userId: "anna" });
    await assign("t1", { groupId: "g1" });
    await assign("t1", { userId: "gone" });
    await assign("t2", { groupId: "g1" });
    await assign("other", { userId: "boris" });

    expect(await repo.countAssignmentsByTests(["t1", "t2", "empty"])).toEqual({ t1: 2, t2: 1 });
  });

  it("does not query for an empty list", async () => {
    const select = vi.spyOn(h.current!.db, "select");
    expect(await repo.countAssignmentsByTests([])).toEqual({});
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();
  });
});

describe("срок ссылки назначения", () => {
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

  it("записывается вместе с назначением и виден в списке", async () => {
    const created = await repo.createTestAssignment({
      testId: "t1", userId: "anna", groupId: null, dueDate: day("2027-03-01"), linkExpiresAt: day("2026-12-31"), assignedBy: "boris",
    });
    expect(created.linkExpiresAt).toEqual(day("2026-12-31"));
    const [listed] = await repo.getTestAssignments("t1");
    expect(listed).toMatchObject({ dueDate: day("2027-03-01"), linkExpiresAt: day("2026-12-31") });
  });

  it("без срока остаётся пустым", async () => {
    const created = await repo.createTestAssignment({ testId: "t1", userId: "anna", groupId: null, assignedBy: "boris" });
    expect(created.linkExpiresAt).toBeNull();
  });

  it("заменяется у одного назначения и не трогает срок сдачи", async () => {
    const make = (userId: string) => repo.createTestAssignment({
      testId: "t1", userId, groupId: null, dueDate: day("2026-12-01"), linkExpiresAt: null, assignedBy: "boris",
    });
    const [mine, other] = [await make("anna"), await make("boris")];
    await repo.setAssignmentLinkExpiry(mine.id, day("2027-01-26"));
    expect(await repo.getAssignment(mine.id)).toMatchObject({ dueDate: day("2026-12-01"), linkExpiresAt: day("2027-01-26") });
    expect((await repo.getAssignment(other.id))?.linkExpiresAt).toBeNull();
  });
});
