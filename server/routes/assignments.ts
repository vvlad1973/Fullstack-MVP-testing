import { Router } from "express";
import { audit, logger } from "../logger";
import { config } from "../config";
import { storage } from "../storage";
import { requirePermission } from "../middleware/auth";
import { requireTestScope, requireAssignmentScope } from "../middleware/test-scope";
import { respondWorkbookReadError, workbookUploadSingle } from "../middleware/upload";
import {
  buildRecipientTemplateWorkbook,
  readGivenRows,
  recipientRefusalMessage,
} from "../services/recipient-list";
import {
  classifyParticipants,
  ParticipantsInviteError,
  parseParticipantsWorkbook,
  runParticipantsInvite,
  type ParticipantPreviewRow,
} from "../services/participants-invite";
import {
  deliverAssignmentLink,
  resendTokenExpiry,
  // Срок жизни magic link считается там же, где ссылка выпускается.
  resolveAssignmentTokenExpiry as resolveTokenExpiry,
  type DeliverAssignmentLinkResult,
  type ResendTerm,
} from "../services/assignment-link";
import { calendarDayOf, InvalidDayError, parseDay } from "../utils/calendar-day";
import type { RichTextFormat } from "@shared/template/rich-text";
import { isDeletedUser } from "@shared/users/deleted-user";

const router = Router();

// ─── Сроки назначения ─────────────────────────────────────────────────────────

/** A term of the request that is not a date; the name of the field travels in `field`. */
const invalidTerm = (field: string) => ({
  code: "invalid_date",
  field,
  error: "Срок указан неверно: такой даты нет",
});

/** The two terms of an assignment as the request carries them. */
interface RequestedTerms {
  dueDate: Date | null;
  linkExpiresAt: Date | null;
}

/**
 * Read the terms of an assignment from a request body.
 *
 * @param body Request body with optional `dueDate` and `linkExpiresAt`.
 * @returns The terms, or the refusal to answer 400 with.
 */
function readTerms(body: Record<string, unknown>): RequestedTerms | { refusal: ReturnType<typeof invalidTerm> } {
  const terms: RequestedTerms = { dueDate: null, linkExpiresAt: null };
  for (const field of ["dueDate", "linkExpiresAt"] as const) {
    try {
      terms[field] = parseDay(body[field]) ?? null;
    } catch (error) {
      if (error instanceof InvalidDayError) return { refusal: invalidTerm(field) };
      throw error;
    }
  }
  return terms;
}

/**
 * Remember the term of the links that have just been issued again after the old one ran out:
 * the list of assignments shows it, and people added to the group later get the same one.
 */
async function rememberRenewedTerm(assignmentId: string, term: ResendTerm): Promise<void> {
  if (!term.renewed) return;
  await storage.setAssignmentLinkExpiry(assignmentId, parseDay(calendarDayOf(term.expiresAt))!);
}

/**
 * What the screen is told about a link that was sent again.
 *
 * @param issued Whether a link was minted at all: an account with rights gets a letter without one,
 *   and then there is no term to name.
 * @param term The term the link got.
 */
function linkTermAnswer(issued: boolean, term: ResendTerm): { expiresOn: string | null; renewed: boolean } {
  return { expiresOn: issued ? calendarDayOf(term.expiresAt) : null, renewed: issued && term.renewed };
}

/** The answer of a resend to one person. */
function resendAnswer(outcome: DeliverAssignmentLinkResult, term: ResendTerm) {
  return {
    success: true, issued: outcome.issued, delivered: outcome.delivered, ...linkTermAnswer(outcome.issued, term),
  };
}

// ─── Отправить письмо пользователю ───────────────────────────────────────────
async function notifyUser(opts: {
  userId: string;
  assignmentId: string;
  testId: string;
  testTitle: string;
  testDescription?: string | null;
  /** PRD-59: format of `testDescription`; absent = plain. */
  testDescriptionFormat?: RichTextFormat | null;
  dueDate?: Date | null;
  expiresAt: Date;
}) {
  const user = await storage.getUser(opts.userId);
  // PRD-54 BR-54-42: an account without email has nowhere to receive the letter.
  if (!user || !user.email) return;

  // email зашифрован — расшифровываем
  let email = "";
  try {
    email = await (user.email ? (user.email.includes("@") ? user.email : "") : "");
    if (!email) {
      const { decryptEmail } = await import("../utils/crypto");
      email = await decryptEmail(user.email);
    }
  } catch {
    logger.warn(`Could not decrypt email for user ${opts.userId}`);
    return;
  }

  if (!email) return;

  // Decides may-issue-or-withhold (D-3) and delivers the letter either way.
  await deliverAssignmentLink({
    user,
    email,
    assignmentId: opts.assignmentId,
    testId: opts.testId,
    testTitle: opts.testTitle,
    testDescription: opts.testDescription,
    testDescriptionFormat: opts.testDescriptionFormat,
    dueDate: opts.dueDate,
    expiresAt: opts.expiresAt,
  });
}

// ─── GET /api/tests/:id/assignments ──────────────────────────────────────────
router.get("/tests/:id/assignments", requirePermission("assignments.manage"), requireTestScope("assign"), async (req, res) => {
  try {
    const test = await storage.getTest(req.params.id);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const assignments = await storage.getTestAssignments(req.params.id);

    const enrichedAssignments = await Promise.all(
      assignments.map(async (assignment) => {
        let user = null;
        let group = null;

        if (assignment.userId) {
          const u = await storage.getUser(assignment.userId);
          // The assignment of a deleted user stays as history (it still counts in analytics), but
          // the person is no longer listed among the assigned (design 2026-12-23, section 5).
          if (u && isDeletedUser(u)) return null;
          if (u) {
            const { passwordHash, ...safeUser } = u;
            user = safeUser;
          }
        }

        // Статус токена (берём последний активный)
        const tokens = await storage.getAssignmentAccessTokensByAssignment(assignment.id);
        const activeTokens = tokens.filter(t => !t.revokedAt && t.expiresAt > new Date());
        const activeToken = activeTokens[0];

        let groupMemberIds: string[] = [];
        if (assignment.groupId) {
          const row = await storage.getGroup(assignment.groupId);
          const members = await storage.getGroupUsers(assignment.groupId);
          groupMemberIds = members.map(m => m.id);
          // Строка группы: сколько в ней людей и у скольких из них ссылка работает — по тому же
          // правилу, что «Активна» в раскрытой строке. Вышедший из группы там не показан и здесь не считается.
          const linked = new Set(activeTokens.map(t => t.userId));
          group = row && {
            ...row,
            userCount: members.length,
            activeLinkCount: members.filter(m => linked.has(m.id)).length,
          };
        }

        const tokenStatus = activeToken ? "active"
          : tokens.some(t => !t.revokedAt && t.expiresAt <= new Date()) ? "expired"
          : tokens.some(t => t.revokedAt) ? "revoked"
          : "none";

        return { ...assignment, user, group, groupMemberIds, tokenStatus, tokenId: activeToken?.id ?? null };
      })
    );

    res.json(enrichedAssignments.filter(Boolean));
  } catch (error) {
    logger.error("Get test assignments error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to fetch assignments" });
  }
});

// ─── POST /api/tests/:id/assignments ─────────────────────────────────────────
router.post("/tests/:id/assignments", requirePermission("assignments.manage"), requireTestScope("assign"), async (req, res) => {
  try {
    const { userId, groupId } = req.body;

    if (!userId && !groupId) {
      return res.status(400).json({ error: "userId or groupId is required" });
    }

    const terms = readTerms(req.body);
    if ("refusal" in terms) return res.status(400).json(terms.refusal);
    const { dueDate, linkExpiresAt } = terms;

    const test = await storage.getTest(req.params.id);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const expiresAt = resolveTokenExpiry(linkExpiresAt, dueDate);

    if (userId) {
      const user = await storage.getUser(userId);
      if (!user || isDeletedUser(user)) return res.status(404).json({ error: "User not found" });
    }

    if (groupId) {
      const group = await storage.getGroup(groupId);
      if (!group) return res.status(404).json({ error: "Group not found" });
    }

    const assignment = await storage.createTestAssignment({
      testId: req.params.id,
      userId: userId || null,
      groupId: groupId || null,
      dueDate,
      linkExpiresAt,
      assignedBy: req.session.userId!,
    });

    // Отправляем письма
    if (userId) {
      notifyUser({
        userId,
        assignmentId: assignment.id,
        testId: req.params.id,
        testTitle: test.title,
        testDescription: test.description,
        testDescriptionFormat: test.descriptionFormat,
        dueDate,
        expiresAt,
      }).catch(e => logger.error("Assignment email error: " + e.message));
    }

    if (groupId) {
      const groupUsers = await storage.getGroupUsers(groupId);
      for (const u of groupUsers) {
        notifyUser({
          userId: u.id,
          assignmentId: assignment.id,
          testId: req.params.id,
          testTitle: test.title,
          testDescription: test.description,
          testDescriptionFormat: test.descriptionFormat,
          dueDate,
          expiresAt,
        }).catch(e => logger.error("Assignment email error: " + e.message));
      }
    }

    res.status(201).json(assignment);
  } catch (error) {
    logger.error("Create assignment error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to create assignment" });
  }
});

// ─── POST /api/tests/:id/assignments/bulk ────────────────────────────────────
router.post("/tests/:id/assignments/bulk", requirePermission("assignments.manage"), requireTestScope("assign"), async (req, res) => {
  try {
    const { userIds, groupIds } = req.body;

    if ((!userIds || userIds.length === 0) && (!groupIds || groupIds.length === 0)) {
      return res.status(400).json({ error: "userIds or groupIds is required" });
    }

    const terms = readTerms(req.body);
    if ("refusal" in terms) return res.status(400).json(terms.refusal);
    const { dueDate, linkExpiresAt } = terms;

    const test = await storage.getTest(req.params.id);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const expiresAt = resolveTokenExpiry(linkExpiresAt, dueDate);

    const assignments: any[] = [];

    if (userIds && userIds.length > 0) {
      for (const userId of userIds) {
        const assignment = await storage.createTestAssignment({
          testId: req.params.id,
          userId,
          groupId: null,
          dueDate,
          linkExpiresAt,
          assignedBy: req.session.userId!,
        });
        assignments.push(assignment);
        notifyUser({
          userId,
          assignmentId: assignment.id,
          testId: req.params.id,
          testTitle: test.title,
          testDescription: test.description,
          testDescriptionFormat: test.descriptionFormat,
          dueDate,
          expiresAt,
        }).catch(e => logger.error("Assignment email error: " + e.message));
      }
    }

    if (groupIds && groupIds.length > 0) {
      for (const groupId of groupIds) {
        const assignment = await storage.createTestAssignment({
          testId: req.params.id,
          userId: null,
          groupId,
          dueDate,
          linkExpiresAt,
          assignedBy: req.session.userId!,
        });
        assignments.push(assignment);
        const groupUsers = await storage.getGroupUsers(groupId);
        for (const u of groupUsers) {
          notifyUser({
            userId: u.id,
            assignmentId: assignment.id,
            testId: req.params.id,
            testTitle: test.title,
            testDescription: test.description,
            testDescriptionFormat: test.descriptionFormat,
            dueDate,
            expiresAt,
          }).catch(e => logger.error("Assignment email error: " + e.message));
        }
      }
    }

    res.status(201).json(assignments);
  } catch (error) {
    logger.error("Bulk create assignments error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to create assignments" });
  }
});

// ─── DELETE /api/assignments/:id ──────────────────────────────────────────────
router.delete("/assignments/:id", requirePermission("assignments.manage"), requireAssignmentScope("id"), async (req, res) => {
  try {
    // Отзываем все токены назначения перед удалением
    await storage.revokeAssignmentAccessTokensByAssignment(req.params.id);
    const success = await storage.deleteTestAssignment(req.params.id);
    if (!success) return res.status(404).json({ error: "Assignment not found" });
    res.json({ success: true });
  } catch (error) {
    logger.error("Delete assignment error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to delete assignment" });
  }
});

// ─── PATCH /api/assignment-tokens/:id/revoke ──────────────────────────────────
// Token revoke is keyed by token id; per-test scope (token -> assignment -> test)
// is not resolved here, so this is gated by capability only. Admin/superadmin
// always pass; for managers this is a known scope gap to tighten later.
router.patch("/assignment-tokens/:id/revoke", requirePermission("assignments.manage"), async (req, res) => {
  try {
    await storage.revokeAssignmentAccessToken(req.params.id);
    res.json({ success: true });
  } catch (error) {
    logger.error("Revoke token error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to revoke token" });
  }
});

// ─── POST /api/assignments/:id/resend ─────────────────────────────────────────
router.post("/assignments/:id/resend", requirePermission("assignments.manage"), requireAssignmentScope("id"), async (req, res) => {
  try {
    const assignment = await storage.getAssignment(req.params.id);
    if (!assignment) return res.status(404).json({ error: "Assignment not found" });
    // The links of a group are sent by /resend-group: this path revokes ALL links of the assignment.
    if (!assignment.userId) return res.status(400).json({ error: "Not a personal assignment" });

    const test = await storage.getTest(assignment.testId);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const user = await storage.getUser(assignment.userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    // PRD-54 BR-54-42: an account without email cannot receive the link, and the server says so
    // explicitly — BEFORE revoking: a resend that cannot deliver must not take away the working link.
    if (!user.email) return res.status(400).json({ error: "Account has no email", field: "email" });

    // Отзываем старые токены. Это остаётся штатным действием независимо от
    // того, будет ли выпущен новый (revocation of an existing link is always
    // safe; only the re-issuance of a NEW passwordless link is gated below).
    await storage.revokeAssignmentAccessTokensByAssignment(req.params.id);

    let email = "";
    try {
      if (user.email && user.email.includes("@")) {
        email = user.email;
      } else if (user.email) {
        const { decryptEmail } = await import("../utils/crypto");
        email = await decryptEmail(user.email);
      }
    } catch {
      return res.status(400).json({ error: "Cannot decrypt user email" });
    }

    // D-3: decides may-issue-or-withhold and delivers the letter either way.
    // `revokeExisting: false` — already revoked above (whole-assignment revoke).
    const term = resendTokenExpiry(assignment);
    const outcome = await deliverAssignmentLink({
      user,
      email,
      assignmentId: assignment.id,
      testId: assignment.testId,
      testTitle: test.title,
      testDescription: test.description,
      testDescriptionFormat: test.descriptionFormat,
      dueDate: assignment.dueDate,
      expiresAt: term.expiresAt,
      revokeExisting: false,
    });
    if (outcome.issued) await rememberRenewedTerm(assignment.id, term);

    res.json(resendAnswer(outcome, term));
  } catch (error) {
    logger.error("Resend assignment error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to resend" });
  }
});

// ─── GET /api/assignments/:id/group-users — участники группового назначения ───
router.get("/assignments/:id/group-users", requirePermission("assignments.manage"), requireAssignmentScope("id"), async (req, res) => {
  try {
    const assignment = await storage.getAssignment(req.params.id);
    if (!assignment) return res.status(404).json({ error: "Assignment not found" });
    if (!assignment.groupId) return res.status(400).json({ error: "Not a group assignment" });

    const groupUsers = await storage.getGroupUsers(assignment.groupId);
    const tokens = await storage.getAssignmentAccessTokensByAssignment(req.params.id);

    // Decrypt emails and attach token status per user
    const { decryptEmail } = await import("../utils/crypto");
    const users = await Promise.all(groupUsers.map(async (u) => {
      let email = u.email;
      try {
        if (u.email && !u.email.includes("@")) {
          email = await decryptEmail(u.email);
        }
      } catch {}
      const token = tokens.find(t => t.userId === u.id && !t.revokedAt && t.expiresAt > new Date());
      return {
        id: u.id,
        email,
        name: u.name,
        status: u.status,
        tokenStatus: token ? "active" : tokens.find(t => t.userId === u.id) ? "revoked" : "none",
      };
    }));

    res.json(users);
  } catch (error) {
    logger.error("Get group assignment users error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to get group users" });
  }
});

// ─── POST /api/assignments/:id/resend-group — обновить ссылки для всей группы ─
router.post("/assignments/:id/resend-group", requirePermission("assignments.manage"), requireAssignmentScope("id"), async (req, res) => {
  try {
    const assignment = await storage.getAssignment(req.params.id);
    if (!assignment) return res.status(404).json({ error: "Assignment not found" });
    if (!assignment.groupId) return res.status(400).json({ error: "Not a group assignment" });

    const test = await storage.getTest(assignment.testId);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const groupUsers = await storage.getGroupUsers(assignment.groupId);

    // Revoke all existing tokens for this assignment
    await storage.revokeAssignmentAccessTokensByAssignment(req.params.id);

    const { decryptEmail } = await import("../utils/crypto");
    const term = resendTokenExpiry(assignment);
    let sent = 0;
    let issued = false;

    for (const u of groupUsers) {
      let email = u.email;
      try {
        if (u.email && !u.email.includes("@")) {
          email = await decryptEmail(u.email);
        }
      } catch { continue; }

      // D-3: decides may-issue-or-withhold and delivers the letter either way.
      // `revokeExisting: false` — already revoked above for the whole assignment.
      const outcome = await deliverAssignmentLink({
        user: u,
        email,
        assignmentId: assignment.id,
        testId: assignment.testId,
        testTitle: test.title,
        testDescription: test.description,
        testDescriptionFormat: test.descriptionFormat,
        dueDate: assignment.dueDate,
        expiresAt: term.expiresAt,
        revokeExisting: false,
      });
      if (outcome.issued) issued = true;
      if (outcome.delivered) sent++;
    }
    if (issued) await rememberRenewedTerm(assignment.id, term);

    res.json({ success: true, sent, notSent: groupUsers.length - sent, ...linkTermAnswer(issued, term) });
  } catch (error) {
    logger.error("Resend group assignment error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to resend group" });
  }
});

// ─── POST /api/assignments/:id/resend-user/:userId — обновить ссылку одному пользователю в группе
router.post("/assignments/:id/resend-user/:userId", requirePermission("assignments.manage"), requireAssignmentScope("id"), async (req, res) => {
  try {
    const { id: assignmentId, userId } = req.params;
    const assignment = await storage.getAssignment(assignmentId);
    if (!assignment) return res.status(404).json({ error: "Assignment not found" });

    const test = await storage.getTest(assignment.testId);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const user = await storage.getUser(userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    // PRD-54 BR-54-42: same explicit refusal as /resend, before anything is revoked.
    if (!user.email) return res.status(400).json({ error: "Account has no email", field: "email" });

    // Отзываем старые токены этого пользователя для данного назначения. Стоит
    // независимо от того, будет ли выпущен новый (see /resend, /resend-group).
    await storage.revokeAssignmentAccessTokensByAssignmentAndUser(assignmentId, userId);

    const { decryptEmail } = await import("../utils/crypto");
    let email = user.email;
    try {
      if (user.email && !user.email.includes("@")) email = await decryptEmail(user.email);
    } catch { return res.status(400).json({ error: "Cannot decrypt user email" }); }

    // D-3: decides may-issue-or-withhold and delivers the letter either way.
    // `revokeExisting: false` — already revoked above.
    const term = resendTokenExpiry(assignment);
    const outcome = await deliverAssignmentLink({
      user,
      email,
      assignmentId,
      testId: assignment.testId,
      testTitle: test.title,
      testDescription: test.description,
      testDescriptionFormat: test.descriptionFormat,
      dueDate: assignment.dueDate,
      expiresAt: term.expiresAt,
      revokeExisting: false,
    });

    // The term is not written to the assignment: the links of the others keep the old one.
    res.json(resendAnswer(outcome, term));
  } catch (error) {
    logger.error("Resend user assignment error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to resend" });
  }
});

// ─── PATCH /api/assignments/:id/revoke-user/:userId — отозвать ссылку пользователя в группе
router.patch("/assignments/:id/revoke-user/:userId", requirePermission("assignments.manage"), requireAssignmentScope("id"), async (req, res) => {
  try {
    const { id: assignmentId, userId } = req.params;
    await storage.revokeAssignmentAccessTokensByAssignmentAndUser(assignmentId, userId);
    res.json({ success: true });
  } catch (error) {
    logger.error("Revoke user token error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to revoke" });
  }
});

// ─── Рассылка списком из файла (PRD-28) ──────────────────────────────────────
// The two endpoints that act on accounts — preview and run — carry the full
// gate of FR-22: the capability to assign, the capability to create accounts
// (the run brings participants into being), and the object-level `assign` scope
// on THIS test. Two `requirePermission` in one chain is intended: each is an
// independent gate that either answers 403 or hands over to the next, and the
// capability model has no "all of these" form. The template download and the
// export mark create nothing, so they stop at `assignments.manage` + scope.

/** Multipart field the participants workbook arrives in. */
const participantsUpload = workbookUploadSingle("file");

// ─── POST /api/tests/:id/participants/preview — разбор списка (FR-11, FR-29) ──
router.post(
  "/tests/:id/participants/preview",
  requirePermission("assignments.manage"),
  requirePermission("users.create"),
  requireTestScope("assign"),
  participantsUpload,
  async (req, res) => {
    try {
      // Два источника строк, одна классификация: книга и набранный вручную
      // список (раздел 16). Развилка здесь последняя — дальше пути неразличимы.
      const rows = req.file
        ? await parseParticipantsWorkbook(req.file.buffer, {
          maxRows: config.limits.participantsImportMaxRows,
        })
        : readGivenRows(req.body?.rows, config.limits.participantsImportMaxRows);
      res.json(await classifyParticipants(rows, { testId: req.params.id, storage }));
    } catch (error) {
      logger.error("Participants preview error: " + (error as Error).message);
      if (respondWorkbookReadError(res, error)) return;
      // What the parser refuses on — an empty book, an empty list, too many rows
      // — is about the list the operator gave, so it is their error to fix.
      // Anything else (the classification reading the database, say) is ours, and
      // calling it a bad list would send the operator looking in the wrong place.
      //
      // The answer carries the Russian sentence for the human and `code` beside
      // it for the screen: the service message is English by design and must
      // not reach the operator's toast.
      if (error instanceof ParticipantsInviteError) {
        return res.status(400).json({
          code: error.kind,
          error: recipientRefusalMessage(error),
        });
      }
      res.status(500).json({ error: "Failed to preview participants" });
    }
  },
);

// ─── POST /api/tests/:id/participants/invite — прогон (PRD-28 FR-13..FR-18) ───
router.post(
  "/tests/:id/participants/invite",
  requirePermission("assignments.manage"),
  requirePermission("users.create"),
  requireTestScope("assign"),
  async (req, res) => {
    const { rows, groupName } = req.body ?? {};
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: "rows is required" });
    }
    const terms = readTerms(req.body);
    if ("refusal" in terms) return res.status(400).json(terms.refusal);

    try {
      const report = await runParticipantsInvite({
        testId: req.params.id,
        rows: rows as ParticipantPreviewRow[],
        actorId: req.session.userId!,
        dueDate: terms.dueDate,
        linkExpiresAt: terms.linkExpiresAt,
        groupName: typeof groupName === "string" ? groupName : null,
        storage,
      });
      // FR-20: the fact of the run, in counts. The report going back to the
      // operator carries the freshly minted links; the trail carries none.
      audit.participantsInvite(req.params.id, report.created, report.assigned);
      res.json(report);
    } catch (error) {
      logger.error("Participants invite error: " + (error as Error).message);
      // The conditions the run refuses on BEFORE changing anything are the
      // operator's to resolve, and they resolve differently: a missing test is
      // gone (the scope check saw it a moment ago, so this is the race), while a
      // taken group name is a rename away. They are told apart by `kind` and
      // never by the text of the message — the service speaks English, and the
      // sentence the operator reads is composed here, naming the group that
      // stands in the way.
      //
      // `code` travels beside the sentence so the screen can recognize the
      // refusal it knows how to resolve without matching Russian prose.
      if (error instanceof ParticipantsInviteError) {
        const status = error.kind === "test_not_found" ? 404 : 400;
        return res.status(status).json({
          code: error.kind,
          error: recipientRefusalMessage(error),
        });
      }
      res.status(500).json({ error: "Failed to invite participants" });
    }
  },
);

// ─── POST /api/tests/:id/participants/links-exported — отметка (PRD-28 FR-20) ─
// Records that the operator saved the run's links to a file, and nothing else.
// The links do NOT travel here: the file is assembled on the client from the
// report it already holds (раздел 7), so the server is told only the fact and
// the count. Answers 204 — there is nothing to give back.
router.post(
  "/tests/:id/participants/links-exported",
  requirePermission("assignments.manage"),
  requireTestScope("assign"),
  (req, res) => {
    const raw = Number(req.body?.count);
    audit.participantLinksExported(req.params.id, Number.isFinite(raw) ? raw : 0);
    res.status(204).end();
  },
);

// ─── GET /api/tests/:id/participants/template — шаблон книги (PRD-28 FR-10) ───
// Сама книга собирается в `services/recipient-list`: тот же шаблон отдаёт и
// маршрут рецензирования, а две сборки однажды разошлись бы колонками.
router.get(
  "/tests/:id/participants/template",
  requirePermission("assignments.manage"),
  requireTestScope("assign"),
  async (_req, res) => {
    // Оргколонки — только здесь: назначение их читает (BR-54-29), рецензирование нет.
    const buf = await buildRecipientTemplateWorkbook({ withOrgFields: true });
    res.setHeader("Content-Disposition", "attachment; filename=participants-template.xlsx");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.send(buf);
  },
);

// ─── GET /api/learner/assigned-tests ─────────────────────────────────────────
router.get("/learner/assigned-tests", requirePermission("attempts.self.read"), async (req, res) => {
  try {
    const assignedTests = await storage.getAssignedTestsForUser(req.session.userId!);
    res.json(assignedTests);
  } catch (error) {
    logger.error("Get assigned tests error: " + (error as Error).message);
    res.status(500).json({ error: "Failed to fetch assigned tests" });
  }
});

export default router;
