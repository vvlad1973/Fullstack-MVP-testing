/**
 * @module tests/routes.auth-limit
 * @description The sign-in limit of `POST /api/auth/login`.
 *
 * It used to count every sign-in from an address, ten per fifteen minutes: the eleventh person of
 * a class behind one address could not get in with a correct password. Now it counts failures,
 * per «address and account» and per address, and a correct password never spends it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";
import session from "express-session";

const { storageMock } = vi.hoisted(() => ({
  storageMock: {
    validatePassword: vi.fn(),
    updateUserLastLogin: vi.fn(),
    getUserRoles: vi.fn(),
  },
}));
vi.mock("../server/storage", () => ({ storage: storageMock }));
vi.mock("../server/email", () => ({ sendPasswordResetEmail: vi.fn() }));

import authRouter from "../server/routes/auth";
import { config } from "../server/config";

const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
app.use("/api/auth", authRouter);

const user = {
  id: "u1", email: "kate@test.com", emailHash: "h", name: "Kate", status: "active",
  mustChangePassword: false, gdprConsent: true, expiresAt: null,
};

// The counters live in the module, so every test signs in from an address of its own.
let address = "";
let counter = 0;
const login = (email: string, password: string, from = address) =>
  request(app).post("/api/auth/login").set("X-Forwarded-For", from).send({ email, password });

let savedLimits: typeof config.limits;
beforeEach(() => {
  vi.clearAllMocks();
  counter += 1;
  address = `10.0.0.${counter}`;
  savedLimits = { ...config.limits };
  storageMock.getUserRoles.mockResolvedValue(["learner"]);
  storageMock.validatePassword.mockImplementation(async (_email: string, password: string) =>
    password === "right" ? user : null);
});
afterEach(() => { config.limits = savedLimits; });

describe("POST /api/auth/login — the limit counts failures", () => {
  it("thirty correct sign-ins from one address all pass", async () => {
    for (let i = 0; i < 30; i += 1) {
      expect((await login(`student${i}@test.com`, "right")).status).toBe(200);
    }
  });

  it("refuses the eleventh failure of the same person and says when to come back", async () => {
    for (let i = 0; i < 10; i += 1) expect((await login("kate@test.com", "wrong")).status).toBe(401);
    const res = await login("kate@test.com", "right");
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("rate_limited");
    const seconds = Number(res.headers["retry-after"]);
    expect(seconds).toBeGreaterThan(14 * 60);
    expect(seconds).toBeLessThanOrEqual(15 * 60);
    expect(storageMock.validatePassword).toHaveBeenCalledTimes(10);
  });

  it("the case and the spaces of the address do not open a second account to guess", async () => {
    for (let i = 0; i < 10; i += 1) await login(i % 2 ? "kate@test.com" : " KATE@test.com ", "wrong");
    expect((await login("Kate@Test.com", "wrong")).status).toBe(429);
  });

  it("another person from the same address, and the same person from another one, still get in", async () => {
    for (let i = 0; i < 11; i += 1) await login("kate@test.com", "wrong");
    expect((await login("oleg@test.com", "right")).status).toBe(200);
    expect((await login("kate@test.com", "right", "10.0.1.1")).status).toBe(200);
  });

  it("the hundred and first failure closes the whole address", async () => {
    for (let i = 0; i < 100; i += 1) {
      expect((await login(`guess${i}@test.com`, "wrong")).status).toBe(401);
    }
    expect((await login("oleg@test.com", "right")).status).toBe(429);
  });

  it("a refusal by the address does not spend the account's own places", async () => {
    config.limits = { ...config.limits, loginFailuresPerAddress: 1, loginFailuresPerAccount: 1 };
    await login("guess@test.com", "wrong");
    expect((await login("kate@test.com", "right")).status).toBe(429);
    config.limits = { ...config.limits, loginFailuresPerAddress: 100 };
    expect((await login("kate@test.com", "right")).status).toBe(200);
  });

  it("fifty wrong passwords sent at once are checked exactly ten times", async () => {
    storageMock.validatePassword.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return null;
    });
    const answers = await Promise.all(Array.from({ length: 50 }, () => login("kate@test.com", "wrong")));
    expect(storageMock.validatePassword).toHaveBeenCalledTimes(10);
    expect(answers.filter((res) => res.status === 401)).toHaveLength(10);
    expect(answers.filter((res) => res.status === 429)).toHaveLength(40);
  });

  it.each([
    ["blocked", { status: "inactive" }],
    ["expired", { expiresAt: new Date("2020-01-01") }],
  ])("a correct password of a %s account spends nothing", async (_name, over) => {
    storageMock.validatePassword.mockResolvedValue({ ...user, ...over });
    for (let i = 0; i < 15; i += 1) expect((await login("kate@test.com", "right")).status).toBe(403);
  });

  it("a failure of the server is not a failure of the person", async () => {
    storageMock.validatePassword.mockRejectedValue(new Error("db down"));
    for (let i = 0; i < 15; i += 1) expect((await login("kate@test.com", "right")).status).toBe(500);
  });

  it.each([[{ email: ["a@b.c"], password: "x" }], [{ email: "a@b.c", password: { $ne: 1 } }]])(
    "refuses a body that is not two strings: %j", async (body) => {
      const res = await request(app).post("/api/auth/login").set("X-Forwarded-For", address).send(body);
      expect(res.status).toBe(400);
      expect(storageMock.validatePassword).not.toHaveBeenCalled();
    });
});
