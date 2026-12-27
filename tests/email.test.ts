/**
 * @module tests/email.test
 * @description Unit coverage for {@link module:server/email}. nodemailer is
 * mocked (a fake transport whose `sendMail`/`verify` resolve or reject on
 * demand) and the SMTP settings are toggled on the real `config` singleton, so
 * every branch is exercised without a network: SMTP-not-configured (link logged,
 * returns false), a successful send (returns true) and a send failure (caught,
 * link logged, returns false).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const m = vi.hoisted(() => ({
  sendMail: vi.fn(),
  verify: vi.fn(),
  createTransport: vi.fn(),
}));

vi.mock("nodemailer", () => ({
  default: {
    createTransport: (...args: unknown[]) => {
      m.createTransport(...args);
      return { sendMail: m.sendMail, verify: m.verify };
    },
  },
}));
vi.mock("../server/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// eslint-disable-next-line import/first -- import after vi.mock
import { config } from "../server/config";
// eslint-disable-next-line import/first
import { logger } from "../server/logger";
// eslint-disable-next-line import/first
import {
  sendPasswordResetEmail,
  sendAssignmentEmail,
  sendInviteEmail,
  sendReviewInviteEmail,
  verifySmtpConnection,
} from "../server/email";

/** Put the config singleton into a fully-configured SMTP state. */
function configureSmtp(from = "noreply@x.test") {
  config.email = {
    host: "smtp.x.test",
    port: 587,
    secure: false,
    from,
    auth: { user: "smtp-user@x.test", pass: "secret" },
  } as never;
  config.server = { ...config.server, appName: "TestApp" } as never;
}

/** Wipe SMTP host/credentials so getTransporter() returns null. */
function disableSmtp() {
  config.email = {
    host: "",
    port: 587,
    secure: false,
    from: "",
    auth: { user: "", pass: "" },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  configureSmtp();
  m.sendMail.mockResolvedValue({ messageId: "1" });
  m.verify.mockResolvedValue(true);
});

describe("sendPasswordResetEmail", () => {
  it("returns false when SMTP is not configured", async () => {
    disableSmtp();
    expect(await sendPasswordResetEmail("u@x.test", "https://reset")).toBe(false);
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("sends and returns true (with a personalised greeting)", async () => {
    const ok = await sendPasswordResetEmail("u@x.test", "https://reset", "Иван");
    expect(ok).toBe(true);
    const call = m.sendMail.mock.calls[0][0];
    expect(call.to).toBe("u@x.test");
    expect(call.subject).toContain("TestApp");
    expect(call.html).toContain("Иван");
    expect(call.from).toContain("noreply@x.test");
  });

  it("returns false when the transport throws", async () => {
    m.sendMail.mockRejectedValueOnce(new Error("smtp down"));
    expect(await sendPasswordResetEmail("u@x.test", "https://reset")).toBe(false);
  });

  it("falls back to the SMTP user as the from address when 'from' is empty", async () => {
    configureSmtp("");
    await sendPasswordResetEmail("u@x.test", "https://reset");
    expect(m.sendMail.mock.calls[0][0].from).toContain("smtp-user@x.test");
  });
});

describe("sendAssignmentEmail", () => {
  const base = { to: "u@x.test", testId: "t1", testTitle: "Quiz", magicLink: "https://go" };

  it("returns false and logs when SMTP is not configured", async () => {
    disableSmtp();
    expect(await sendAssignmentEmail(base)).toBe(false);
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("sends with a formatted due date and description", async () => {
    const ok = await sendAssignmentEmail({
      ...base,
      userName: "Пётр",
      testDescription: "desc",
      dueDate: new Date("2026-08-01T00:00:00Z"),
    });
    expect(ok).toBe(true);
    const html = m.sendMail.mock.calls[0][0].html as string;
    expect(html).toContain("desc");
    expect(html).toContain("2026");
  });

  describe("сроки в письме", () => {
    const zone = process.env.TZ;
    afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    const letter = () => {
      const { html, text } = m.sendMail.mock.calls[0][0] as { html: string; text: string };
      return { html, text };
    };

    it("срок ссылки и срок сдачи — разные даты, каждая на своём месте", async () => {
      await sendAssignmentEmail({
        ...base, dueDate: new Date("2027-03-01T00:00:00Z"), linkExpiresAt: new Date("2026-12-31T23:59:59.999"),
      });
      const { html, text } = letter();
      expect(html).toContain("Срок сдачи:</strong> 01 марта 2027");
      expect(html).toContain("Ссылка действительна до 31 декабря 2026");
      expect(text).toContain("Срок сдачи: 01 марта 2027");
      expect(text).toContain("Ссылка действительна до 31 декабря 2026");
    });

    it("срок ссылки назван и без срока сдачи", async () => {
      await sendAssignmentEmail({ ...base, linkExpiresAt: new Date("2027-01-26T23:59:59.999") });
      const { html } = letter();
      expect(html).toContain("Ссылка действительна до 26 января 2027");
      expect(html).not.toContain("Срок сдачи");
    });

    it("без ссылки её срок не печатается", async () => {
      const { magicLink: _link, ...withheld } = base;
      await sendAssignmentEmail({ ...withheld, linkExpiresAt: new Date("2027-01-26T23:59:59.999") });
      expect(letter().html).not.toContain("Ссылка действительна");
    });

    it("день не сдвигается в поясе западнее Гринвича", async () => {
      process.env.TZ = "America/New_York";
      await sendAssignmentEmail({ ...base, dueDate: new Date("2026-08-01T00:00:00Z") });
      expect(letter().html).toContain("Срок сдачи:</strong> 01 августа 2026");
    });
  });

  it("sends without an optional due date/description", async () => {
    expect(await sendAssignmentEmail({ ...base, dueDate: null, testDescription: null })).toBe(true);
  });

  it("returns false when the transport throws", async () => {
    m.sendMail.mockRejectedValueOnce(new Error("boom"));
    expect(await sendAssignmentEmail(base)).toBe(false);
  });

  // D-3 (PLAN_MAGIC_LINK_SCOPE.md, Этап 3): withheld for privileged recipients —
  // `magicLink` is omitted and the letter falls back to a plain link that needs
  // an ordinary sign-in. Since PRD-28 раздел 6 that fallback addresses the test
  // itself (`/learner/test/<id>`), not the general login page.
  describe("without a magicLink (withheld for a privileged recipient)", () => {
    const withheld = { to: "u@x.test", testId: "t1", testTitle: "Quiz" };

    it("renders a sign-in call-to-action instead of a magic link", async () => {
      const ok = await sendAssignmentEmail(withheld);
      expect(ok).toBe(true);
      const call = m.sendMail.mock.calls[0][0];
      expect(call.html).toContain("/learner/test/t1");
      expect(call.html).toContain("Войти и пройти тест");
      expect(call.html).toContain("После входа откроется страница теста.");
      expect(call.text).toContain("/learner/test/t1");
      expect(call.text).toContain("После входа откроется страница теста.");
    });

    it("mentions no token, access link or the reason it is absent", async () => {
      const ok = await sendAssignmentEmail(withheld);
      expect(ok).toBe(true);
      const call = m.sendMail.mock.calls[0][0];
      expect(call.html).not.toContain("/access/");
      expect(call.text).not.toContain("/access/");
      // No hint at roles/permissions anywhere in the letter (product decision
      // 2026-07-30: forwarded e-mails must not disclose the protection).
      expect(call.html).not.toMatch(/роль|прав/i);
      expect(call.text).not.toMatch(/роль|прав/i);
    });

    it("logs the fallback URL (and no token) when SMTP is not configured", async () => {
      disableSmtp();
      expect(await sendAssignmentEmail(withheld)).toBe(false);
      const loggedLoginLine = (logger.info as any).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((line: string) => line.startsWith("Login required: "));
      expect(loggedLoginLine).toContain("/learner/test/t1");
      const loggedLinkLine = (logger.info as any).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((line: string) => line.startsWith("Link: "));
      expect(loggedLinkLine).toBeUndefined();
    });

    it("logs the fallback URL (and no token) when the transport throws", async () => {
      m.sendMail.mockRejectedValueOnce(new Error("boom"));
      expect(await sendAssignmentEmail(withheld)).toBe(false);
      const loggedLoginLine = (logger.info as any).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((line: string) => line.startsWith("Login required: "));
      expect(loggedLoginLine).toContain("/learner/test/t1");
    });
  });

  it("with a magicLink, the call-to-action is unchanged (byte-identical CTA block)", async () => {
    // Guards against regressions in the branch that must stay untouched: the
    // exact copy an already-passing recipient has always seen.
    await sendAssignmentEmail(base);
    const call = m.sendMail.mock.calls[0][0];
    expect(call.html).toContain(
      "Для прохождения теста нажмите на кнопку ниже — вход произойдёт автоматически, пароль не требуется:",
    );
    expect(call.html).toContain(`<a href="${base.magicLink}" class="button"`);
    expect(call.html).toContain("Пройти тест");
    expect(call.html).toContain("Ссылка персональная — не передавайте её другим людям.");
    expect(call.text).toContain("Для прохождения перейдите по ссылке (пароль не требуется):");
    expect(call.text).toContain("Ссылка персональная — не передавайте её другим.");
  });
});

// PRD-28 FR-20: a letter that did not go out still leaves a WORKING key behind
// (недоставка не отменяет выпуск ссылки), so the fallback logging is the one
// place where a bulk run against a broken transport could drop hundreds of live
// passwordless links into a file, each next to its recipient's address.
/** Every line the logger was handed, joined for substring checks. */
function loggedLines(): string {
  const calls = [logger.info, logger.warn, logger.error, logger.debug]
    .flatMap((fn) => (fn as any).mock.calls as unknown[][]);
  return calls.map((c) => String(c[0])).join("\n");
}

describe("недоставленное письмо с разовой ссылкой не пишет её в журнал", () => {
  const savedEnv = process.env.NODE_ENV;
  const withLink = {
    to: "u@x.test",
    testId: "t1",
    testTitle: "Quiz",
    magicLink: "https://app.test/access/deadbeefdeadbeef",
  };

  afterEach(() => {
    process.env.NODE_ENV = savedEnv;
  });

  it("в рабочем окружении: SMTP выключен — ни токена, ни /access/", async () => {
    process.env.NODE_ENV = "production";
    disableSmtp();

    expect(await sendAssignmentEmail(withLink)).toBe(false);

    const lines = loggedLines();
    expect(lines).not.toContain("/access/");
    expect(lines).not.toContain("deadbeefdeadbeef");
    // What is left is what makes the failure actionable, and nothing more.
    expect(lines).toContain("To: u*****@x.test");
    expect(lines).toContain("Test: Quiz");
  });

  it("в рабочем окружении: транспорт упал — ни токена, ни /access/", async () => {
    process.env.NODE_ENV = "production";
    m.sendMail.mockRejectedValueOnce(new Error("smtp down"));

    expect(await sendAssignmentEmail(withLink)).toBe(false);

    const lines = loggedLines();
    expect(lines).not.toContain("/access/");
    expect(lines).not.toContain("deadbeefdeadbeef");
    expect(lines).toContain("To: u*****@x.test");
  });

  it("в окружении разработки строка со ссылкой остаётся", async () => {
    // With SMTP off in development, the log is the only way to get the link by
    // hand — removing it there would take the local scenario away entirely.
    process.env.NODE_ENV = "development";
    disableSmtp();

    expect(await sendAssignmentEmail(withLink)).toBe(false);

    expect(loggedLines()).toContain(`Link: ${withLink.magicLink}`);
  });
});

// FIX-003: a reset link and an invitation set the PASSWORD of the account, so a copy in the log is
// the account itself — for half an hour and for seven days respectively.
describe("недоставленное письмо со ссылкой на пароль не пишет её в журнал", () => {
  const savedEnv = process.env.NODE_ENV;
  const to = "person@x.test";
  const link = "https://app.test/reset-password?token=deadbeefdeadbeef";
  const letters: Array<[string, () => Promise<boolean>]> = [
    ["сброс пароля", () => sendPasswordResetEmail(to, link)],
    ["приглашение", () => sendInviteEmail({ to, inviteLink: link })],
  ];
  const failures: Array<[string, () => void]> = [
    ["почта выключена", disableSmtp],
    ["почта упала", () => m.sendMail.mockRejectedValueOnce(new Error("smtp down"))],
  ];

  afterEach(() => {
    process.env.NODE_ENV = savedEnv;
  });

  for (const [letter, send] of letters) {
    for (const [failure, breakMail] of failures) {
      it(`${letter}, ${failure}: в рабочем окружении — только факт и скрытый адрес`, async () => {
        process.env.NODE_ENV = "production";
        breakMail();

        expect(await send()).toBe(false);

        const lines = loggedLines();
        expect(lines).not.toContain("deadbeefdeadbeef");
        expect(lines).not.toContain("/reset-password");
        expect(lines).not.toContain(to);
        // The failure itself has to stay findable, by level and by a recognisable recipient.
        const warnings = (logger.warn as any).mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
        expect(warnings).toContain("pe*****@x.test");
      });

      it(`${letter}, ${failure}: при разработке ссылка остаётся`, async () => {
        process.env.NODE_ENV = "development";
        breakMail();
        expect(await send()).toBe(false);
        expect(loggedLines()).toContain(link);
      });
    }
  }

  it("без объявленного окружения действует строгое правило", async () => {
    delete process.env.NODE_ENV;
    disableSmtp();
    await sendPasswordResetEmail(to, link);
    expect(loggedLines()).not.toContain("deadbeefdeadbeef");
  });
});

describe("sendInviteEmail", () => {
  const base = { to: "u@x.test", inviteLink: "https://invite" };

  it("returns false and logs when SMTP is not configured", async () => {
    disableSmtp();
    expect(await sendInviteEmail(base)).toBe(false);
  });

  it("sends with an inviter name", async () => {
    const ok = await sendInviteEmail({ ...base, userName: "Анна", inviterName: "Admin" });
    expect(ok).toBe(true);
    expect(m.sendMail.mock.calls[0][0].html).toContain("Admin");
  });

  it("sends without an inviter name (impersonal copy)", async () => {
    expect(await sendInviteEmail(base)).toBe(true);
  });

  it("returns false when the transport throws", async () => {
    m.sendMail.mockRejectedValueOnce(new Error("nope"));
    expect(await sendInviteEmail(base)).toBe(false);
  });
});

// Regression (2026-07-31): the button label came out accent-on-accent — the
// colour lived only in the `<style>` block and mail clients overrode the anchor
// with their own link colour. Every call-to-action must carry the contrasting
// colour inline (and `!important`, which outranks the client's stylesheet).
describe("call-to-action button contrast", () => {
  const cases: Array<[string, () => Promise<unknown>]> = [
    ["password reset", () => sendPasswordResetEmail("u@x.test", "https://reset")],
    ["assignment (magic link)", () => sendAssignmentEmail({ to: "u@x.test", testId: "t1", testTitle: "Q", magicLink: "https://go" })],
    ["assignment (sign-in fallback)", () => sendAssignmentEmail({ to: "u@x.test", testId: "t1", testTitle: "Q" })],
    ["invite", () => sendInviteEmail({ to: "u@x.test", inviteLink: "https://invite" })],
  ];

  it.each(cases)("%s: the button carries an inline !important colour", async (_name, send) => {
    await send();
    const html = m.sendMail.mock.calls[0][0].html as string;
    const anchor = html.match(/<a[^>]*class="button"[^>]*>.*?<\/a>/s)?.[0];
    expect(anchor).toBeDefined();
    // Both the anchor and its inner span state the colour explicitly.
    expect(anchor!.match(/color:\s*#FFFFFF\s*!important/gi)?.length).toBeGreaterThanOrEqual(2);
    // ...and it is NOT the accent the button sits on.
    expect(anchor).not.toMatch(/color:\s*#7700FF/i);
  });
});

describe("verifySmtpConnection", () => {
  it("returns false when SMTP is not configured", async () => {
    disableSmtp();
    expect(await verifySmtpConnection()).toBe(false);
  });

  it("returns true when the transport verifies", async () => {
    expect(await verifySmtpConnection()).toBe(true);
    expect(m.verify).toHaveBeenCalled();
  });

  it("returns false when verify throws", async () => {
    m.verify.mockRejectedValueOnce(new Error("auth failed"));
    expect(await verifySmtpConnection()).toBe(false);
  });
});

// A stand holds a copy of real people: a letter from it must reach nobody but the testers.
describe("список разрешённых получателей", () => {
  const link = "https://app.test/access/deadbeefdeadbeef";
  const letters: Array<[string, (to: string) => Promise<boolean>]> = [
    ["сброс пароля", (to) => sendPasswordResetEmail(to, link)],
    ["приглашение", (to) => sendInviteEmail({ to, inviteLink: link })],
    ["назначение", (to) => sendAssignmentEmail({ to, testId: "t1", testTitle: "Quiz", magicLink: link })],
    ["рецензирование", (to) => sendReviewInviteEmail({ to, testTitle: "Quiz", magicLink: link, expiresAt: new Date() })],
  ];
  const allow = (list: string[] | null) => { config.email = { ...config.email, allowedRecipients: list }; };

  for (const [letter, send] of letters) {
    it(`${letter}: адрес не из списка — письма нет, в журнале скрытый адрес и причина`, async () => {
      allow(["tester@x.test", "@allowed.test"]);
      expect(await send("person@real.test")).toBe(false);
      expect(m.sendMail).not.toHaveBeenCalled();
      const lines = loggedLines();
      expect(lines).toContain("pe*****@real.test");
      expect(lines).toContain("allowedRecipients");
      expect(lines).not.toContain("person@real.test");
      expect(lines).not.toContain("deadbeefdeadbeef");
    });

    it(`${letter}: адрес из списка, регистр не важен`, async () => {
      allow(["tester@x.test"]);
      expect(await send("Tester@X.test")).toBe(true);
      expect(m.sendMail).toHaveBeenCalledTimes(1);
    });
  }

  it.each([
    ["person@allowed.test", true],
    ["Person@ALLOWED.test", true],
    ["person@sub.allowed.test", false],
    ["person@notallowed.test", false],
    // Two addresses in one field: the mail server would write to both.
    ["person@real.test,tester@allowed.test", false],
  ])("домен «@allowed.test», адрес %s — %s", async (to, sent) => {
    allow(["@allowed.test"]);
    expect(await sendPasswordResetEmail(to, link)).toBe(sent);
  });

  it("пустой список — никому, без списка — всем", async () => {
    allow([]);
    expect(await sendPasswordResetEmail("tester@x.test", link)).toBe(false);
    allow(null);
    expect(await sendPasswordResetEmail("person@real.test", link)).toBe(true);
  });

  it("в разработке ссылка остаётся в журнале: иначе её негде взять", async () => {
    const savedEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      allow([]);
      await sendAssignmentEmail({ to: "person@real.test", testId: "t1", testTitle: "Quiz", magicLink: link });
      expect(loggedLines()).toContain(link);
    } finally {
      process.env.NODE_ENV = savedEnv;
    }
  });
});

describe("отправка писем", () => {
  it("идёт через одно место: проверка получателя не обходится", () => {
    const callers = readdirSync("server", { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => [file, readFileSync(join("server", file), "utf8").split(".sendMail(").length - 1] as const)
      .filter(([, calls]) => calls > 0);
    expect(callers).toEqual([["email.ts", 1]]);
  });
});
