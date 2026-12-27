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
  issueAssignmentLetter,
  resendTokenExpiry,
  // Срок жизни magic link считается там же, где ссылка выпускается.
  resolveAssignmentTokenExpiry as resolveTokenExpiry,
  sendAssignmentLetter,
  type AssignmentLetter,
  type DeliverAssignmentLinkOptions,
  type DeliverAssignmentLinkResult,
  type ResendTerm,
} from "../services/assignment-link";
import { calendarDayOf, InvalidDayError, parseDay } from "../utils/calendar-day";
import { groupBy } from "../utils/group-by";
import type { AssignmentAccessToken, Test, TestAssignment, User } from "@shared/schema";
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

// ─── Письма назначения ───────────────────────────────────────────────────────

/** A person as the letters need them. */
type Recipient = Pick<User, "id" | "name" | "emailHash" | "email">;

/** What all letters of one assignment have in common. */
type LetterBase = Omit<DeliverAssignmentLinkOptions, "user" | "email">;

/**
 * The common part of the letters of an assignment.
 *
 * @param assignment The assignment.
 * @param test Its test.
 * @param expiresAt When the new links stop working.
 */
function letterBase(
  assignment: Pick<TestAssignment, "id" | "testId" | "dueDate">,
  test: Pick<Test, "title" | "description" | "descriptionFormat">,
  expiresAt: Date,
): LetterBase {
  return {
    assignmentId: assignment.id,
    testId: assignment.testId,
    testTitle: test.title,
    testDescription: test.description,
    testDescriptionFormat: test.descriptionFormat,
    dueDate: assignment.dueDate,
    expiresAt,
  };
}

/**
 * The address of a person in plain text.
 *
 * @returns `null` when the account has none (PRD-54 BR-54-42) or it cannot be read.
 */
async function addressOf(user: Pick<User, "id" | "email">): Promise<string | null> {
  if (!user.email) return null;
  if (user.email.includes("@")) return user.email;
  try {
    const { decryptEmail } = await import("../utils/crypto");
    return (await decryptEmail(user.email)) || null;
  } catch {
    logger.warn(`Could not decrypt email for user ${user.id}`);
    return null;
  }
}

/** How many links are issued side by side: enough to be quick, too few to take the whole database pool. */
const ISSUE_BATCH = 5;

/**
 * Issue the links of an assignment and prepare the letters. A failure of one person is written to the
 * log and does not stop the others.
 *
 * @param base The common part of the letters.
 * @param recipients The people.
 * @returns The letters; a person without an address, or whose link was not issued, has none.
 */
async function issueLetters(base: LetterBase, recipients: Recipient[]): Promise<AssignmentLetter[]> {
  const letters: AssignmentLetter[] = [];
  for (let from = 0; from < recipients.length; from += ISSUE_BATCH) {
    const batch = await Promise.all(recipients.slice(from, from + ISSUE_BATCH).map(async (user) => {
      try {
        return await issueAssignmentLetter({ ...base, user, email: await addressOf(user) });
      } catch (error) {
        logger.error(`Assignment link error for user ${user.id}: ${(error as Error).message}`, "assignments");
        return null;
      }
    }));
    letters.push(...batch.filter((letter): letter is AssignmentLetter => letter !== null));
  }
  return letters;
}

/**
 * Issue the links of a NEW assignment and send the letters in the background. By the time this
 * returns the links are stored, so the window that reloads its list right away already shows them.
 *
 * @param base The common part of the letters.
 * @param recipients The people.
 */
async function mailNewAssignment(base: LetterBase, recipients: Recipient[]): Promise<void> {
  // A new assignment has no earlier links, there is nothing to revoke.
  for (const letter of await issueLetters({ ...base, revokeExisting: false }, recipients)) {
    sendAssignmentLetter(letter).catch((error) => logger.error("Assignment email error: " + (error as Error).message));
  }
}

// ─── Состояние ссылок ────────────────────────────────────────────────────────

/** The working links among those given; of several links of one person the newest one counts. */
function workingLinks(tokens: AssignmentAccessToken[], now: Date): Map<string, AssignmentAccessToken> {
  const working = new Map<string, AssignmentAccessToken>();
  for (const token of tokens) {
    if (token.revokedAt || token.expiresAt <= now) continue;
    const known = working.get(token.userId);
    if (!known || token.createdAt > known.createdAt) working.set(token.userId, token);
  }
  return working;
}

// ─── GET /api/tests/:id/assignments ──────────────────────────────────────────
router.get("/tests/:id/assignments", requirePermission("assignments.manage"), requireTestScope("assign"), async (req, res) => {
  try {
    const test = await storage.getTest(req.params.id);
    if (!test) return res.status(404).json({ error: "Test not found" });

    const assignments = await storage.getTestAssignments(req.params.id);
    const idsOf = (key: "userId" | "groupId") => [...new Set(assignments.flatMap((a) => a[key] ?? []))];
    const groupIds = idsOf("groupId");
    // One query per kind of row, however many assignments the test has.
    const [people, groups, members, tokens] = await Promise.all([
      storage.getUsersByIds(idsOf("userId")),
      storage.getGroupsByIds(groupIds),
      storage.getGroupMembers(groupIds),
      storage.getAssignmentAccessTokensByAssignments(assignments.map((a) => a.id)),
    ]);
    const userById = new Map(people.map((user) => [user.id, user]));
    const groupById = new Map(groups.map((group) => [group.id, group]));
    const membersOf = groupBy(members, (member) => member.groupId);
    const tokensOf = groupBy(tokens, (token) => token.assignmentId!);
    const now = new Date();

    const enrichedAssignments = assignments.map((assignment) => {
      const stored = assignment.userId ? userById.get(assignment.userId) : undefined;
      // The assignment of a deleted user stays as history (it still counts in analytics), but
      // the person is no longer listed among the assigned (design 2026-12-23, section 5).
      if (stored && isDeletedUser(stored)) return null;
      let user = null;
      if (stored) {
        const { passwordHash, ...safeUser } = stored;
        user = safeUser;
      }

      const own = tokensOf.get(assignment.id) ?? [];
      const working = workingLinks(own, now);
      const activeToken = [...working.values()][0];

      let group = null;
      let groupMemberIds: string[] = [];
      if (assignment.groupId) {
        groupMemberIds = (membersOf.get(assignment.groupId) ?? []).map((member) => member.id);
        // Строка группы: сколько в ней людей и у скольких из них ссылка работает — по тому же
        // правилу, что «Активна» в раскрытой строке. Вышедший из группы там не показан и здесь не считается.
        const links = groupMemberIds.flatMap((id) => working.get(id) ?? []);
        const row = groupById.get(assignment.groupId);
        group = row ? {
          ...row,
          userCount: groupMemberIds.length,
          activeLinkCount: links.length,
          queuedMailCount: links.filter((link) => link.delivery === "queued").length,
          failedMailCount: links.filter((link) => link.delivery === "failed").length,
        } : null;
      }

      const tokenStatus = activeToken ? "active"
        : own.some((t) => !t.revokedAt) ? "expired"
        : own.length > 0 ? "revoked"
        : "none";

      return {
        ...assignment, user, group, groupMemberIds, tokenStatus,
        tokenId: activeToken?.id ?? null,
        // The letter of a group is counted per member, in `group`.
        delivery: assignment.userId ? activeToken?.delivery ?? null : null,
      };
    });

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

    let recipients: Recipient[] = [];
    if (userId) {
      const user = await storage.getUser(userId);
      if (!user || isDeletedUser(user)) return res.status(404).json({ error: "User not found" });
      recipients = [user];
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

    if (groupId) recipients = [...recipients, ...(await storage.getGroupUsers(groupId))];
    await mailNewAssignment({ ...letterBase(assignment, test, expiresAt), testId: req.params.id, dueDate }, recipients);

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

    const assignments: TestAssignment[] = [];
    const assign = async (target: { userId: string | null; groupId: string | null }, recipients: Recipient[]) => {
      const assignment = await storage.createTestAssignment({
        testId: req.params.id, ...target, dueDate, linkExpiresAt, assignedBy: req.session.userId!,
      });
      assignments.push(assignment);
      await mailNewAssignment({ ...letterBase(assignment, test, expiresAt), testId: req.params.id, dueDate }, recipients);
    };

    if (userIds && userIds.length > 0) {
      const people = new Map((await storage.getUsersByIds(userIds)).map((user) => [user.id, user]));
      for (const userId of userIds) {
        const user = people.get(userId);
        await assign({ userId, groupId: null }, user ? [user] : []);
      }
    }

    for (const groupId of groupIds ?? []) {
      await assign({ userId: null, groupId }, await storage.getGroupUsers(groupId));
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
    if (!user || isDeletedUser(user)) return res.status(404).json({ error: "User not found" });
    // PRD-54 BR-54-42: an account without email cannot receive the link, and the server says so
    // explicitly — BEFORE revoking: a resend that cannot deliver must not take away the working link.
    if (!user.email) return res.status(400).json({ error: "Account has no email", field: "email" });
    const email = await addressOf(user);
    if (!email) return res.status(400).json({ error: "Cannot decrypt user email" });

    // Отзываем старые токены. Это остаётся штатным действием независимо от
    // того, будет ли выпущен новый (revocation of an existing link is always
    // safe; only the re-issuance of a NEW passwordless link is gated below).
    await storage.revokeAssignmentAccessTokensByAssignment(req.params.id);

    // D-3: decides may-issue-or-withhold and delivers the letter either way.
    // `revokeExisting: false` — already revoked above (whole-assignment revoke).
    const term = resendTokenExpiry(assignment);
    const outcome = await deliverAssignmentLink({
      ...letterBase(assignment, test, term.expiresAt), user, email, revokeExisting: false,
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

    const working = workingLinks(tokens, new Date());

    // Decrypt emails and attach token status per user
    const { decryptEmail } = await import("../utils/crypto");
    const users = await Promise.all(groupUsers.map(async (u) => {
      let email = u.email;
      try {
        if (u.email && !u.email.includes("@")) {
          email = await decryptEmail(u.email);
        }
      } catch {}
      const token = working.get(u.id);
      return {
        id: u.id,
        email,
        name: u.name,
        status: u.status,
        tokenStatus: token ? "active" : tokens.find(t => t.userId === u.id) ? "revoked" : "none",
        delivery: token?.delivery ?? null,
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

    // The addresses are read first: whoever has none keeps the link they hold, a resend that cannot
    // deliver must not take it away. Everybody else's links go, those of people who left the group too.
    const recipients = await Promise.all(groupUsers.map(async (u) => ({ ...u, email: await addressOf(u) })));
    const unreachable = recipients.filter((u) => !u.email).map((u) => u.id);
    await storage.revokeAssignmentAccessTokensByAssignment(req.params.id, unreachable);

    // D-3: decides may-issue-or-withhold for every member; the letter goes either way.
    // `revokeExisting: false` — already revoked above for the whole assignment.
    const term = resendTokenExpiry(assignment);
    const letters = await issueLetters(
      { ...letterBase(assignment, test, term.expiresAt), revokeExisting: false },
      recipients.filter((u) => u.email),
    );
    const outcomes = await Promise.all(letters.map((letter) => sendAssignmentLetter(letter, { urgent: true })));
    const sent = outcomes.filter(Boolean).length;
    const issued = letters.some((letter) => letter.magicLink);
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
    if (!user || isDeletedUser(user)) return res.status(404).json({ error: "User not found" });
    // The window may be older than the group: whoever left it is no longer assigned the test.
    const assigned = assignment.groupId
      ? (await storage.getGroupMemberships([userId])).some((m) => m.groupId === assignment.groupId)
      : assignment.userId === userId;
    if (!assigned) return res.status(404).json({ error: "User is not in this assignment" });
    // PRD-54 BR-54-42: same explicit refusal as /resend, before anything is revoked.
    if (!user.email) return res.status(400).json({ error: "Account has no email", field: "email" });
    const email = await addressOf(user);
    if (!email) return res.status(400).json({ error: "Cannot decrypt user email" });

    // D-3: decides may-issue-or-withhold and delivers the letter either way. The old links of this
    // person go whether or not a new one is issued (see /resend, /resend-group).
    await storage.revokeAssignmentAccessTokensByAssignmentAndUser(assignmentId, userId);
    const term = resendTokenExpiry(assignment);
    const outcome = await deliverAssignmentLink({
      ...letterBase(assignment, test, term.expiresAt), user, email, revokeExisting: false,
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
