/**
 * @module tests/user-sessions
 *
 * Which sessions survive a sign-in, a password change, a reset and a block. Runs the real routers
 * over a real in-memory session store: the subject is the store, not the calls made to it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import session from "express-session";

const { storageMock } = vi.hoisted(() => ({
  storageMock: {
    validatePassword: vi.fn(),
    updateUserLastLogin: vi.fn(),
    getUser: vi.fn(),
    getUserRoles: vi.fn(),
    updateUserPassword: vi.fn(),
    updateUser: vi.fn(),
    deactivateUser: vi.fn(),
    getPasswordResetToken: vi.fn(),
    consumePasswordResetToken: vi.fn(),
  },
}));
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/email", () => ({ sendPasswordResetEmail: vi.fn(), sendInviteEmail: vi.fn() }));

import authRouter from "../server/routes/auth";
import usersRouter from "../server/routes/users";
import { destroyUserSessions } from "../server/services/user-sessions";
import { logger } from "../server/logger";

const account = (id: string) => ({
  id, email: `${id}@test.com`, name: id, status: "active", mustChangePassword: false, gdprConsent: true,
  isExternal: false, expiresAt: null,
});

let store: session.MemoryStore;
let app: express.Express;

beforeEach(() => {
  vi.clearAllMocks();
  storageMock.getUser.mockImplementation(async (id: string) => account(id));
  storageMock.getUserRoles.mockImplementation(async (id: string) => (id === "admin" ? ["administrator"] : ["learner"]));
  storageMock.validatePassword.mockImplementation(async (email: string, password: string) =>
    password === "right-one" ? account(email.split("@")[0]) : null);
  store = new session.MemoryStore();
  app = express();
  app.use(express.json());
  app.use(session({ store, secret: "test", resave: false, saveUninitialized: false }));
  app.get("/open/:id", (req, res) => {
    req.session.userId = req.params.id;
    if (req.query.magic) req.session.magic = { assignmentId: "a1", testId: "t1", purpose: "attempt" };
    res.json({ sid: req.sessionID });
  });
  app.get("/who", (req, res) => res.json({ sid: req.sessionID, userId: req.session.userId ?? null, magic: req.session.magic ?? null }));
  app.use("/api/auth", authRouter);
  app.use("/api/users", usersRouter);
});

/** A browser holding an open session of the user. */
async function browserOf(userId: string, query = "") {
  const agent = request.agent(app);
  await agent.get(`/open/${userId}${query}`);
  return agent;
}
const whoIs = async (agent: ReturnType<typeof request.agent>) => (await agent.get("/who")).body.userId;

describe("sign-in by password", () => {
  it("moves into a session with a new id and without the link mark", async () => {
    const agent = await browserOf("guest", "?magic=1");
    const before = (await agent.get("/who")).body;
    expect(before.magic).not.toBeNull();

    expect((await agent.post("/api/auth/login").send({ email: "kate@test.com", password: "right-one" })).status).toBe(200);

    const after = (await agent.get("/who")).body;
    expect(after.userId).toBe("kate");
    expect(after.magic).toBeNull();
    expect(after.sid).not.toBe(before.sid);
  });

  it("is refused when a new session cannot be made", async () => {
    const agent = await browserOf("guest");
    vi.spyOn(store, "destroy").mockImplementation(((_sid: string, cb: (e: Error) => void) => cb(new Error("store down"))) as never);

    const res = await agent.post("/api/auth/login").send({ email: "kate@test.com", password: "right-one" });
    expect(res.status).toBe(500);
    expect(await whoIs(agent)).not.toBe("kate");
  });
});

describe("a new password ends the other sessions of the person", () => {
  it("changing it keeps the session it was changed from", async () => {
    const mine = await browserOf("kate");
    const other = await browserOf("kate");
    const stranger = await browserOf("bob");

    const res = await mine.post("/api/auth/change-password").send({ currentPassword: "right-one", newPassword: "newpass123" });
    expect(res.status).toBe(200);
    expect(await whoIs(mine)).toBe("kate");
    expect(await whoIs(other)).toBeNull();
    expect(await whoIs(stranger)).toBe("bob");
  });

  it("a failure to end them is logged and does not undo the change", async () => {
    const mine = await browserOf("kate");
    const error = vi.spyOn(logger, "error");
    vi.spyOn(store, "all").mockImplementation(((cb: (e: Error) => void) => cb(new Error("store down"))) as never);

    const res = await mine.post("/api/auth/change-password").send({ currentPassword: "right-one", newPassword: "newpass123" });
    expect(res.status).toBe(200);
    expect(error.mock.calls.flat().join(" ")).toContain("store down");
  });

  it("a reset by the letter ends all of them", async () => {
    const a = await browserOf("kate");
    const b = await browserOf("kate");
    storageMock.getPasswordResetToken.mockResolvedValue({ id: "tok", userId: "kate", usedAt: null, expiresAt: new Date(Date.now() + 60_000) });
    storageMock.consumePasswordResetToken.mockResolvedValue({ userId: "kate" });

    expect((await request(app).post("/api/auth/reset-password").send({ token: "x", newPassword: "newpass123" })).status).toBe(200);
    expect([await whoIs(a), await whoIs(b)]).toEqual([null, null]);
  });

  it("so do a reset by the administrator and a block", async () => {
    const admin = await browserOf("admin");
    for (const [path, body] of [["reset-password", { newPassword: "newpass123" }], ["deactivate", {}]] as const) {
      const kate = await browserOf("kate");
      expect((await admin.post(`/api/users/kate/${path}`).send(body)).status).toBe(200);
      expect(await whoIs(kate), path).toBeNull();
      expect(await whoIs(admin), path).toBe("admin");
    }
  });
});

describe("destroyUserSessions", () => {
  it("counts what it ended and answers 0 for a store that cannot list", async () => {
    await browserOf("kate");
    await browserOf("kate");
    expect(await destroyUserSessions(store, "kate")).toBe(2);
    expect(await destroyUserSessions({} as never, "kate")).toBe(0);
  });
});
