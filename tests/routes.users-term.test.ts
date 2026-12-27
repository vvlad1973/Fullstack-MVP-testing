/**
 * @module tests/routes.users-term
 * @description The term of an account and the «change the password» flag (FIX-004).
 *
 * Both fields have always been in the user form, and the server dropped both: an operator set a
 * date, saw «saved» and the account never expired. The term is a delayed block, so it follows the
 * rules of blocking: an administrator's account is changed by a superadmin only, and a superadmin
 * has no term at all.
 *
 * Harness mirrors routes.users.coverage.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import session from "express-session";

const { storageMock, sendEmailMock } = vi.hoisted(() => ({
  storageMock: {
    getUser: vi.fn(),
    getUsers: vi.fn(),
    getUserByEmail: vi.fn(),
    createUser: vi.fn(),
    updateUser: vi.fn(),
    getUserGroups: vi.fn(),
    setUserGroups: vi.fn(),
    getUserRoles: vi.fn(),
    setUserRoles: vi.fn(),
    createPasswordResetToken: vi.fn(),
  },
  sendEmailMock: vi.fn(),
}));

vi.mock("../server/storage", async () => {
  const { peopleStorage } = await import("./helpers/people-storage-mock");
  return { storage: Object.assign(storageMock, { ...peopleStorage(() => storageMock as any), ...storageMock }) };
});
vi.mock("../server/email", () => ({
  sendInviteEmail: sendEmailMock,
  sendPasswordResetEmail: sendEmailMock,
}));
vi.mock("../server/superadmin", () => ({
  isSuperadminEmailHash: (h: string | null | undefined) =>
    h === "hash:root@test.com" || h === "hash:reserved@test.com",
  superadminEmails: () => [],
}));
vi.mock("../server/utils/crypto", () => ({
  hashEmail: (e: string) => `hash:${e.toLowerCase().trim()}`,
}));

import usersRouter from "../server/routes/users";

const DAY = new Date("2026-12-31T00:00:00.000Z");
const account = (id: string, email: string, over: Record<string, unknown> = {}) => ({
  id, email, emailHash: `hash:${email}`, name: id, status: "active", mustChangePassword: false,
  gdprConsent: true, isExternal: false, expiresAt: null as Date | null, passwordHash: "x",
  createdAt: new Date(), lastLoginAt: null, createdBy: null, ...over,
});

const accounts: Record<string, ReturnType<typeof account>> = {};
const roles: Record<string, string[]> = {
  admin1: ["administrator"], admin2: ["administrator"], root: ["administrator"],
  learner1: ["learner"], guest1: ["learner"],
};

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
  app.use((req: any, _res: any, next: any) => {
    req.session.userId = req.headers["x-test-user"];
    next();
  });
  app.use("/api/users", usersRouter);
  return app;
}

const put = (actor: string, id: string, body: object) =>
  request(makeApp()).put(`/api/users/${id}`).set("x-test-user", actor).send(body);
const post = (actor: string, body: object) =>
  request(makeApp()).post("/api/users").set("x-test-user", actor).send(body);

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(accounts, {
    admin1: account("admin1", "admin1@test.com"),
    admin2: account("admin2", "admin2@test.com", { expiresAt: DAY }),
    root: account("root", "root@test.com"),
    learner1: account("learner1", "learner1@test.com"),
    guest1: account("guest1", "guest1@test.com", { isExternal: true, passwordHash: null }),
  });
  storageMock.getUser.mockImplementation(async (id: string) => accounts[id]);
  storageMock.getUserRoles.mockImplementation(async (id: string) => roles[id] ?? ["learner"]);
  storageMock.getUserGroups.mockResolvedValue([]);
  storageMock.getUserByEmail.mockResolvedValue(undefined);
  storageMock.createUser.mockImplementation(async (data: object) => account("new1", "new@test.com", data as Record<string, unknown>));
  storageMock.updateUser.mockImplementation(async (id: string, data: object) => {
    const set = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
    return { ...accounts[id], ...set };
  });
});

const created = () => storageMock.createUser.mock.calls[0][0];
const updated = () => storageMock.updateUser.mock.calls[0][1];

describe("POST /api/users — term and flag", () => {
  const ordinary = { email: "new@test.com", password: "longenough1", roles: ["learner"] };

  it("stores both", async () => {
    const res = await post("admin1", { ...ordinary, expiresAt: "2026-12-31", mustChangePassword: false });
    expect(res.status).toBe(201);
    expect(created()).toMatchObject({ expiresAt: DAY, mustChangePassword: false });
  });

  it("without them: no term, the password must be changed", async () => {
    for (const expiresAt of [undefined, null, ""]) {
      storageMock.createUser.mockClear();
      expect((await post("admin1", { ...ordinary, expiresAt })).status).toBe(201);
      expect(created().expiresAt ?? null).toBeNull();
      expect(created().mustChangePassword).toBe(true);
    }
  });

  it("an external participant gets the term but never the flag: it has no password", async () => {
    const res = await post("admin1", {
      email: "new@test.com", isExternal: true, expiresAt: "2026-12-31", mustChangePassword: true,
    });
    expect(res.status).toBe(201);
    expect(created()).toMatchObject({ expiresAt: DAY, mustChangePassword: false, isExternal: true });
  });

  it.each(["2026-02-30", "завтра", 5])("refuses the date %j and creates nothing", async (expiresAt) => {
    const res = await post("admin1", { ...ordinary, expiresAt });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "invalid_date", field: "expiresAt" });
    expect(storageMock.createUser).not.toHaveBeenCalled();
  });

  it("refuses a term for a superadmin address", async () => {
    const res = await post("root", { ...ordinary, email: "reserved@test.com", expiresAt: "2026-12-31" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("superadmin_term");
    expect(storageMock.createUser).not.toHaveBeenCalled();
  });
});

describe("PUT /api/users/:id — term and flag", () => {
  it("stores both", async () => {
    const res = await put("admin1", "learner1", { expiresAt: "2026-12-31", mustChangePassword: true });
    expect(res.status).toBe(200);
    expect(updated()).toMatchObject({ expiresAt: DAY, mustChangePassword: true });
  });

  it.each([null, ""])("%j removes the term", async (expiresAt) => {
    accounts.learner1.expiresAt = DAY;
    await put("admin1", "learner1", { expiresAt });
    expect(updated().expiresAt).toBeNull();
  });

  it("leaves alone what the body does not carry", async () => {
    accounts.learner1.expiresAt = DAY;
    await put("admin1", "learner1", { name: "Renamed" });
    expect(updated().expiresAt).toBeUndefined();
    expect(updated().mustChangePassword).toBeUndefined();
  });

  it("does not raise the flag on an external participant", async () => {
    expect((await put("admin1", "guest1", { mustChangePassword: true, expiresAt: "2026-12-31" })).status).toBe(200);
    expect(updated().mustChangePassword).toBeUndefined();
    expect(updated().expiresAt).toEqual(DAY);
  });

  it("refuses a date that does not exist", async () => {
    const res = await put("admin1", "learner1", { expiresAt: "2026-02-30" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "invalid_date", field: "expiresAt" });
    expect(storageMock.updateUser).not.toHaveBeenCalled();
  });

  it.each([
    ["the term", { expiresAt: "2027-01-31" }],
    ["the removal of the term", { expiresAt: "" }],
    ["the flag", { mustChangePassword: true }],
  ])("an administrator may not change %s of another administrator", async (_name, body) => {
    const res = await put("admin1", "admin2", body);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("credentials_protected");
    expect(storageMock.updateUser).not.toHaveBeenCalled();
  });

  it("the form sends both fields on every save: unchanged ones are not a change", async () => {
    const res = await put("admin1", "admin2", {
      email: "admin2@test.com", name: "Renamed", expiresAt: "2026-12-31", mustChangePassword: false,
    });
    expect(res.status).toBe(200);
  });

  it("a superadmin changes both for an administrator", async () => {
    const res = await put("root", "admin2", { expiresAt: "2027-01-31", mustChangePassword: true });
    expect(res.status).toBe(200);
    expect(updated()).toMatchObject({ expiresAt: new Date("2027-01-31T00:00:00.000Z"), mustChangePassword: true });
  });

  it("a superadmin has no term: setting one is refused, clearing is not", async () => {
    const res = await put("root", "root", { expiresAt: "2026-12-31" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("superadmin_term");
    expect(storageMock.updateUser).not.toHaveBeenCalled();

    expect((await put("root", "root", { expiresAt: null })).status).toBe(200);
  });

  it("an account with a term does not move to a superadmin address", async () => {
    accounts.learner1.expiresAt = DAY;
    const res = await put("root", "learner1", { email: "reserved@test.com" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("superadmin_term");
    expect((await put("root", "learner1", { email: "reserved@test.com", expiresAt: "" })).status).toBe(200);
  });
});

describe("the answer says whether the term has run out", () => {
  const past = new Date("2020-01-01");

  it("in the list and in the card", async () => {
    accounts.learner1.expiresAt = past;
    storageMock.getUsers.mockResolvedValue([accounts.learner1, accounts.admin1]);
    const list = await request(makeApp()).get("/api/users").set("x-test-user", "admin1");
    expect(list.body.map((u: { expired: boolean }) => u.expired)).toEqual([true, false]);
    const card = await request(makeApp()).get("/api/users/learner1").set("x-test-user", "admin1");
    expect(card.body.expired).toBe(true);
  });

  it("a blocked account is blocked, not expired", async () => {
    Object.assign(accounts.learner1, { expiresAt: past, status: "inactive" });
    const card = await request(makeApp()).get("/api/users/learner1").set("x-test-user", "admin1");
    expect(card.body.expired).toBe(false);
  });
});
