import { Router } from "express";
import crypto from "node:crypto";
import { storage } from "../storage";
import { requireAuth } from "../middleware/auth";
import { getEffectiveRoles, getUserCapabilities } from "../services/access";
import { sendPasswordResetEmail } from "../email";
import { maskEmail } from "../utils/mask-email";
import { logger, audit, requestContext } from "../logger";
import { config, appBaseUrl } from "../config";
import { FailureLimiter } from "../utils/failure-limiter";
import { hashEmail } from "../utils/crypto";
import type { User } from "@shared/schema";
import { endUserSessions } from "../services/user-sessions";
import { refusedPassword } from "../utils/password-refusal";
import { ACCOUNT_REFUSED, OPEN_SESSION_GRACE_MS, accountRefusal } from "../services/account-access";
import "../middleware/magic-scope";

const router = Router();

/**
 * The one answer of `POST /forgot-password`, whatever happened to the request: an unknown address,
 * an external participant, a spent hourly budget or a letter on its way. Anything that differs —
 * a status, a field, the time an SMTP exchange takes — tells an anonymous caller which addresses
 * are registered (FIX-003).
 */
const RESET_REQUESTED = {
  success: true,
  message: "If this email exists, a reset link has been sent",
} as const;

/** The window both sign-in limits count failures in. */
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/**
 * Failed sign-ins, twice over: of one account from one address, and of an address as a whole.
 * A correct password spends neither — counted per sign-in, the limit refused the eleventh person
 * of a class behind one address.
 */
const failuresByAccount = new FailureLimiter(() => config.limits.loginFailuresPerAccount, LOGIN_WINDOW_MS);
const failuresByAddress = new FailureLimiter(() => config.limits.loginFailuresPerAddress, LOGIN_WINDOW_MS);

/**
 * Take a place under both limits before the password is checked.
 *
 * @param ip Address of the caller.
 * @param email Address of the account; only its hash is kept.
 * @returns `release` to call once the attempt turned out not to be a wrong password, or
 *   `retryAfterMs` when the attempt is over a limit and must not be checked at all.
 */
function reserveLogin(ip: string, email: string): { release: () => void } | { retryAfterMs: number } {
  const accountKey = `${ip}|${hashEmail(email)}`;
  const account = failuresByAccount.reserve(accountKey);
  if (!account) return { retryAfterMs: failuresByAccount.retryAfterMs(accountKey) };
  const address = failuresByAddress.reserve(ip);
  if (!address) {
    account.release();
    return { retryAfterMs: failuresByAddress.retryAfterMs(ip) };
  }
  return {
    release: () => {
      account.release();
      address.release();
    },
  };
}

// POST /api/auth/login
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password || typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Email and password required" });
    }

    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const attempt = reserveLogin(ip, email);
    if ("retryAfterMs" in attempt) {
      logger.warn(`Login failure limit exceeded for IP: ${ip}`, "auth");
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(attempt.retryAfterMs / 1000))));
      return res.status(429).json({ error: "Too many failed login attempts. Try again later.", code: "rate_limited" });
    }

    let user: User | null;
    try {
      user = await storage.validatePassword(email, password);
    } catch (error) {
      attempt.release();
      throw error;
    }
    if (!user) {
      logger.warn(`Failed login attempt: ${maskEmail(email)} from ${ip}`, "auth");
      audit.login({ maskedEmail: maskEmail(email) }, false, ip);
      return res.status(401).json({ error: "Invalid credentials" });
    }
    attempt.release();

    // The reason is named only here, behind a correct password: an outsider learns nothing from it.
    const refusal = accountRefusal(user, new Date());
    if (refusal) {
      logger.warn(`Login refused - account ${refusal}: ${user.id} from ${ip}`, "auth");
      return res.status(403).json(ACCOUNT_REFUSED[refusal]);
    }

    await storage.updateUserLastLogin(user.id);
    logger.info(`User logged in: ${user.id} from ${ip}`, "auth");
    audit.login({ targetUserId: user.id }, true, ip);

    // Подтягиваем userId в контекст запроса сразу после логина
    const ctx = requestContext.getStore();
    if (ctx) ctx.userId = user.id;

    // The sign-in opens its own session: an id known before the password was presented gives
    // nothing afterwards, and the mark of a magic-link session stays behind with the old one.
    await new Promise<void>((resolve, reject) =>
      req.session.regenerate((err) => (err ? reject(err) : resolve())),
    );
    req.session.userId = user.id;

    // Явно сохраняем сессию перед ответом — гарантирует что сессия в store
    // до того как браузер отправит следующий запрос с cookie
    await new Promise<void>((resolve, reject) => {
      req.session.save((err) => {
        if (err) {
          logger.error("Session save error: " + err.message, "auth");
          reject(err);
        } else {
          resolve();
        }
      });
    });

    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        roles: await getEffectiveRoles(user),
        permissions: [...(await getUserCapabilities(user))],
        status: user.status,
        mustChangePassword: user.mustChangePassword,
        gdprConsent: user.gdprConsent,
      },
    });
  } catch (error) {
    logger.error("Login error: " + (error as Error).message, "auth")
    res.status(500).json({ error: "Login failed" });
  }
});

// POST /api/auth/logout
router.post("/logout", async (req, res) => {
  const userId = req.session.userId;
  if (userId) {
    logger.info(`User logged out: ${userId}`, "auth");
  }
  audit.logout();
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

// POST /api/auth/change-password
router.post("/change-password", requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "Current password and new password required" });
    }
    const refusal = refusedPassword(newPassword);
    if (refusal) return res.status(400).json(refusal);

    const user = req.currentUser!;

    // PRD-54 BR-54-42: an account without email has no password either and never signs in;
    // the session here cannot be its own, so refuse rather than check against nothing.
    if (!user.email) {
      return res.status(400).json({ error: "Account has no password" });
    }
    const isValid = await storage.validatePassword(user.email, currentPassword);
    if (!isValid) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    await storage.updateUserPassword(user.id, newPassword);
    audit.passwordChange(user.id);
    await endUserSessions(req.sessionStore, user.id, req.sessionID);
    res.json({ success: true });
  } catch (error) {
    logger.error("Change password error: " + (error as Error).message, "auth");
    res.status(500).json({ error: "Failed to change password" });
  }
});

// GET /api/auth/me
router.get("/me", async (req, res) => {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  try {
    const user = await storage.getUser(req.session.userId);
    if (!user) {
      req.session.destroy(() => {});
      return res.status(401).json({ error: "User not found" });
    }

    const refusal = accountRefusal(user, new Date(), OPEN_SESSION_GRACE_MS);
    if (refusal) {
      req.session.destroy(() => {});
      return res.status(403).json(ACCOUNT_REFUSED[refusal]);
    }

    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        roles: await getEffectiveRoles(user),
        permissions: [...(await getUserCapabilities(user))],
        status: user.status,
        mustChangePassword: user.mustChangePassword,
        gdprConsent: user.gdprConsent,
        // Present only for a session opened by an assignment link; the client uses
        // it to keep the interface inside that one test.
        magicScope: req.session.magic
          ? { testId: req.session.magic.testId, purpose: req.session.magic.purpose }
          : null,
      },
    });
  } catch (error) {
    logger.error("Get me error: " + (error as Error).message, "auth");
    res.status(500).json({ error: "Failed to get user" });
  }
});

// POST /api/auth/forgot-password
router.post("/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email required" });
    }

    const user = await storage.getUserByEmail(email);

    // Всегда возвращаем успех (чтобы не раскрывать существование email)
    if (!user) {
      return res.json(RESET_REQUESTED);
    }

    // PRD-28: an external participant has no password to reset. The answer is the
    // same neutral one the unknown-address branch gives, so the reply does not
    // disclose that the address exists as an external account. Nothing is
    // written to the journal either: the unknown-address branch above writes
    // nothing, and a line of its own — even one naming no address — would, by
    // its timestamp against the request, confirm that the address exists. The
    // two refusals must be identical from the outside, answer and record alike.
    // An account found by its email always has one; the check only narrows the type and keeps
    // the email-less external participant (PRD-54 BR-54-42) on the same neutral answer.
    if (user.isExternal || !user.email) {
      return res.json(RESET_REQUESTED);
    }

    // Проверяем почасовой лимит писем (значение из настроек:
    // limits.passwordEmailsPerHour; бюджет общий с приглашением задать пароль)
    const recentTokens = await storage.getRecentTokensCount(user.id, 1);
    if (recentTokens >= config.limits.passwordEmailsPerHour) {
      logger.info(`Password reset over the hourly limit, no letter sent: ${maskEmail(user.email)}`, "auth");
      return res.json(RESET_REQUESTED);
    }

    // Генерируем токен
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    // Сохраняем токен
    const requestIp = req.ip || req.socket.remoteAddress || "unknown";
    await storage.createPasswordResetToken(user.id, tokenHash, requestIp);

    // Формируем ссылку
    const baseUrl = appBaseUrl();
    const resetLink = `${baseUrl}/reset-password?token=${token}`;

    logger.info(`Password reset requested: ${maskEmail(user.email)} from ${requestIp}`, "auth");

    // Development waits for the outcome: with the mail off, the answer carries the link instead.
    if (process.env.NODE_ENV === "development") {
      const emailSent = await sendPasswordResetEmail(user.email, resetLink);
      return res.json({ ...RESET_REQUESTED, ...(!emailSent && { devLink: resetLink }) });
    }

    // Everywhere else the answer does not wait: its delay would tell a registered address from an
    // unknown one. The failure is only logged — there is nobody left to report it to.
    void sendPasswordResetEmail(user.email, resetLink).catch((error: Error) =>
      logger.error("Password reset letter failed: " + error.message, "auth"),
    );

    // The reply carries no masked-address hint: a field present only for an
    // existing account tells an unauthenticated caller that the account exists —
    // the very disclosure the two neutral branches above avoid. The masked
    // address is still shown where the caller has already proven possession of
    // the mailbox: GET /verify-reset-token returns it for a valid link.
    res.json(RESET_REQUESTED);
  } catch (error) {
    logger.error("Forgot password error: " + (error as Error).message, "auth");
    res.status(500).json({ error: "Failed to process request" });
  }
});

// GET /api/auth/verify-reset-token
router.get("/verify-reset-token", async (req, res) => {
  try {
    const { token } = req.query;
    if (!token || typeof token !== "string") {
      return res.status(400).json({ error: "Token required" });
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const resetToken = await storage.getPasswordResetToken(tokenHash);

    if (!resetToken) {
      return res.status(400).json({ error: "Invalid or expired token" });
    }

    if (resetToken.usedAt) {
      return res.status(400).json({ error: "Token has already been used" });
    }

    if (new Date() > resetToken.expiresAt) {
      return res.status(400).json({ error: "Token has expired" });
    }

    const user = await storage.getUser(resetToken.userId);
    res.json({
      valid: true,
      emailHint: user?.email ? maskEmail(user.email) : null,
    });
  } catch (error) {
    logger.error("Verify reset token error: " + (error as Error).message, "auth");
    res.status(500).json({ error: "Failed to verify token" });
  }
});

// POST /api/auth/reset-password
router.post("/reset-password", async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ error: "Token and new password required" });
    }

    const refusal = refusedPassword(newPassword);
    if (refusal) return res.status(400).json(refusal);

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const resetToken = await storage.getPasswordResetToken(tokenHash);

    if (!resetToken) {
      return res.status(400).json({ error: "Invalid or expired token" });
    }

    if (resetToken.usedAt) {
      return res.status(400).json({ error: "Token has already been used" });
    }

    if (new Date() > resetToken.expiresAt) {
      return res.status(400).json({ error: "Token has expired" });
    }

    // The checks above only choose the text. The link is redeemed here, in one transaction: of two
    // simultaneous requests one gets through.
    const redeemed = await storage.consumePasswordResetToken(tokenHash, newPassword, new Date());
    if (!redeemed) {
      return res.status(400).json({ error: "Invalid or expired token" });
    }
    await endUserSessions(req.sessionStore, redeemed.userId);

    logger.info(`Password reset completed for user: ${resetToken.userId}`, "auth");
    res.json({ success: true, message: "Password has been reset successfully" });
  } catch (error) {
    logger.error("Reset password error: " + (error as Error).message, "auth");
    res.status(500).json({ error: "Failed to reset password" });
  }
});

// POST /api/auth/complete-first-login
router.post("/complete-first-login", requireAuth, async (req, res) => {
  try {
    const { newPassword, gdprConsent } = req.body;
    const user = req.currentUser!;
    const userId = user.id;

    if (!user.mustChangePassword && user.gdprConsent) {
      return res.status(400).json({ error: "First login already completed" });
    }

    // Everything is checked before anything is written.
    if (user.mustChangePassword && !newPassword) {
      return res.status(400).json({ error: "New password required", code: "password_required" });
    }
    if (newPassword) {
      const refusal = refusedPassword(newPassword);
      if (refusal) return res.status(400).json(refusal);
    }
    if (!user.gdprConsent && gdprConsent !== true) {
      return res.status(400).json({ error: "Consent required", code: "consent_required" });
    }

    if (newPassword) {
      await storage.updateUserPassword(userId, newPassword);
      await endUserSessions(req.sessionStore, userId, req.sessionID);
    }

    const updates: any = {
      mustChangePassword: false,
    };

    if (!user.gdprConsent) {
      updates.gdprConsent = true;
      updates.gdprConsentAt = new Date();
    }

    // Активируем пользователя если был pending
    if (user.status === "pending") {
      updates.status = "active";
    }

    await storage.updateUser(userId, updates);

    const updatedUser = await storage.getUser(userId);

    res.json({
      success: true,
      user: {
        id: updatedUser!.id,
        email: updatedUser!.email,
        name: updatedUser!.name,
        status: updatedUser!.status,
        mustChangePassword: updatedUser!.mustChangePassword,
        gdprConsent: updatedUser!.gdprConsent,
      },
    });
  } catch (error) {
    logger.error("Complete first login error: " + (error as Error).message, "auth");
    res.status(500).json({ error: "Failed to complete first login" });
  }
});

export default router;
