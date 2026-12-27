/**
 * @module tests/routes.assignments.mail.test
 * @description The letters of an assignment (FIX-019, FIX-018): the assignment is answered before the
 * letters leave, the outcome of every letter is kept with its link and shown in the list, a resend
 * reads the address before it takes the old link away, and the list costs the same number of reads
 * whatever its length. The storage double keeps the links in memory, so the routes read back what
 * they wrote.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import session from "express-session";
import request from "supertest";
import type { AssignmentAccessToken } from "@shared/schema";

const { storageMock, sendMock, decryptMock, loggerMock } = vi.hoisted(() => {
  const names = [
    "getTest", "getAssignment", "getUserRoles", "getTestAssignments", "createTestAssignment", "setAssignmentLinkExpiry",
    "getUser", "getUsersByIds", "getGroup", "getGroupsByIds", "getGroupUsers", "getGroupMembers", "getGroupMemberships",
    "createAssignmentAccessToken", "setAssignmentLinkDelivery", "getAssignmentAccessTokensByAssignment",
    "getAssignmentAccessTokensByAssignments", "revokeAssignmentAccessTokensByAssignment",
    "revokeAssignmentAccessTokensByAssignmentAndUser",
  ];
  return {
    storageMock: Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>,
    sendMock: vi.fn(),
    decryptMock: vi.fn(),
    loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock("../server/services/test-folder-access", () => import("./helpers/no-folder-rights"));
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/email", () => ({ sendAssignmentEmail: sendMock }));
vi.mock("../server/logger", () => ({ logger: loggerMock, audit: {} }));
vi.mock("../server/utils/crypto", () => ({
  decryptEmail: decryptMock, hashEmail: (email: string) => `hash:${email}`,
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import assignmentsRouter from "../server/routes/assignments";

const person = (id: string, over: object = {}) => ({
  id, email: `${id}@test.com`, name: id, status: "active", emailHash: "x", passwordHash: "x", ...over,
});
const people: Record<string, object> = {};
const members: Record<string, string[]> = {};
let links: AssignmentAccessToken[] = [];
let assignments: Array<{ id: string; testId: string; userId: string | null; groupId: string | null }> = [];

const personal = (id: string, userId: string) => ({ id, testId: "t1", userId, groupId: null, dueDate: null, linkExpiresAt: null });
const toGroup = (id: string, groupId: string) => ({ id, testId: "t1", userId: null, groupId, dueDate: null, linkExpiresAt: null });
const revoke = (match: (link: AssignmentAccessToken) => boolean) => {
  links = links.map((link) => (!link.revokedAt && match(link) ? { ...link, revokedAt: new Date() } : link));
};

beforeEach(() => {
  vi.resetAllMocks();
  links = [];
  assignments = [];
  for (const store of [people, members]) for (const key of Object.keys(store)) delete store[key];
  for (const id of ["boss", "anna", "boris", "vera"]) people[id] = person(id);
  members.g1 = ["anna", "boris"];

  storageMock.getTest.mockResolvedValue({ id: "t1", title: "Тест", description: null });
  storageMock.getUserRoles.mockImplementation(async (id: string) => (id === "boss" ? ["administrator"] : ["learner"]));
  storageMock.getAssignment.mockImplementation(async (id: string) => assignments.find((a) => a.id === id));
  storageMock.getTestAssignments.mockImplementation(async () => assignments);
  storageMock.createTestAssignment.mockImplementation(async (data: { userId: string | null; groupId: string | null }) => {
    const created = { ...personal(`a${assignments.length + 1}`, ""), userId: data.userId, groupId: data.groupId };
    assignments.push(created);
    return created;
  });
  storageMock.getUser.mockImplementation(async (id: string) => people[id]);
  storageMock.getUsersByIds.mockImplementation(async (ids: string[]) => ids.flatMap((id) => (people[id] ? [people[id]] : [])));
  storageMock.getGroup.mockImplementation(async (id: string) => (members[id] ? { id, name: id } : undefined));
  storageMock.getGroupsByIds.mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, name: id })));
  storageMock.getGroupUsers.mockImplementation(async (id: string) => members[id].map((user) => people[user]));
  storageMock.getGroupMembers.mockImplementation(async (ids: string[]) =>
    ids.flatMap((groupId) => members[groupId].map((user) => ({ ...people[user], groupId }))));
  storageMock.getGroupMemberships.mockImplementation(async (ids: string[]) =>
    Object.entries(members).flatMap(([groupId, users]) =>
      users.filter((user) => ids.includes(user)).map((userId) => ({ userId, groupId, groupName: groupId }))));
  storageMock.createAssignmentAccessToken.mockImplementation(async (data: Partial<AssignmentAccessToken>) => {
    const link = { delivery: null, ...data, id: `l${links.length + 1}`, revokedAt: null, createdAt: new Date(Date.now() + links.length) };
    links.push(link as AssignmentAccessToken);
    return link;
  });
  storageMock.setAssignmentLinkDelivery.mockImplementation(async (tokenHash: string, delivery: "sent" | "failed") => {
    links = links.map((link) => (link.tokenHash === tokenHash ? { ...link, delivery } : link));
  });
  storageMock.getAssignmentAccessTokensByAssignment.mockImplementation(async (id: string) => links.filter((l) => l.assignmentId === id));
  storageMock.getAssignmentAccessTokensByAssignments.mockImplementation(async (ids: string[]) =>
    links.filter((l) => ids.includes(l.assignmentId!)));
  storageMock.revokeAssignmentAccessTokensByAssignment.mockImplementation(async (id: string, keep: string[] = []) =>
    revoke((l) => l.assignmentId === id && !keep.includes(l.userId)));
  storageMock.revokeAssignmentAccessTokensByAssignmentAndUser.mockImplementation(async (id: string, userId: string) =>
    revoke((l) => l.assignmentId === id && l.userId === userId));

  sendMock.mockResolvedValue(true);
  decryptMock.mockResolvedValue("");
});

const app = express();
app.use(express.json());
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use((req, _res, next) => { req.session.userId = "boss"; next(); });
app.use("/api", assignmentsRouter);

const assign = (body: object) => request(app).post("/api/tests/t1/assignments/bulk").send(body);
const list = async () => (await request(app).get("/api/tests/t1/assignments")).body;
const panel = async (id: string) => (await request(app).get(`/api/assignments/${id}/group-users`)).body;
/** A link handed out earlier. */
const oldLink = (assignmentId: string, userId: string, over: object = {}) => {
  links.push({
    id: `old-${userId}`, assignmentId, userId, testId: "t1", purpose: "attempt", tokenHash: `hash-${userId}`, delivery: null,
    expiresAt: new Date(Date.now() + 86_400_000), revokedAt: null, createdAt: new Date(0), ...over,
  } as AssignmentAccessToken);
};

describe("назначение и письма", () => {
  it("отвечает до отправки: ссылки уже есть, письма ещё в пути", async () => {
    let release!: (sent: boolean) => void;
    sendMock.mockReturnValue(new Promise<boolean>((resolve) => { release = resolve; }));

    expect((await assign({ userIds: ["vera"], groupIds: ["g1"] })).status).toBe(201);
    const [one, group] = await list();
    expect(one).toMatchObject({ tokenStatus: "active", delivery: "queued" });
    expect(group.group).toMatchObject({ activeLinkCount: 2, queuedMailCount: 2, failedMailCount: 0 });

    release(true);
    await vi.waitFor(async () => expect((await list())[0].delivery).toBe("sent"));
    await vi.waitFor(async () => expect((await list())[1].group.queuedMailCount).toBe(0));
  });

  it("одиночный маршрут отвечает так же", async () => {
    sendMock.mockReturnValue(new Promise(() => {}));
    const res = await request(app).post("/api/tests/t1/assignments").send({ groupId: "g1" });
    expect(res.status).toBe(201);
    expect(links.map((l) => [l.userId, l.delivery])).toEqual([["anna", "queued"], ["boris", "queued"]]);
  });

  it("отказ почты у одного виден у него и в числе группы, остальные получили", async () => {
    sendMock.mockImplementation(async ({ to }: { to: string }) => {
      if (to === "anna@test.com") return false;
      if (to === "vera@test.com") throw new Error("connection lost");
      return true;
    });
    await assign({ userIds: ["vera"], groupIds: ["g1"] });
    await vi.waitFor(() => expect(links.every((l) => l.delivery !== "queued")).toBe(true));

    const [one, group] = await list();
    expect(one).toMatchObject({ tokenStatus: "active", delivery: "failed" });
    expect(group.group).toMatchObject({ activeLinkCount: 2, queuedMailCount: 0, failedMailCount: 1 });
    expect((await panel("a2")).map((u: { id: string; delivery: string }) => [u.id, u.delivery]))
      .toEqual([["anna", "failed"], ["boris", "sent"]]);
  });

  it("о ссылках, выданных раньше, и о неработающих ничего не сказано", async () => {
    assignments = [personal("a1", "anna"), personal("a2", "boris"), toGroup("a3", "g1")];
    oldLink("a1", "anna");
    oldLink("a2", "boris", { delivery: "failed", revokedAt: new Date() });
    oldLink("a3", "anna", { delivery: "failed", expiresAt: new Date(0) });
    const [before, revoked, group] = await list();
    expect(before).toMatchObject({ tokenStatus: "active", delivery: null });
    expect(revoked).toMatchObject({ tokenStatus: "revoked", delivery: null });
    expect(group.group.failedMailCount).toBe(0);
    expect((await panel("a3")).map((u: { delivery: string | null }) => u.delivery)).toEqual([null, null]);
  });

  it("учётка с правами: отказ только в журнале", async () => {
    storageMock.getUserRoles.mockResolvedValue(["administrator"]);
    sendMock.mockResolvedValue(false);
    await assign({ userIds: ["anna"] });
    await vi.waitFor(() => expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("anna"), "assignments"));
    expect((await list())[0]).toMatchObject({ tokenStatus: "none", delivery: null });
  });

  it("сбой выпуска ссылки одному не мешает остальным", async () => {
    const create = storageMock.createAssignmentAccessToken.getMockImplementation()!;
    storageMock.createAssignmentAccessToken.mockImplementation(async (data: { userId: string }) => {
      if (data.userId === "anna") throw new Error("db");
      return create(data);
    });
    expect((await assign({ groupIds: ["g1"] })).status).toBe(201);
    await vi.waitFor(() => expect(links.map((l) => [l.userId, l.delivery])).toEqual([["boris", "sent"]]));
  });
});

describe("повторная отправка", () => {
  it("после отказа ссылка становится отправленной", async () => {
    sendMock.mockResolvedValueOnce(false);
    await assign({ userIds: ["anna"] });
    await vi.waitFor(async () => expect((await list())[0].delivery).toBe("failed"));
    const res = await request(app).post("/api/assignments/a1/resend");
    expect(res.body).toMatchObject({ issued: true, delivered: true });
    expect((await list())[0]).toMatchObject({ tokenStatus: "active", delivery: "sent" });
  });

  it.each([
    ["одному", personal("a1", "anna"), "/api/assignments/a1/resend"],
    ["одному из группы", toGroup("a1", "g1"), "/api/assignments/a1/resend-user/anna"],
  ])("%s: адрес не читается — прежняя ссылка остаётся", async (_who, assignment, path) => {
    assignments = [assignment];
    people.anna = person("anna", { email: "ENCRYPTED" });
    oldLink("a1", "anna");
    const res = await request(app).post(path);
    expect(res.status).toBe(400);
    expect(links).toHaveLength(1);
    expect(links[0].revokedAt).toBeNull();
  });

  it("группе: у кого нет адреса, тот остаётся с прежней ссылкой; у вышедшего из группы она отзывается", async () => {
    assignments = [toGroup("a1", "g1")];
    people.anna = person("anna", { email: "" });
    for (const id of ["anna", "boris", "vera"]) oldLink("a1", id);
    const res = await request(app).post("/api/assignments/a1/resend-group");
    expect(res.body).toMatchObject({ sent: 1, notSent: 1 });
    const working = links.filter((l) => !l.revokedAt).map((l) => l.id);
    expect(working).toEqual(["old-anna", "l4"]);
  });

  it("группе: часть писем не ушла — ответ называет их число", async () => {
    assignments = [toGroup("a1", "g1")];
    sendMock.mockImplementation(async ({ to }: { to: string }) => to !== "anna@test.com");
    const res = await request(app).post("/api/assignments/a1/resend-group");
    expect(res.body).toMatchObject({ sent: 1, notSent: 1 });
    expect((await list())[0].group).toMatchObject({ failedMailCount: 1, activeLinkCount: 2 });
  });

  it("не участнику назначения — 404, и ссылка ему не выпускается", async () => {
    assignments = [toGroup("a1", "g1"), personal("a2", "anna")];
    for (const path of ["/api/assignments/a1/resend-user/vera", "/api/assignments/a2/resend-user/boris"]) {
      expect((await request(app).post(path)).status).toBe(404);
    }
    expect(links).toEqual([]);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("удалённому пользователю — 404", async () => {
    assignments = [toGroup("a1", "g1"), personal("a2", "anna")];
    people.anna = person("anna", { status: "deleted", email: null });
    for (const path of ["/api/assignments/a1/resend-user/anna", "/api/assignments/a2/resend"]) {
      expect((await request(app).post(path)).status).toBe(404);
    }
  });
});

describe("список назначений", () => {
  /** How many times the storage was read for one list. */
  const readsFor = async (count: number) => {
    assignments = Array.from({ length: count }, (_, i) => (i % 2 ? toGroup(`a${i}`, `g${i}`) : personal(`a${i}`, `u${i}`)));
    for (const { userId, groupId } of assignments) {
      if (userId) people[userId] = person(userId);
      if (groupId) members[groupId] = ["anna", "boris"];
    }
    Object.values(storageMock).forEach((mock) => mock.mockClear());
    expect(await list()).toHaveLength(count);
    return Object.values(storageMock).reduce((sum, mock) => sum + mock.mock.calls.length, 0);
  };

  it("число обращений к базе не зависит от числа назначений", async () => {
    const two = await readsFor(2);
    expect(await readsFor(50)).toBe(two);
  });

  it("пароль, хеш ссылки и сама ссылка наружу не уходят", async () => {
    assignments = [personal("a1", "anna")];
    oldLink("a1", "anna");
    const text = JSON.stringify(await list());
    expect(text).not.toContain("passwordHash");
    expect(text).not.toContain("hash-anna");
  });
});
