/**
 * @module tests/services.assignment-link.test
 * @description Unit coverage for {@link module:server/services/assignment-link}.
 * The storage layer, the e-mail transport and the D-3 role gate
 * (`mayReceiveAssignmentLink`) are mocked, so both branches — link minted and
 * link withheld — are exercised without a database or a network.
 *
 * The focus is the value the helper hands BACK to its caller (PRD-28 задача 6):
 * a bulk run needs the freshly minted link (the raw token is never stored, so
 * the moment of issue is the only moment it exists) and the per-address
 * delivery outcome. The raw token must reach the caller and NOTHING else — in
 * particular it must never appear in the log.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  mayReceive: vi.fn(),
  sendAssignmentEmail: vi.fn(),
  revokeTokens: vi.fn(),
  createToken: vi.fn(),
  setDelivery: vi.fn(),
  failQueued: vi.fn(),
}));

vi.mock("../server/logger", () => ({
  logger: { info: m.info, warn: m.warn, error: m.error, debug: m.debug },
}));
vi.mock("../server/services/access", () => ({
  mayReceiveAssignmentLink: m.mayReceive,
}));
vi.mock("../server/email", () => ({ sendAssignmentEmail: m.sendAssignmentEmail }));
vi.mock("../server/storage", () => ({
  storage: {
    revokeAssignmentAccessTokensByAssignmentAndUser: m.revokeTokens,
    createAssignmentAccessToken: m.createToken,
    setAssignmentLinkDelivery: m.setDelivery,
    failQueuedAssignmentLinks: m.failQueued,
  },
}));

// eslint-disable-next-line import/first -- import after vi.mock
import {
  deliverAssignmentLink, failLettersLeftWaiting, issueAssignmentLetter, resendTokenExpiry, resolveAssignmentTokenExpiry, sendAssignmentLetter,
} from "../server/services/assignment-link";

/** The plan's canonical call: a plain learner receiving a fresh assignment. */
const base = {
  user: { id: "u1", name: "Ученик", emailHash: "h" },
  email: "u1@example.com",
  assignmentId: "a1",
  testId: "t1",
  testTitle: "Тест",
  expiresAt: new Date("2026-09-01T00:00:00Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  m.mayReceive.mockResolvedValue(true);
  m.sendAssignmentEmail.mockResolvedValue(true);
  m.revokeTokens.mockResolvedValue(undefined);
  m.createToken.mockResolvedValue(undefined);
});

describe("deliverAssignmentLink", () => {
  it("учётке без почты ни письма, ни ссылки (PRD-54 BR-54-42)", async () => {
    // Ссылка, выпущенная в никуда, — живой пропуск, которого никто не должен был держать.
    const result = await deliverAssignmentLink({ ...base, email: null });

    expect(result).toEqual({ issued: false, delivered: false });
    expect(m.createToken).not.toHaveBeenCalled();
    expect(m.revokeTokens).not.toHaveBeenCalled();
    expect(m.sendAssignmentEmail).not.toHaveBeenCalled();
  });

  it("возвращает выпущенную ссылку вызывающему", async () => {
    const result = await deliverAssignmentLink(base);

    expect(result.issued).toBe(true);
    expect(result.magicLink).toMatch(/\/access\/[0-9a-f]{64}$/);
    expect(result.delivered).toBe(true);
  });

  it("для привилегированного получателя ссылки нет", async () => {
    m.mayReceive.mockResolvedValue(false);

    const result = await deliverAssignmentLink(base);

    expect(result.issued).toBe(false);
    expect(result.magicLink).toBeUndefined();
    expect(result.delivered).toBe(true);
    expect(m.createToken).not.toHaveBeenCalled();
  });

  it("неудача транспорта гасит delivered, но не выпуск ссылки", async () => {
    m.sendAssignmentEmail.mockResolvedValue(false);

    const result = await deliverAssignmentLink(base);

    expect(result.delivered).toBe(false);
    expect(result.issued).toBe(true);
    expect(result.magicLink).toMatch(/\/access\/[0-9a-f]{64}$/);
  });

  it("исход отправки виден и для отозванного получателя", async () => {
    m.mayReceive.mockResolvedValue(false);
    m.sendAssignmentEmail.mockResolvedValue(false);

    const result = await deliverAssignmentLink(base);

    expect(result).toEqual({ issued: false, delivered: false });
  });

  it("сырой токен не попадает в журнал", async () => {
    const result = await deliverAssignmentLink(base);
    const rawToken = result.magicLink!.split("/access/")[1];

    expect(rawToken).toHaveLength(64);
    const logged = [m.info, m.warn, m.error, m.debug]
      .flatMap((fn) => fn.mock.calls.flat())
      .filter((arg): arg is string => typeof arg === "string");
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(rawToken);
      expect(line).not.toContain("/access/");
    }
  });

  it("в базе оседает только хеш токена, а не сам токен", async () => {
    const result = await deliverAssignmentLink(base);
    const rawToken = result.magicLink!.split("/access/")[1];

    const stored = m.createToken.mock.calls[0][0] as { tokenHash: string };
    expect(stored.tokenHash).toHaveLength(64);
    expect(stored.tokenHash).not.toBe(rawToken);
  });
});

describe("исход письма хранится у ссылки", () => {
  const stored = () => m.createToken.mock.calls[0][0] as { tokenHash: string; delivery: string };

  it("ссылка выпускается с письмом в очереди и ждёт отправки", async () => {
    const letter = await issueAssignmentLetter(base);
    expect(stored().delivery).toBe("queued");
    expect(m.sendAssignmentEmail).not.toHaveBeenCalled();

    expect(await sendAssignmentLetter(letter!)).toBe(true);
    expect(m.setDelivery).toHaveBeenCalledWith(stored().tokenHash, "sent");
  });

  it.each([
    ["отказ почты", () => m.sendAssignmentEmail.mockResolvedValue(false)],
    ["сбой отправки", () => m.sendAssignmentEmail.mockRejectedValue(new Error("lost"))],
  ])("%s — письмо не отправлено", async (_case, break_) => {
    break_();
    expect((await deliverAssignmentLink(base)).delivered).toBe(false);
    expect(m.setDelivery).toHaveBeenCalledWith(stored().tokenHash, "failed");
  });

  it("не записанный исход не отменяет ушедшее письмо", async () => {
    m.setDelivery.mockRejectedValue(new Error("db"));
    expect((await deliverAssignmentLink(base)).delivered).toBe(true);
    expect(m.error).toHaveBeenCalled();
  });

  it("при запуске письма прошлой работы помечены неотправленными, и журнал это говорит", async () => {
    m.failQueued.mockResolvedValue(0);
    await failLettersLeftWaiting();
    expect(m.warn).not.toHaveBeenCalled();
    m.failQueued.mockResolvedValue(3);
    await failLettersLeftWaiting();
    expect(m.warn).toHaveBeenCalledWith(expect.stringContaining("3"), "assignments");
  });

  it("у письма без ссылки отмечать нечего", async () => {
    m.mayReceive.mockResolvedValue(false);
    await deliverAssignmentLink(base);
    expect(m.setDelivery).not.toHaveBeenCalled();
  });
});

/** A day of a date field as it is stored: midnight UTC. */
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
/** A moment by the clock of the server. */
const at = (value: string) => new Date(value);

describe("срок ссылки", () => {
  const now = at("2026-12-27T15:00:00");

  it("«до 31.12» — весь день 31 декабря", () => {
    const expiry = resolveAssignmentTokenExpiry(day("2026-12-31"), null, now);
    expect(expiry > at("2026-12-31T23:59:00")).toBe(true);
    expect(expiry < at("2027-01-01T00:00:00")).toBe(true);
  });

  it("срок ссылки важнее срока сдачи, а без него действует срок сдачи", () => {
    expect(resolveAssignmentTokenExpiry(day("2026-12-31"), day("2027-03-01"), now)).toEqual(at("2026-12-31T23:59:59.999"));
    expect(resolveAssignmentTokenExpiry(null, day("2027-03-01"), now)).toEqual(at("2027-03-01T23:59:59.999"));
  });

  it.each(["2026-12-27T00:30:00", "2026-12-27T15:00:00", "2026-12-27T23:30:00"])(
    "без сроков — 30 дней, последний целиком (сейчас %s)",
    (moment) => {
      expect(resolveAssignmentTokenExpiry(null, null, at(moment))).toEqual(at("2027-01-26T23:59:59.999"));
    },
  );

  it("повторная отправка берёт срок назначения", () => {
    expect(resendTokenExpiry({ linkExpiresAt: day("2026-12-31"), dueDate: day("2027-03-01") }, now))
      .toEqual({ expiresAt: at("2026-12-31T23:59:59.999"), renewed: false });
    // Последний день ещё не прошёл.
    expect(resendTokenExpiry({ linkExpiresAt: day("2026-12-27"), dueDate: null }, now).renewed).toBe(false);
    expect(resendTokenExpiry({ linkExpiresAt: null, dueDate: null }, now))
      .toEqual({ expiresAt: at("2027-01-26T23:59:59.999"), renewed: false });
  });

  it("прошедший срок заменяется 30 днями, и об этом сказано", () => {
    const renewed = { expiresAt: at("2027-01-26T23:59:59.999"), renewed: true };
    expect(resendTokenExpiry({ linkExpiresAt: day("2026-12-26"), dueDate: null }, now)).toEqual(renewed);
    expect(resendTokenExpiry({ linkExpiresAt: null, dueDate: day("2026-12-01") }, now)).toEqual(renewed);
    // Срок ссылки прошёл, срок сдачи впереди: действует срок ссылки, значит он истёк.
    expect(resendTokenExpiry({ linkExpiresAt: day("2026-12-26"), dueDate: day("2027-03-01") }, now)).toEqual(renewed);
  });

  it("письмо называет срок ссылки", async () => {
    await deliverAssignmentLink({ ...base, dueDate: day("2026-08-01") });
    expect(m.sendAssignmentEmail).toHaveBeenCalledWith(expect.objectContaining({
      dueDate: day("2026-08-01"), linkExpiresAt: base.expiresAt,
    }));
  });
});
