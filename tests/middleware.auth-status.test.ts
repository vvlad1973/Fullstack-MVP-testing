/**
 * @module tests/middleware.auth-status
 *
 * A session whose account was blocked, deleted or ran out of its term after
 * sign-in must not keep working: every guard refuses it and says why. The
 * account is read once per request, however many guards the route has.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import session from "express-session";

const { storageMock } = vi.hoisted(() => ({
  storageMock: { getUser: vi.fn(), getUserRoles: vi.fn().mockResolvedValue(["administrator"]) },
}));

vi.mock("../server/storage", () => ({ storage: storageMock }));

import { requireAuth, requirePermission, requireUserContext } from "../server/middleware/auth";

function makeApp() {
  const app = express();
  app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
  app.use((req: any, _res: any, next: any) => {
    req.session.userId = "u1";
    next();
  });
  app.get("/cap", requirePermission("users.read"), (_req, res) => res.json({ ok: true }));
  app.get("/ctx", requireUserContext, (_req, res) => res.json({ ok: true }));
  app.get("/auth", requireAuth, (req, res) => res.json({ ok: true, id: req.currentUser?.id }));
  app.get("/chain", requireAuth, requireUserContext, requirePermission("users.read"), (_req, res) => res.json({ ok: true }));
  return app;
}

const baseUser = { id: "u1", email: "a@test.com", name: "A", status: "active" };
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

describe("auth guards refuse blocked statuses", () => {
  // In braces on purpose: a function returned from the hook is run as its teardown.
  beforeEach(() => { storageMock.getUser.mockReset(); });

  for (const path of ["/cap", "/ctx", "/auth"]) {
    it(`${path}: an active account passes`, async () => {
      storageMock.getUser.mockResolvedValue(baseUser);
      expect((await request(makeApp()).get(path)).status).toBe(200);
    });

    for (const status of ["inactive", "deleted"]) {
      it(`${path}: a ${status} account gets 403`, async () => {
        storageMock.getUser.mockResolvedValue({ ...baseUser, status });
        const res = await request(makeApp()).get(path);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("account_blocked");
      });
    }

    it(`${path}: an account whose term ran out long ago gets 403`, async () => {
      storageMock.getUser.mockResolvedValue({ ...baseUser, expiresAt: daysAgo(5) });
      const res = await request(makeApp()).get(path);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("account_expired");
    });

    it(`${path}: an open session lives a day past the term`, async () => {
      storageMock.getUser.mockResolvedValue({ ...baseUser, expiresAt: new Date(Date.now() - 60 * 60 * 1000) });
      expect((await request(makeApp()).get(path)).status).toBe(200);
    });

    it(`${path}: a storage failure is a 500, not a pass`, async () => {
      storageMock.getUser.mockRejectedValue(new Error("db down"));
      expect((await request(makeApp()).get(path)).status).toBe(500);
    });
  }

  describe("until the first sign-in is completed", () => {
    /** The guards as the application mounts them: one route inside `/api/auth`, one outside. */
    function api(magic = false) {
      const app = express();
      app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
      app.use((req: any, _res: any, next: any) => {
        req.session.userId = "u1";
        if (magic) req.session.magic = { assignmentId: "a1", testId: "t1", purpose: "attempt" };
        next();
      });
      const auth = express.Router();
      auth.get("/anything", requireAuth, (_req, res) => res.json({ ok: true }));
      app.use("/api/auth", auth);
      const users = express.Router();
      users.get("/", requirePermission("users.read"), (_req, res) => res.json({ ok: true }));
      app.use("/api/users", users);
      app.use("/api/authors", users);
      return app;
    }

    for (const [name, state] of [
      ["the password is temporary", { mustChangePassword: true, gdprConsent: true }],
      ["the consent is missing", { mustChangePassword: false, gdprConsent: false }],
    ] as const) {
      it(`${name}: only /api/auth answers`, async () => {
        storageMock.getUser.mockResolvedValue({ ...baseUser, ...state });
        for (const path of ["/api/users", "/api/authors"]) {
          const res = await request(api()).get(path);
          expect(res.status).toBe(403);
          expect(res.body.code).toBe("first_login_required");
        }
        expect((await request(api()).get("/api/auth/anything")).status).toBe(200);
      });

      it(`${name}: a session opened by a link is not asked`, async () => {
        storageMock.getUser.mockResolvedValue({ ...baseUser, ...state });
        expect((await request(api(true)).get("/api/users")).status).toBe(200);
      });
    }
  });

  it("requireAuth: a session whose user no longer exists is anonymous", async () => {
    storageMock.getUser.mockResolvedValue(undefined);
    expect((await request(makeApp()).get("/auth")).status).toBe(401);
  });

  it("requireAuth hands the loaded user to the handler", async () => {
    storageMock.getUser.mockResolvedValue(baseUser);
    expect((await request(makeApp()).get("/auth")).body.id).toBe("u1");
  });

  it("reads the account once, whatever the number of guards on the route", async () => {
    storageMock.getUser.mockResolvedValue(baseUser);
    expect((await request(makeApp()).get("/chain")).status).toBe(200);
    expect(storageMock.getUser).toHaveBeenCalledTimes(1);
  });
});
