/**
 * @module features/tests/assign/resend-notice
 *
 * What the assignment window says after a link was sent again: whether the letter left, until when
 * the new link works, and that the term once picked has passed and was replaced.
 *
 * The three buttons — one person, the whole group, one of the group — read the same facts from the
 * answer of the server; the wording is kept here so that they cannot drift apart.
 */
import { formatCalendarDay } from "@/lib/calendar-day";
import { pluralize } from "@/lib/i18n";

/** The term of the new link, as every resend endpoint answers it. */
interface LinkTerm {
  /** Last day of the link, `YYYY-MM-DD`; `null` — no link was issued. */
  expiresOn: string | null;
  /** The term of the assignment had passed, the link got a new one. */
  renewed: boolean;
}

/** Answer of `POST /api/assignments/:id/resend` and `.../resend-user/:userId`. */
export interface ResendOutcome extends LinkTerm {
  /** Whether the letter carries a link; an account with rights gets one without it. */
  issued: boolean;
  /** Whether the letter was sent: the mail server is set up and took it. */
  delivered: boolean;
}

/** Answer of `POST /api/assignments/:id/resend-group`. */
export interface GroupResendOutcome extends LinkTerm {
  /** Letters accepted by the mail server. */
  sent: number;
  /** Members no letter went to: no address, or the mail server refused it. */
  notSent: number;
}

/** Text of a toast. */
export interface ResendNotice {
  tone: "success" | "warning";
  title: string;
  description: string;
}

/**
 * Notice after a resend to one person.
 *
 * @param outcome Answer of the server.
 * @param email Address to name, where the window shows several people at once.
 */
export function resendNotice(outcome: ResendOutcome, email?: string | null): ResendNotice {
  if (!outcome.delivered) {
    return {
      tone: "warning",
      title: "Письмо не отправлено",
      description: "Участник не получил ссылку. Повторите отправку позже.",
    };
  }
  const day = formatCalendarDay(outcome.expiresOn);
  const term = !outcome.issued
    ? "Это аккаунт с правами: в письме обычная ссылка, вход по паролю."
    : outcome.renewed
      ? `Прежний срок истёк, новая ссылка действует до ${day}.`
      : `Ссылка действует до ${day}.`;
  return {
    tone: "success",
    title: email ? "Ссылка обновлена" : "Письмо отправлено",
    description: email ? `Письмо отправлено ${email}. ${term}` : term,
  };
}

/**
 * Notice after a resend to a whole group.
 *
 * @param outcome Answer of the server.
 */
export function groupResendNotice(outcome: GroupResendOutcome): ResendNotice {
  const { sent, notSent, expiresOn, renewed } = outcome;
  const letters = `Отправлено ${sent} ${pluralize(sent, "письмо", "письма", "писем")}`;
  const missed = notSent > 0 ? `, не отправлено ${notSent}` : "";
  const day = formatCalendarDay(expiresOn);
  const term = !expiresOn
    ? ""
    : renewed ? ` Прежний срок истёк, новые ссылки действуют до ${day}.` : ` Ссылки действуют до ${day}.`;
  return {
    tone: notSent > 0 ? "warning" : "success",
    title: "Ссылки обновлены",
    description: `${letters}${missed}.${term}`,
  };
}
