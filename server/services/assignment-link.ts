/**
 * @module server/services/assignment-link
 *
 * Single choke point for issuing — or withholding — a passwordless assignment
 * link and sending the notification e-mail that goes with it. Every place
 * that used to mint a magic link by hand now calls {@link deliverAssignmentLink}
 * instead: direct and group assignment creation, the three "resend" endpoints
 * (`server/routes/assignments.ts`), and adding a user to a group that already
 * has an active assignment (`server/routes/groups.ts`).
 *
 * This module exists because of D-3 (PLAN_MAGIC_LINK_SCOPE.md, Этап 3): a
 * recipient holding any role other than `learner` must never receive a
 * password-free entry link. Before this module existed, the
 * check-then-mint-or-withhold logic was duplicated by hand at every call site,
 * and one site (`server/routes/groups.ts`) was missed entirely because it
 * never imported the helper it should have consulted. Centralizing the
 * decision here means a future sixth call site gets the gate "for free" by
 * construction, rather than by remembering to copy it correctly again.
 *
 * Issuing and sending are two steps. {@link issueAssignmentLetter} stores the link with its letter
 * marked `queued`; {@link sendAssignmentLetter} takes it through the mail queue and records whether it
 * left. A mailing answers after the first step and sends in the background; a resend waits for both,
 * which is what {@link deliverAssignmentLink} does.
 */
import { createHash, randomBytes } from "crypto";
import { logger } from "../logger";
import { appBaseUrl } from "../config";
import { storage } from "../storage";
import { sendAssignmentEmail } from "../email";
import { mailQueue } from "./mail-queue";
import { mayReceiveAssignmentLink } from "./access";
import { endOfCalendarDay } from "../utils/calendar-day";
import type { TestAssignment, User } from "@shared/schema";
import type { RichTextFormat } from "@shared/template/rich-text";

/** How many days a link lives when neither the link nor the assignment has a term. */
const DEFAULT_LINK_DAYS = 30;

/** The end of the last day of a link nobody set a term for. */
function defaultExpiry(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + DEFAULT_LINK_DAYS, 23, 59, 59, 999);
}

/**
 * When a freshly minted assignment link stops working: the operator's explicit
 * choice, else the due date of the assignment, else 30 days from now. The last
 * day counts in full: «до 31.12» works on 31 December until midnight.
 *
 * Lives next to the minting itself rather than at the call sites, so the senders
 * — the assignment routes and the bulk participant run (PRD-28) — cannot come to
 * disagree about how long a link lasts.
 *
 * @param linkExpiresAt Term of the link, as stored.
 * @param dueDate Due date of the assignment, as stored.
 * @param now The current moment.
 */
export function resolveAssignmentTokenExpiry(
  linkExpiresAt?: Date | null,
  dueDate?: Date | null,
  now: Date = new Date(),
): Date {
  const term = linkExpiresAt ?? dueDate;
  return term ? endOfCalendarDay(term) : defaultExpiry(now);
}

/** Term of a link that is sent again (see {@link resendTokenExpiry}). */
export interface ResendTerm {
  /** When the new link stops working. */
  expiresAt: Date;
  /** The term of the assignment has passed, so the new link got 30 days instead. */
  renewed: boolean;
}

/**
 * Term of a link that is sent again: the one the assignment already has. A term that has passed
 * would make the letter carry a dead link, so it is replaced by 30 days, and `renewed` says so —
 * the person who pressed the button has to know that the term they once picked no longer holds.
 *
 * @param assignment The assignment the link belongs to.
 * @param now The current moment.
 */
export function resendTokenExpiry(
  assignment: Pick<TestAssignment, "linkExpiresAt" | "dueDate">,
  now: Date = new Date(),
): ResendTerm {
  const expiresAt = resolveAssignmentTokenExpiry(assignment.linkExpiresAt, assignment.dueDate, now);
  return expiresAt > now ? { expiresAt, renewed: false } : { expiresAt: defaultExpiry(now), renewed: true };
}

/** Input to {@link deliverAssignmentLink}. */
export interface DeliverAssignmentLinkOptions {
  /** The recipient, already resolved (used for the role check and the greeting). */
  user: Pick<User, "id" | "name" | "emailHash">;
  /**
   * The recipient's resolved (decrypted, if needed) e-mail address. `null` — the account has none
   * (PRD-54 BR-54-42, an imported external participant): there is nowhere to deliver, and the
   * call ends without minting a token or sending anything.
   */
  email: string | null;
  assignmentId: string;
  testId: string;
  testTitle: string;
  testDescription?: string | null;
  /** PRD-59: format of `testDescription`; absent = plain. */
  testDescriptionFormat?: RichTextFormat | null;
  dueDate?: Date | null;
  /** Expiry for a newly-minted token; ignored when the link is withheld. */
  expiresAt: Date;
  /**
   * Whether to revoke the recipient's existing tokens for this assignment
   * before minting a new one. Defaults to `true`. Pass `false` when the
   * caller already revoked (e.g. a bulk revoke-then-resend loop over an
   * entire assignment) to avoid a redundant call.
   */
  revokeExisting?: boolean;
}

/** Result of {@link deliverAssignmentLink}: which of the two things happened. */
export interface DeliverAssignmentLinkResult {
  /** `true` when a token was minted and the letter carries a magic link; `false` when withheld. */
  issued: boolean;
  /**
   * The freshly minted link, present only when `issued` is true. Returned so a
   * bulk run can offer the operator a one-time export (PRD-28 раздел 7) — the
   * raw token is never stored, so this is the only moment it exists.
   *
   * The log lines below deliberately name the user and the test but not the
   * link. That is a statement about THIS module only: the letter itself is
   * written by `server/email.ts`, and when the transport refuses it, that
   * module logs the undelivered letter — including the link, but in a
   * development environment only (`mayLogEntryLink`). In production a raw
   * token reaches no log on any path.
   */
  magicLink?: string;
  /** Whether the notification letter was actually accepted by the transport. */
  delivered: boolean;
}

/** A letter ready to be sent (see {@link issueAssignmentLetter}). */
export interface AssignmentLetter {
  /** Whom it goes to: named in the log instead of the address. */
  userId: string;
  /** The link it carries; absent when the link was withheld. */
  magicLink?: string;
  /** Hash the link is stored under, to record the outcome with it; absent together with the link. */
  tokenHash?: string;
  /** What is handed to the mail module. */
  message: Parameters<typeof sendAssignmentEmail>[0];
}

/**
 * Decide whether the recipient may receive a passwordless assignment link
 * ({@link mayReceiveAssignmentLink}, D-3), then either:
 *
 * - mint a token and prepare the letter WITH `magicLink` (`/access/<token>`); or
 * - prepare the letter WITHOUT one — it falls back to the ordinary login page
 *   and says nothing about why the quick link is absent (`server/email.ts`).
 *
 * A withheld recipient is normal operation, not an error: logged as info,
 * never thrown. Callers only need to resolve the recipient and their e-mail
 * beforehand (decrypt errors are handled by the caller, since the desired
 * response — 400, skip, silent return — differs by call site).
 *
 * Nothing is sent here: a stored link is marked `queued` until {@link sendAssignmentLetter} is done.
 *
 * @param opts The recipient, the assignment and the term of the link.
 * @returns The letter, or `null` when the account has no address.
 */
export async function issueAssignmentLetter(opts: DeliverAssignmentLinkOptions): Promise<AssignmentLetter | null> {
  const {
    user, email, assignmentId, testId, testTitle, testDescription, testDescriptionFormat, dueDate, expiresAt,
  } = opts;
  const revokeExisting = opts.revokeExisting ?? true;

  // PRD-54 BR-54-42: no address, no letter — and no token either: a link minted for nobody would
  // be a live credential that no one was meant to hold.
  if (!email) {
    logger.info(`Assignment link not sent: user ${user.id} has no email, test "${testTitle}"`, "assignments");
    return null;
  }

  const message = {
    to: email,
    userName: user.name || undefined,
    testId,
    testTitle,
    testDescription,
    testDescriptionFormat,
    dueDate,
  };

  if (!(await mayReceiveAssignmentLink(user))) {
    logger.info(
      `Assignment link withheld (privileged account) for user ${user.id}, test "${testTitle}"`,
      "assignments",
    );
    return { userId: user.id, message };
  }

  if (revokeExisting) {
    await storage.revokeAssignmentAccessTokensByAssignmentAndUser(assignmentId, user.id);
  }

  const raw = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(raw).digest("hex");
  await storage.createAssignmentAccessToken({
    assignmentId,
    userId: user.id,
    testId,
    tokenHash,
    expiresAt,
    delivery: "queued",
  });

  const magicLink = `${appBaseUrl()}/access/${raw}`;
  logger.info(
    `Assignment link generated for user ${user.id}, test "${testTitle}", expires ${expiresAt.toISOString()}`,
    "assignments",
  );

  return { userId: user.id, magicLink, tokenHash, message: { ...message, magicLink, linkExpiresAt: expiresAt } };
}

/**
 * Take a letter through the mail queue and record the outcome with its link. A letter without a link
 * has nowhere to keep the outcome, so its failure is seen in the log only.
 *
 * @param letter The letter from {@link issueAssignmentLetter}.
 * @param options `urgent` — somebody waits for the answer.
 * @returns Whether the mail server took the letter.
 * @throws MailQueueStoppedError when the server is stopping; the link stays `queued` until the next start.
 */
export async function sendAssignmentLetter(
  letter: AssignmentLetter,
  options: { urgent?: boolean } = {},
): Promise<boolean> {
  return mailQueue.run(async () => {
    let delivered = false;
    let reason = "the mail server did not take it";
    try {
      delivered = await sendAssignmentEmail(letter.message);
    } catch (error) {
      reason = (error as Error).message;
    }
    if (!delivered) {
      logger.warn(`Assignment letter not sent to user ${letter.userId}, test "${letter.message.testTitle}": ${reason}`, "assignments");
    }
    if (letter.tokenHash) {
      try {
        await storage.setAssignmentLinkDelivery(letter.tokenHash, delivered ? "sent" : "failed");
      } catch (error) {
        // The letter has left or not regardless of whether that could be written down.
        logger.error(`Outcome of the letter to user ${letter.userId} was not recorded: ${(error as Error).message}`, "assignments");
      }
    }
    return delivered;
  }, options);
}

/**
 * Mark the letters the previous run of the server left waiting as not sent. Runs before the server
 * takes requests, so it never touches a letter of this run.
 */
export async function failLettersLeftWaiting(): Promise<void> {
  const count = await storage.failQueuedAssignmentLinks();
  if (count > 0) logger.warn(`Assignment letters not sent before the last stop: ${count}`, "assignments");
}

/**
 * Issue a link and send its letter at once, waiting for the outcome.
 *
 * The result reports what happened per recipient: whether a link was issued,
 * the link itself (see {@link DeliverAssignmentLinkResult.magicLink}) and
 * whether the transport accepted the letter, so a bulk run can tally failures
 * and offer the operator a one-time export of the links it just minted.
 *
 * @param opts The recipient, the assignment and the term of the link.
 */
export async function deliverAssignmentLink(
  opts: DeliverAssignmentLinkOptions,
): Promise<DeliverAssignmentLinkResult> {
  const letter = await issueAssignmentLetter(opts);
  if (!letter) return { issued: false, delivered: false };
  const delivered = await sendAssignmentLetter(letter, { urgent: true });
  if (!letter.magicLink) return { issued: false, delivered };
  return { issued: true, magicLink: letter.magicLink, delivered };
}
