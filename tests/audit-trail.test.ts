/**
 * @module tests/audit-trail
 *
 * What the audit file and the log say about people: who gave whom which right, and never a full
 * address. Runs the real routers with the real logger; only the storage, the mail transport and the
 * write of the audit file are replaced.
 */
import fs from "node:fs";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import session from "express-session";

const { storageMock, sendMail } = vi.hoisted(() => {
  const known: Record<string, unknown> = {};
  return {
    storageMock: new Proxy(known, {
      get: (target, name: string) => (target[name] ??= vi.fn()),
    }) as Record<string, ReturnType<typeof vi.fn>>,
    sendMail: vi.fn(),
  };
});
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail }) }, createTransport: () => ({ sendMail }) }));

import authRouter from "../server/routes/auth";
import usersRouter from "../server/routes/users";
import testsRouter from "../server/routes/tests";
import topicsRouter from "../server/routes/topics";
import testFoldersRouter from "../server/routes/test-folders";
import { inviteReviewers } from "../server/services/review-invite";
import { materializeInheritedGrants } from "../server/services/test-folder-transfer";
import { config } from "../server/config";
import { getRecentLogs } from "../server/logger";

const person = (id: string, email = `${id}@people.test`) => ({
  id, email, name: id, status: "active", mustChangePassword: false, gdprConsent: true, isExternal: false, expiresAt: null,
});

let lines: Array<Record<string, unknown>>;
let app: express.Express;

beforeEach(() => {
  vi.clearAllMocks();
  lines = [];
  vi.spyOn(fs, "appendFileSync").mockImplementation((_file, data) => { lines.push(JSON.parse(String(data))); });
  config.email.host = "smtp.test";
  config.email.auth = { user: "robot@people.test", pass: "x" } as never;
  config.email.allowedRecipients = null as never;
  sendMail.mockResolvedValue({});

  storageMock.getUser.mockImplementation(async (id: string) => person(id));
  storageMock.getUserRoles.mockImplementation(async (id: string) => (id === "admin" ? ["administrator"] : ["author"]));
  storageMock.getTest.mockResolvedValue({ id: "t1", title: "Т", ownerId: "old", folderId: null });
  storageMock.getTopic.mockImplementation(async (id: string) => ({ id, name: id, ownerId: "old", visibility: "private" }));
  storageMock.getTestFolders.mockResolvedValue([{ id: "f1", name: "П", parentId: null, ownerId: "old" }]);
  storageMock.getTestFolder.mockResolvedValue({ id: "f1", name: "П", parentId: null, ownerId: "old" });
  storageMock.getTestFolderGrants.mockResolvedValue([]);
  storageMock.getTopicGrants.mockResolvedValue([{ id: "g1", topicId: "p1", granteeId: "kate", accessLevel: "use" }]);
  storageMock.getTopicGrantForGrantee.mockImplementation(async (topicId: string) => ({ id: `g-${topicId}`, topicId, granteeId: "kate", accessLevel: "use" }));
  storageMock.getTestsUsingTopic.mockResolvedValue([]);
  storageMock.getTestGrantForUser.mockResolvedValue({ userId: "kate", accessLevel: "edit" });
  for (const name of ["removeTestAccessGrant", "removeTestFolderGrant"]) storageMock[name].mockResolvedValue(true);

  app = express();
  app.use(express.json());
  app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
  app.use((req, _res, next) => {
    if (req.headers["x-as"]) req.session.userId = String(req.headers["x-as"]);
    next();
  });
  app.use("/api/auth", authRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/tests", testsRouter);
  app.use("/api/topics", topicsRouter);
  app.use("/api/test-folders", testFoldersRouter);
});
afterEach(() => vi.restoreAllMocks());

type Verb = "post" | "put" | "patch" | "delete";
const call = (verb: Verb, path: string, body: object = {}) => request(app)[verb](path).set("x-as", "admin").send(body);
const trail = () => lines.map(({ ts: _ts, reqId: _reqId, userId: _userId, ...rest }) => rest);

describe("a change of rights is recorded after it is written", () => {
  it.each<[string, Verb, string, object, object]>([
    ["roles", "put", "/api/users/kate/roles", { roles: ["manager"] },
      { action: "user.roles_change", targetUserId: "kate", from: ["author"], to: ["manager"] }],
    ["test grant", "post", "/api/tests/t1/access", { userId: "kate", accessLevel: "edit" },
      { action: "access.grant", object: "test", objectId: "t1", targetUserId: "kate", permission: "edit" }],
    ["test revoke", "delete", "/api/tests/t1/access/kate", {},
      { action: "access.revoke", object: "test", objectId: "t1", targetUserId: "kate", permission: "edit" }],
    ["test owner", "patch", "/api/tests/t1/owner", { ownerId: "kate" },
      { action: "access.owner_change", object: "test", objectId: "t1", from: "old", to: "kate" }],
    ["folder grant", "put", "/api/test-folders/f1/access", { userId: "kate", accessLevel: "assign" },
      { action: "access.grant", object: "testFolder", objectId: "f1", targetUserId: "kate", permission: "assign" }],
    ["folder owner", "patch", "/api/test-folders/f1/owner", { ownerId: null },
      { action: "access.owner_change", object: "testFolder", objectId: "f1", from: "old", to: null }],
    ["topic grant", "post", "/api/topics/p1/access", { granteeId: "kate", accessLevel: "use" },
      { action: "access.grant", object: "topic", objectId: "p1", targetUserId: "kate", permission: "use" }],
    ["topic soft revoke", "delete", "/api/topics/p1/access/g1", {},
      { action: "access.revoke", object: "topic", objectId: "p1", targetUserId: "kate", permission: "use" }],
    ["topic hard revoke", "delete", "/api/topics/p1/access/g1?mode=hard", {},
      { action: "access.revoke", object: "topic", objectId: "p1", targetUserId: "kate", permission: "use" }],
    ["topic owner", "patch", "/api/topics/p1/owner", { ownerId: "kate" },
      { action: "access.owner_change", object: "topic", objectId: "p1", from: "old", to: "kate" }],
  ])("%s", async (_name, verb, path, body, expected) => {
    expect((await call(verb, path, body)).status).toBeLessThan(300);
    expect(trail()).toEqual([expected]);
  });

  it("folder revoke names the right that was taken away", async () => {
    storageMock.getTestFolderGrants.mockResolvedValue([{ folderId: "f1", userId: "kate", accessLevel: "assign" }]);
    expect((await call("delete", "/api/test-folders/f1/access/kate")).status).toBe(204);
    expect(trail()).toEqual([
      { action: "access.revoke", object: "testFolder", objectId: "f1", targetUserId: "kate", permission: "assign" },
    ]);
  });

  it.each<[string, string, object, string]>([
    ["grant", "/api/topics/bulk-grant", { granteeId: "kate", accessLevel: "use" }, "access.grant"],
    ["soft revoke", "/api/topics/bulk-revoke", { granteeId: "kate" }, "access.revoke"],
    ["hard revoke", "/api/topics/bulk-revoke?mode=hard", { granteeId: "kate" }, "access.revoke"],
    ["owner", "/api/topics/bulk-owner", { ownerId: "kate" }, "access.owner_change"],
  ])("bulk %s leaves a line per topic", async (_name, path, body, action) => {
    expect((await call("post", path, { ids: ["p1", "p2"], ...body })).status).toBe(200);
    expect(lines.map((l) => [l.action, l.objectId])).toEqual([[action, "p1"], [action, "p2"]]);
  });

  it("nothing is recorded when the write failed", async () => {
    storageMock.upsertTestAccessGrant.mockRejectedValueOnce(new Error("db down"));
    storageMock.setUserRoles.mockRejectedValueOnce(new Error("db down"));
    expect((await call("post", "/api/tests/t1/access", { userId: "kate", accessLevel: "edit" })).status).toBe(500);
    expect((await call("put", "/api/users/kate/roles", { roles: ["manager"] })).status).toBe(500);
    expect(lines).toEqual([]);
  });

  it("an invitation to review and rights kept by a move are grants too", async () => {
    storageMock.getTestReviewGrant.mockResolvedValue(undefined);
    await inviteReviewers({
      testId: "t1", rows: [{ userId: "kate" }], actorId: "admin", linkExpiresAt: null, sendEmail: false, storage: storageMock as never,
    } as never);
    await materializeInheritedGrants(
      { kind: "test", id: "t1" } as never,
      { materialize: [{ userId: "bob", accessLevel: "assign" }] } as never,
      "admin",
    );
    expect(trail()).toEqual([
      { action: "access.grant", object: "test", objectId: "t1", targetUserId: "kate", permission: "review" },
      { action: "access.grant", object: "test", objectId: "t1", targetUserId: "bob", permission: "assign" },
    ]);
  });
});

describe("no full address in the log or in the audit", () => {
  it("sign-in, refused sign-in, sign-out, letters and a bulk import", async () => {
    const address = "very.secret.person@people.test";
    storageMock.validatePassword.mockImplementation(async (_email: string, password: string) =>
      password === "right" ? person("kate", address) : null);
    storageMock.getUser.mockImplementation(async (id: string) => person(id, address));
    storageMock.getUserByEmail.mockResolvedValue(person("kate", address));
    storageMock.getRecentTokensCount.mockResolvedValue(0);
    storageMock.createUser.mockResolvedValue(person("new", address));
    storageMock.addUserToGroup.mockRejectedValue(new Error("no such group"));
    storageMock.getUserGroups.mockResolvedValue([]);

    const agent = request.agent(app);
    await agent.post("/api/auth/login").send({ email: address, password: "wrong" });
    storageMock.validatePassword.mockResolvedValueOnce({ ...person("kate", address), status: "inactive" });
    await agent.post("/api/auth/login").send({ email: address, password: "blocked" });
    expect((await agent.post("/api/auth/login").send({ email: address, password: "right" })).status).toBe(200);
    await agent.post("/api/auth/logout");
    await agent.post("/api/auth/forgot-password").send({ email: address });
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalled());
    const bulk = await call("post", "/api/users/bulk-import", {
      sendInvites: true,
      rows: [
        { email: address, status: "new", role: "learner", groupId: "g" },
        { email: address, status: "keyUpdate", existingId: "kate", externalKey: "k", groupId: "g" },
        { email: address, status: "duplicate", duplicateAction: "update", existingId: "kate", groupId: "g" },
      ],
    });
    expect(bulk.body).toMatchObject({ created: 1, updated: 2, invitesSent: 1 });
    storageMock.getUserByEmail.mockResolvedValue(undefined);
    expect((await call("post", "/api/users", { email: address, password: "longenough1", roles: ["learner"] })).status).toBe(201);

    const log = getRecentLogs({ limit: 10_000 }).entries.map((e) => e.message);
    expect(log.length).toBeGreaterThan(5);
    expect(log.filter((m) => m.includes(address))).toEqual([]);
    expect(JSON.stringify(lines)).not.toContain(address);
    expect(trail()).toEqual(expect.arrayContaining([
      { action: "auth.login", success: false, ip: expect.any(String), email: "ve*****@people.test" },
      { action: "auth.login", success: true, ip: expect.any(String), targetUserId: "kate" },
      { action: "user.create", targetUserId: "new", role: "learner" },
    ]));
  });
});
