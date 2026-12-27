/**
 * @module server/middleware/auth
 *
 * The guards of the routes: a session, a user context, a capability.
 *
 * All of them go through one door, {@link loadOpenAccount}: the account is read once per request
 * and refused when it is blocked or past its term. A guard that only looked at the session let a
 * blocked person keep reading files and saving data until the session ran out.
 *
 * The same door holds an account whose first sign-in is not completed (temporary password, no
 * consent) inside `/api/auth`: the screen that asks for them is a courtesy, not a guard.
 */
import { Request, Response, NextFunction } from "express";
import { storage } from "../storage";
import { getEffectiveRoles } from "../services/access";
import { hasPermission, type Capability, type Role } from "@shared/access";
import type { User } from "@shared/schema";
import "./magic-scope";
import { ACCOUNT_REFUSED, OPEN_SESSION_GRACE_MS, accountRefusal } from "../services/account-access";

declare module "express-session" {
  interface SessionData {
    userId: string;
  }
}

declare global {
  namespace Express {
    interface Request {
      /** The account of the session, attached by the first guard of the route. */
      currentUser?: User;
      /** Effective roles (stored + configuration superadmin), attached by {@link requirePermission}. */
      effectiveRoles?: Role[];
    }
  }
}

/** Answer body of an account that has not replaced its temporary password or given its consent. */
const FIRST_LOGIN_REQUIRED = { error: "First login is not completed", code: "first_login_required" } as const;

/**
 * Whether the request must wait for the first sign-in to be completed. A session opened by an
 * assignment or review link is not asked: it admits one test and never had a password or a consent.
 *
 * @param req Request with a session.
 * @param user Account of the session.
 */
function awaitsFirstLogin(req: Request, user: User): boolean {
  if (user.mustChangePassword !== true && user.gdprConsent !== false) return false;
  return !req.session.magic && !/^\/api\/auth(\/|$)/i.test(req.baseUrl + req.path);
}

/**
 * The account of the session, read at most once per request and checked to be open.
 *
 * @param req Request with a session; the account is remembered in `req.currentUser`.
 * @param res Answered here when the account may not be used.
 * @param missing Status for a session whose user no longer exists.
 * @returns The account, or `null` when the answer has been sent.
 */
async function loadOpenAccount(req: Request, res: Response, missing: 401 | 403): Promise<User | null> {
  const user = req.currentUser ?? (await storage.getUser(req.session.userId as string));
  if (!user) {
    res.status(missing).json({ error: missing === 401 ? "Unauthorized" : "Forbidden" });
    return null;
  }
  const refusal = accountRefusal(user, new Date(), OPEN_SESSION_GRACE_MS);
  if (refusal) {
    res.status(403).json(ACCOUNT_REFUSED[refusal]);
    return null;
  }
  if (awaitsFirstLogin(req, user)) {
    res.status(403).json(FIRST_LOGIN_REQUIRED);
    return null;
  }
  req.currentUser = user;
  return user;
}

/**
 * Middleware: any signed-in user whose account is open. The account is left in
 * `req.currentUser`, so a handler behind this guard does not read it again.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    if (!(await loadOpenAccount(req, res, 401))) return;
  } catch {
    return res.status(500).json({ error: "Authorization error" });
  }
  next();
}

/**
 * Middleware: authenticated user context WITHOUT a capability gate (PRD-15
 * FR-09). Loads the user and effective roles so an object-level check
 * (`requireTestScope`) can run on endpoints whose access is purely scope-based
 * — e.g. test design/screen assets are readable by anyone who may READ the
 * test, including learners it is assigned to (role-model.md 6.4).
 */
export async function requireUserContext(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const user = await loadOpenAccount(req, res, 403);
    if (!user) return;
    req.effectiveRoles = await getEffectiveRoles(user);
  } catch {
    return res.status(500).json({ error: "Authorization error" });
  }
  next();
}

/**
 * Middleware factory: require the given capability (PRD-13). Loads the user and
 * their effective roles (stored roles plus the configuration superadmin) and
 * checks the role -> permission map. Object-level scope (test ownership and
 * grants) is enforced by the route handler via the test-access service. On
 * success the resolved user and roles are attached to the request for reuse.
 *
 * Added alongside the legacy `requireAuthor` / `requireLearner` guards; endpoints
 * are migrated to it in a later phase (PRD-13 implementation plan, Phase 3).
 */
export function requirePermission(capability: Capability) {
  return requireAnyPermission([capability]);
}

/**
 * Middleware factory: require ANY of the given capabilities.
 *
 * For endpoints shared by several tasks, where the precise right is known only after the
 * request is read — e.g. the «Импорт» file inspection, open to whoever may import any kind of
 * file, which then refuses a kind the caller has no right to (stage E6, 2026-10-02).
 *
 * @param capabilities one of them is enough
 */
export function requireAnyPermission(capabilities: readonly Capability[]) {
  return async function (req: Request, res: Response, next: NextFunction) {
    if (!req.session.userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const user = await loadOpenAccount(req, res, 403);
      if (!user) return;
      const roles = await getEffectiveRoles(user);
      if (!capabilities.some(capability => hasPermission(roles, capability))) {
        return res.status(403).json({ error: "Forbidden" });
      }
      req.effectiveRoles = roles;
    } catch {
      return res.status(500).json({ error: "Authorization error" });
    }
    next();
  };
}
