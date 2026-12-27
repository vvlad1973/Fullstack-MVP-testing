// nodemailer 10 ships its own types and its default export is a value, not a
// namespace: the `Transporter` type has to be imported explicitly.
import nodemailer, { type Transporter } from "nodemailer";
import { logger } from "./logger";
import { config, appBaseUrl } from "./config";
import { EMAIL_COLORS as C } from "./email-theme";
import { maskEmail } from "./utils/mask-email";
import { calendarDayOf } from "./utils/calendar-day";
import { richTextToHtml, richTextToPlain, type RichTextFormat } from "@shared/template/rich-text";

// SMTP settings are read from `config` (populated by initConfig) inside the
// functions below — not at import time (the DI model). Non-secret settings
// (host/port/secure/from) come from the config file; credentials are secrets.
let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  const { host, port, secure, auth } = config.email;
  if (!host || !auth.user || !auth.pass) {
    logger.info("SMTP not configured. Email sending disabled.");
    return null;
  }

  if (!transporter) {
    transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user: auth.user, pass: auth.pass },
    });
  }

  return transporter;
}

/**
 * Whether this instance may write to an address (`email.allowedRecipients`).
 *
 * @param to The recipient as the letter names it. Several addresses in one string are refused: the
 *   mail server would write to all of them, while only the last one would be compared.
 */
export function isAllowedRecipient(to: string): boolean {
  const list = config.email.allowedRecipients;
  if (list == null) return true;
  const address = to.trim().toLowerCase();
  const at = address.indexOf("@");
  if (at < 1 || at !== address.lastIndexOf("@")) return false;
  return list.includes(address) || list.includes(address.slice(at));
}

/** A letter ready to go. */
interface Letter {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

/** What happened to a letter: accepted by the mail server, or why not. */
type Delivery = "sent" | "disabled" | "withheld" | "failed";

/** The reason of an undelivered letter, as the log words it. */
const UNDELIVERED: Record<Exclude<Delivery, "sent">, string> = {
  disabled: "SMTP not configured",
  withheld: "recipient is not in email.allowedRecipients",
  failed: "email send failed",
};

/**
 * Hand a letter to the mail server. The ONLY place that does: the check of the recipient lives
 * here, so no kind of letter can go around it.
 *
 * @param what Kind of the letter, as the log names it.
 * @param letter The letter.
 * @returns What happened; the caller decides what else to log about a letter that did not go out.
 */
async function deliver(what: string, letter: Letter): Promise<Delivery> {
  const transport = getTransporter();
  if (!transport) return "disabled";
  if (!isAllowedRecipient(letter.to)) return "withheld";
  try {
    await transport.sendMail({ from: `"${appName()}" <${fromAddress()}>`, ...letter });
    logger.info(`${what} sent to ${maskEmail(letter.to)}`);
    return "sent";
  } catch (error) {
    logger.error(`Failed to send: ${what}: ${(error as Error).message}`);
    return "failed";
  }
}

/** Product name used in subjects/sender, read at send time. */
function appName(): string {
  return config.server.appName;
}

/** Envelope "from" address (falls back to the SMTP user), read at send time. */
function fromAddress(): string {
  return config.email.from || config.email.auth.user;
}

/**
 * Print the day of a term in Russian. The day is taken apart from the time zone first: a stored day
 * is midnight UTC, and formatted as a moment it would read as the day before west of Greenwich.
 *
 * @param date A term as stored, or the moment a link stops working.
 * @param month `long` — «31 декабря 2026 г.», `2-digit` — «31.12.2026».
 */
function printDay(date: Date, month: "long" | "2-digit"): string {
  return new Date(`${calendarDayOf(date)}T00:00:00Z`)
    .toLocaleDateString("ru-RU", { day: "2-digit", month, year: "numeric", timeZone: "UTC" });
}

/**
 * Whether a one-time link may be written to the log: an entry link
 * (`/access/<token>`), a password reset or an invitation (`/reset-password`).
 *
 * Never outside development. Such a link is a way into the account it was minted
 * for — without a password, or by setting a new one — and the log is exactly where the contents of an
 * undelivered letter end up: a bulk participant run (PRD-28) against a broken
 * transport would drop hundreds of WORKING keys into the file, each one next to
 * its recipient's address. The token stays valid on purpose (недоставка не
 * отменяет выпуск, раздел 6) — which is what makes the logged copy dangerous.
 *
 * Development is the exception on purpose: with SMTP switched off, the log is
 * the only way to lay hands on a link by hand. The check names development
 * explicitly rather than negating production — the same shape as the reset
 * `devLink` in `server/routes/auth.ts` — so an environment that forgot to
 * declare itself is treated as the strict one.
 */
function mayLogEntryLink(): boolean {
  return process.env.NODE_ENV === "development";
}

/**
 * Record a letter with a link that did not go out (FIX-003).
 *
 * The fact and a recognisable recipient are always written: that is what an operator acts on. The
 * link is written in development only ({@link mayLogEntryLink}): it stays valid after the failure,
 * half an hour for a reset and seven days for an invitation.
 *
 * @param what Kind of the letter, as the log names it.
 * @param to Recipient; only the masked form reaches the log.
 * @param link The link the letter carried.
 * @param why What happened to the letter.
 */
function logUndeliveredLink(what: string, to: string, link: string, why: Exclude<Delivery, "sent">): void {
  logger.warn(`${what} was not delivered (${UNDELIVERED[why]}), recipient: ${maskEmail(to)}`, "email");
  if (mayLogEntryLink()) logger.warn(`${what}: ${link}`, "email");
}

/**
 * Box of the call-to-action button (everything but its text colour), shared by
 * the `<style>` rule and the inline `style` attribute below.
 */
const BUTTON_BOX =
  `display: inline-block; background: ${C.accent}; ` +
  "padding: 14px 36px; margin: 20px 0; text-decoration: none; border-radius: 6px; " +
  "font-family: Arial, sans-serif; font-size: 16px; font-weight: 600; line-height: 1.2;";

/** Text colour of the button, always `!important` — see {@link ctaButton}. */
const BUTTON_TEXT_COLOR = `color: ${C.accentText} !important;`;

/** `.button` rule for the letters' `<style>` block (a fallback only). */
const BUTTON_CSS = `.button { ${BUTTON_BOX} ${BUTTON_TEXT_COLOR} }`;

/**
 * Render the call-to-action button of a letter.
 *
 * Mail clients (Gmail, Outlook.com, most mobile readers) apply their own link
 * colour to `<a>` and it beats a class rule from `<style>` — the label used to
 * come out accent-on-accent, i.e. unreadable. So the colour is repeated three
 * times over: inline on the anchor, `!important` (inline `!important` outranks
 * the client's stylesheet), and once more on an inner `<span>` for the clients
 * that restyle the anchor but leave its children alone. The `.button` class
 * stays for readers that keep the `<style>` block intact.
 *
 * @param href Absolute URL the button opens.
 * @param label Visible button text.
 * @returns HTML of a single anchor element.
 */
function ctaButton(href: string, label: string): string {
  return (
    `<a href="${href}" class="button" style="${BUTTON_BOX} ${BUTTON_TEXT_COLOR}">` +
    `<span style="${BUTTON_TEXT_COLOR} text-decoration: none;">${label}</span>` +
    "</a>"
  );
}

export async function sendPasswordResetEmail(
  to: string,
  resetLink: string,
  userName?: string
): Promise<boolean> {
  const APP_NAME = appName();

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: ${C.fg}; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: ${C.accent}; color: ${C.accentText}; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; }
    .content { background: ${C.page}; padding: 30px; border-radius: 0 0 8px 8px; }
    ${BUTTON_CSS}
    .footer { text-align: center; margin-top: 20px; font-size: 12px; color: ${C.fgMuted}; }
    .warning { background: ${C.warningSoft}; border: 1px solid ${C.warning}; padding: 10px; border-radius: 4px; margin-top: 20px; font-size: 14px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>${APP_NAME}</h1>
    </div>
    <div class="content">
      <h2>Сброс пароля</h2>
      <p>Здравствуйте${userName ? `, ${userName}` : ""}!</p>
      <p>Вы запросили сброс пароля для вашего аккаунта. Нажмите на кнопку ниже, чтобы установить новый пароль:</p>
      <p style="text-align: center;">
        ${ctaButton(resetLink, "Сбросить пароль")}
      </p>
      <p>Или скопируйте эту ссылку в браузер:</p>
      <p style="word-break: break-all; background: ${C.sunken}; padding: 10px; border-radius: 4px; font-size: 14px;">
        ${resetLink}
      </p>
      <div class="warning">
        ⚠️ Ссылка действительна в течение 30 минут. Если вы не запрашивали сброс пароля, проигнорируйте это письмо.
      </div>
    </div>
    <div class="footer">
      <p>Это автоматическое сообщение, не отвечайте на него.</p>
      <p>© ${new Date().getFullYear()} ${APP_NAME}</p>
    </div>
  </div>
</body>
</html>
  `;

  const text = `
Сброс пароля - ${APP_NAME}

Здравствуйте${userName ? `, ${userName}` : ""}!

Вы запросили сброс пароля для вашего аккаунта.

Перейдите по ссылке для установки нового пароля:
${resetLink}

Ссылка действительна в течение 30 минут.

Если вы не запрашивали сброс пароля, проигнорируйте это письмо.

---
Это автоматическое сообщение, не отвечайте на него.
© ${new Date().getFullYear()} ${APP_NAME}
  `;

  const outcome = await deliver("Password reset email", { to, subject: `Сброс пароля - ${APP_NAME}`, text, html });
  if (outcome === "sent") return true;
  logUndeliveredLink("Password reset link", to, resetLink, outcome);
  return false;
}

export async function sendAssignmentEmail(opts: {
  to: string;
  userName?: string;
  /** The assigned test, used for the fallback address when no link is minted. */
  testId: string;
  testTitle: string;
  testDescription?: string | null;
  /** PRD-59: format of `testDescription`; absent = plain. */
  testDescriptionFormat?: RichTextFormat | null;
  dueDate?: Date | null;
  /**
   * The one-time passwordless entry link (`/access/<token>`). Omitted when the
   * recipient holds any role other than `learner` (see
   * `mayReceiveAssignmentLink`, PLAN_MAGIC_LINK_SCOPE.md Этап 3): such an
   * account must never receive a password-free entry link, so the letter falls
   * back to an ordinary link and says nothing about why the quick link is
   * absent (no mention of roles/permissions — an e-mail gets forwarded,
   * spelling out the protection in it is pointless disclosure).
   */
  magicLink?: string;
  /** When `magicLink` stops working. Not the due date: the operator sets the two apart. */
  linkExpiresAt?: Date | null;
}): Promise<boolean> {
  const APP_NAME = appName();

  const dueDateStr = opts.dueDate ? printDay(opts.dueDate, "long") : null;
  const linkTerm = opts.linkExpiresAt ? ` Ссылка действительна до ${printDay(opts.linkExpiresAt, "long")}` : "";

  // No magic link was minted for this recipient: point at the TEST itself
  // (PRD-28 раздел 6) rather than the general login page — the recipient signs
  // in with their own password and lands on the assigned test instead of the
  // cabinet. `ctaHref` is never a token in this branch.
  const hasMagicLink = Boolean(opts.magicLink);
  const ctaHref = opts.magicLink ?? `${appBaseUrl()}/learner/test/${opts.testId}`;

  /**
   * Record a letter that did not go out because the mail is off or broken.
   *
   * The recipient and the test are always written — that is what makes the
   * failure actionable. The destination is written only when it is not a
   * one-time key: the fallback `/learner/test/<id>` address is public, while a
   * `/access/<token>` link is written in development only
   * ({@link mayLogEntryLink}).
   *
   * @param why Short reason, printed in the header line.
   */
  const logUndelivered = (why: string): void => {
    logger.info("===========================================");
    logger.info(`ASSIGNMENT MAGIC LINK (${why}):`);
    logger.info(`Test: ${opts.testTitle}`);
    logger.info(`To: ${maskEmail(opts.to)}`);
    if (!hasMagicLink) logger.info(`Login required: ${ctaHref}`);
    else if (mayLogEntryLink()) logger.info(`Link: ${ctaHref}`);
    logger.info("===========================================");
  };

  // The call-to-action block: unchanged (byte-for-byte) when a magic link was
  // minted; falls back to a plain login CTA otherwise, with no hint of why.
  const ctaHtmlBlock = hasMagicLink
    ? `<p>Для прохождения теста нажмите на кнопку ниже — вход произойдёт автоматически, пароль не требуется:</p>
      <p style="text-align: center;">
        ${ctaButton(ctaHref, "Пройти тест")}
      </p>
      <p style="font-size:13px;color:${C.fgMuted};">Или скопируйте ссылку в браузер:</p>
      <p style="word-break: break-all; background: ${C.sunken}; padding: 10px; border-radius: 4px; font-size: 13px;">
        ${ctaHref}
      </p>
      <div class="warning">
        ⚠️ Ссылка персональная — не передавайте её другим людям.${linkTerm}
      </div>`
    : `<p>Для прохождения теста нажмите на кнопку ниже:</p>
      <p style="text-align: center;">
        ${ctaButton(ctaHref, "Войти и пройти тест")}
      </p>
      <p style="font-size:13px;color:${C.fgMuted};">После входа откроется страница теста.</p>`;

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: ${C.fg}; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: ${C.accent}; color: ${C.accentText}; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; }
    .content { background: ${C.page}; padding: 30px; border-radius: 0 0 8px 8px; }
    ${BUTTON_CSS}
    .meta { background: ${C.sunken}; border-radius: 6px; padding: 14px 18px; margin: 16px 0; font-size: 14px; }
    .meta p { margin: 4px 0; }
    .footer { text-align: center; margin-top: 20px; font-size: 12px; color: ${C.fgMuted}; }
    .warning { background: ${C.warningSoft}; border: 1px solid ${C.warning}; padding: 10px; border-radius: 4px; margin-top: 20px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>${APP_NAME}</h1>
    </div>
    <div class="content">
      <h2>Вам назначен тест</h2>
      <p>Здравствуйте${opts.userName ? `, ${opts.userName}` : ""}!</p>
      <p>Вам назначено прохождение теста:</p>
      <div class="meta">
        <p><strong>📋 Тест:</strong> ${opts.testTitle}</p>
        ${opts.testDescription ? `<div><strong>📝 Описание:</strong> ${richTextToHtml(opts.testDescription, opts.testDescriptionFormat)}</div>` : ""}
        ${dueDateStr ? `<p><strong>📅 Срок сдачи:</strong> ${dueDateStr}</p>` : ""}
      </div>
      ${ctaHtmlBlock}
    </div>
    <div class="footer">
      <p>Это автоматическое сообщение, не отвечайте на него.</p>
      <p>© ${new Date().getFullYear()} ${APP_NAME}</p>
    </div>
  </div>
</body>
</html>
  `;

  const ctaTextBlock = hasMagicLink
    ? `Для прохождения перейдите по ссылке (пароль не требуется):
${ctaHref}

Ссылка персональная — не передавайте её другим.${linkTerm}`
    : `Для прохождения теста перейдите по ссылке:
${ctaHref}

После входа откроется страница теста.`;

  const text = `
Вам назначен тест — ${APP_NAME}

Здравствуйте${opts.userName ? `, ${opts.userName}` : ""}!

Вам назначено прохождение теста: ${opts.testTitle}
${opts.testDescription ? `Описание: ${richTextToPlain(opts.testDescription, opts.testDescriptionFormat)}\n` : ""}${dueDateStr ? `Срок сдачи: ${dueDateStr}\n` : ""}
${ctaTextBlock}

---
Это автоматическое сообщение, не отвечайте на него.
© ${new Date().getFullYear()} ${APP_NAME}
  `;

  const outcome = await deliver(`Assignment email for test "${opts.testTitle}"`, {
    to: opts.to, subject: `Вам назначен тест: ${opts.testTitle}`, text, html,
  });
  if (outcome === "sent") return true;
  // On a stand the address belongs to a real person who was never meant to be written to.
  if (outcome === "withheld") logUndeliveredLink("Assignment link", opts.to, ctaHref, outcome);
  else logUndelivered(UNDELIVERED[outcome]);
  return false;
}

export async function sendInviteEmail(opts: {
  to: string;
  userName?: string;
  inviteLink: string;
  inviterName?: string;
}): Promise<boolean> {
  const APP_NAME = appName();

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: ${C.fg}; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: ${C.accent}; color: ${C.accentText}; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; }
    .content { background: ${C.page}; padding: 30px; border-radius: 0 0 8px 8px; }
    ${BUTTON_CSS}
    .steps { background: ${C.accentSoft}; border-radius: 6px; padding: 16px 20px; margin: 16px 0; }
    .steps ol { margin: 8px 0; padding-left: 20px; }
    .steps li { margin: 6px 0; }
    .footer { text-align: center; margin-top: 20px; font-size: 12px; color: ${C.fgMuted}; }
    .warning { background: ${C.warningSoft}; border: 1px solid ${C.warning}; padding: 10px; border-radius: 4px; margin-top: 20px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>${APP_NAME}</h1>
    </div>
    <div class="content">
      <h2>Добро пожаловать!</h2>
      <p>Здравствуйте${opts.userName ? `, ${opts.userName}` : ""}!</p>
      <p>${opts.inviterName ? `<strong>${opts.inviterName}</strong> создал` : "Для вас создан"} аккаунт в системе <strong>${APP_NAME}</strong>.</p>
      <p>Для начала работы нажмите кнопку ниже — вы перейдёте на страницу создания пароля:</p>
      <p style="text-align: center;">
        ${ctaButton(opts.inviteLink, "Активировать аккаунт")}
      </p>
      <div class="steps">
        <strong>Что нужно сделать:</strong>
        <ol>
          <li>Нажмите кнопку «Активировать аккаунт»</li>
          <li>Придумайте и введите пароль</li>
          <li>Начните работу с системой</li>
        </ol>
      </div>
      <p style="font-size:13px;color:${C.fgMuted};">Или скопируйте ссылку в браузер:</p>
      <p style="word-break: break-all; background: ${C.sunken}; padding: 10px; border-radius: 4px; font-size: 13px;">
        ${opts.inviteLink}
      </p>
      <div class="warning">
        ⚠️ Ссылка действительна в течение 7 дней. Если вы получили это письмо по ошибке — просто проигнорируйте его.
      </div>
    </div>
    <div class="footer">
      <p>Это автоматическое сообщение, не отвечайте на него.</p>
      <p>© ${new Date().getFullYear()} ${APP_NAME}</p>
    </div>
  </div>
</body>
</html>
  `;

  const text = `
Добро пожаловать в ${APP_NAME}!

Здравствуйте${opts.userName ? `, ${opts.userName}` : ""}!

${opts.inviterName ? `${opts.inviterName} создал` : "Для вас создан"} аккаунт в системе ${APP_NAME}.

Для активации аккаунта перейдите по ссылке:
${opts.inviteLink}

Что нужно сделать:
1. Перейдите по ссылке
2. Придумайте и введите пароль
3. Начните работу с системой

Ссылка действительна в течение 7 дней.

---
Это автоматическое сообщение, не отвечайте на него.
© ${new Date().getFullYear()} ${APP_NAME}
  `;

  const outcome = await deliver("Invite email", { to: opts.to, subject: `Приглашение в ${APP_NAME}`, text, html });
  if (outcome === "sent") return true;
  logUndeliveredLink("Invite link", opts.to, opts.inviteLink, outcome);
  return false;
}

export async function verifySmtpConnection(): Promise<boolean> {
  const transport = getTransporter();
  if (!transport) return false;

  try {
    await transport.verify();
    logger.info("SMTP connection verified successfully");
    return true;
  } catch (error) {
    logger.error("SMTP connection verification failed: " + (error as Error).message);
    return false;
  }
}
/**
 * PRD-52: приглашение рецензенту. Отдельное письмо, а не переиспользованное
 * «вам назначен тест»: рецензента не оценивают, и обещание «ваш результат
 * сохранится» было бы прямой неправдой — его прогон никуда не записывается.
 */
export async function sendReviewInviteEmail(opts: {
  to: string;
  userName?: string;
  testTitle: string;
  magicLink: string;
  expiresAt: Date;
}): Promise<boolean> {
  const APP_NAME = appName();

  const until = printDay(opts.expiresAt, "2-digit");
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: ${C.fg}; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: ${C.accent}; color: ${C.accentText}; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; }
    .content { background: ${C.page}; padding: 30px; border-radius: 0 0 8px 8px; }
    ${BUTTON_CSS}
    .muted { color: ${C.fgMuted}; font-size: 13px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header"><h1>${APP_NAME}</h1></div>
    <div class="content">
      <p>Здравствуйте${opts.userName ? ", " + opts.userName : ""}!</p>
      <p>Вас пригласили отрецензировать тест «${opts.testTitle}».</p>
      <p>По ссылке откроется тест в режиме рецензирования: вы пройдёте его как участник и
         сможете оставить комментарии к конкретным вопросам. Ваши ответы никуда не
         записываются и никак не оцениваются — сохраняются только комментарии.</p>
      <p style="text-align:center"><a class="button" href="${opts.magicLink}">Открыть тест</a></p>
      <p class="muted">Ссылка личная, действует до ${until}. Не пересылайте её другим:
         комментарии будут подписаны вашим именем.</p>
    </div>
  </div>
</body>
</html>`;

  const outcome = await deliver(`Review invite for test "${opts.testTitle}"`, {
    to: opts.to, subject: `Тест «${opts.testTitle}» — на рецензирование`, html,
  });
  if (outcome === "sent") return true;
  logUndeliveredLink("Review link", opts.to, opts.magicLink, outcome);
  return false;
}
