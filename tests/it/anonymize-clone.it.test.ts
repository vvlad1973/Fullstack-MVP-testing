/**
 * @module tests/it/anonymize-clone.it.test
 * @description Anonymising a copy of the production database (task 18 of
 * docs/plans/PLAN_high_review_fixes.md) on a real database (pglite): what is replaced, what stays,
 * that equal values stay equal, that a second run spoils nothing and a failed one changes nothing.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import {
  users, scormAttempts, scormPackages, lmsImportBatches, assignmentAccessTokens, passwordResetTokens,
  analyticsSlices, savedListFilters,
} from "@shared/schema";
import { DELETED_USER_LABEL } from "@shared/users/deleted-user";
import { createHarness, type Harness } from "./db-harness";

const h = vi.hoisted(() => ({ current: null as Harness | null }));
vi.mock("../../server/db", () => ({
  get db() {
    if (!h.current) throw new Error("harness not initialized");
    return h.current.db;
  },
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { config } from "../../server/config";
// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { createEmailCipher, decryptEmail, hashEmail, hashPassword, verifyPassword } from "../../server/utils/crypto";
// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { anonymizeClone, ANONYMIZED_COLUMNS } from "../../scripts/db/anonymize";
// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { referencesOfKind } from "../../server/services/user-deletion/references";

const OLD_KEYS = { password: "production-key", salt: "production-salt" };
const db = () => h.current!.db;
const now = new Date("2026-12-27T10:00:00Z");
let tick = 0;

async function person(email: string | null, extra: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  const cipher = await createEmailCipher(OLD_KEYS);
  await db().insert(users).values({
    id, name: `Имя ${email}`, status: "active", passwordHash: await hashPassword("Secret!2026"),
    email: email && cipher.encrypt(email), emailHash: email && hashEmail(email),
    createdAt: new Date(now.getTime() + ++tick * 1000), ...extra,
  } as never);
  return id;
}

async function passage(extra: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await db().insert(scormAttempts).values({
    id, startedAt: new Date(now.getTime() + ++tick * 1000), lastActivityAt: now, ...extra,
  } as never);
  return id;
}

const user = async (id: string) => (await db().select().from(users).where(eq(users.id, id)))[0];
const attempt = async (id: string) => (await db().select().from(scormAttempts).where(eq(scormAttempts.id, id)))[0];
const run = (over: Record<string, unknown> = {}) =>
  anonymizeClone({ database: "postgres", sourceDatabase: "prod", oldKeys: OLD_KEYS, ...over } as never);

beforeAll(async () => { h.current = await createHarness(); });
afterAll(async () => { await h.current!.close(); });
beforeEach(async () => {
  await h.current!.reset();
  config.email.allowedRecipients = ["keep@x.test", "@team.test"];
});

describe("anonymizeClone", () => {
  it("имя, адрес и пароль человека заменены; войти под ним нельзя", async () => {
    const id = await person("ivanov@corp.test", { name: "Иванов Иван" });
    await run();
    const u = await user(id);
    expect(u.name).toBe("Участник 001");
    expect(await decryptEmail(u.email!)).toBe("user-001@example.invalid");
    expect(u.emailHash).toBe(hashEmail("user-001@example.invalid"));
    expect(await verifyPassword("Secret!2026", u.passwordHash!)).toBe(false);
  });

  it("учётка из списка сохраняет имя, адрес и пароль, адрес зашифрован новым ключом", async () => {
    const byAddress = await person("keep@x.test", { name: "Владелец" });
    const byDomain = await person("anna@team.test", { name: "Анна" });
    const before = await user(byAddress);
    await run();
    const u = await user(byAddress);
    expect([u.name, u.passwordHash, u.emailHash]).toEqual(["Владелец", before.passwordHash, before.emailHash]);
    expect(u.email).not.toBe(before.email);
    expect(await decryptEmail(u.email!)).toBe("keep@x.test");
    expect((await user(byDomain)).name).toBe("Анна");
  });

  it("чего у учётки не было, то не появляется: внешний участник без пароля и адреса, удалённый", async () => {
    const external = await person(null, { passwordHash: null, isExternal: true });
    const deleted = await person(null, { passwordHash: null, name: DELETED_USER_LABEL, status: "deleted" });
    await run();
    expect(await user(external)).toMatchObject({ name: "Участник 001", email: null, emailHash: null, passwordHash: null });
    expect(await user(deleted)).toMatchObject({ name: DELETED_USER_LABEL, email: null, passwordHash: null });
  });

  it("одинаковые коды и названия остаются одинаковыми в обеих таблицах", async () => {
    const a = await person("a@corp.test", { externalKey: "TAB-7", lmsLearnerId: "lms-1", organization: "Северсталь", unit: "Цех 1", position: "Мастер" });
    const b = await person("b@corp.test", { externalKey: "TAB-8", organization: "СЕВЕРСТАЛЬ", unit: "Цех 2" });
    const p = await passage({ userId: a, lmsUserId: "lms-1", lmsUserOrg: "Северсталь", lmsUserUnit: "Цех 2", lmsUserPosition: "Мастер" });
    await run();
    const [ua, ub, pa] = [await user(a), await user(b), await attempt(p)];
    expect(ua.externalKey).toMatch(/^K-\d{3}$/);
    expect(ub.externalKey).toMatch(/^K-\d{3}$/);
    expect(ua.externalKey).not.toBe(ub.externalKey);
    expect(pa.lmsUserId).toBe(ua.lmsLearnerId);
    expect(ua.organization).toBe("Организация 1");
    expect([ub.organization, pa.lmsUserOrg]).toEqual(["Организация 1", "Организация 1"]);
    expect(pa.lmsUserUnit).toBe(ub.unit);
    expect(ua.unit).not.toBe(ub.unit);
    expect(ua.unit).toMatch(/^Подразделение \d$/);
    expect(pa.lmsUserPosition).toBe("Должность 1");
  });

  it("прохождение называет человека так же, как учётка; без учётки у человека свой псевдоним", async () => {
    const a = await person("a@corp.test");
    const kept = await person("keep@x.test", { name: "Владелец" });
    const linked = await passage({ userId: a, lmsUserName: "Имя Из СДО", lmsUserEmail: "a@corp.test" });
    const own = await passage({ userId: kept, lmsUserName: "Владелец В СДО", lmsUserEmail: "keep@x.test" });
    const byEmail = await passage({ lmsUserName: "Тот же", lmsUserEmail: "A@corp.test" });
    const alone = await passage({ participantKey: "p1", lmsUserName: "Петров", lmsUserEmail: "petrov@corp.test" });
    const again = await passage({ participantKey: "p1", lmsUserName: "Петров П." });
    const nameless = await passage({ participantKey: "p2" });
    await run();
    expect(await attempt(linked)).toMatchObject({ lmsUserName: "Участник 001", lmsUserEmail: "user-001@example.invalid" });
    expect(await attempt(own)).toMatchObject({ lmsUserName: "Владелец", lmsUserEmail: "keep@x.test" });
    expect((await attempt(byEmail)).lmsUserName).toBe("Участник 001");
    expect(await attempt(alone)).toMatchObject({ lmsUserName: "Участник 003", lmsUserEmail: "user-003@example.invalid", participantKey: "p1" });
    expect(await attempt(again)).toMatchObject({ lmsUserName: "Участник 003", lmsUserEmail: null });
    expect((await attempt(nameless)).lmsUserName).toBeNull();
  });

  it("выгрузки, ссылки, токены и секреты пакетов", async () => {
    const a = await person("a@corp.test");
    await db().insert(lmsImportBatches).values({
      id: "b1", testId: "t", fileName: "Северсталь Иванов.xlsx", fileHash: "h", anonymized: false,
      sourceAnonymized: false, linkUsers: true, importedBy: a, warningsJson: ["Иванов: строка 3"],
    } as never);
    await db().insert(assignmentAccessTokens).values({ id: "x", userId: a, testId: "t", tokenHash: "1", expiresAt: now } as never);
    await db().insert(passwordResetTokens).values({ id: "y", userId: a, tokenHash: "2", expiresAt: now } as never);
    for (const id of ["p1", "p2"]) {
      await db().insert(scormPackages).values({ id, testTitle: "T", secretKey: "same", apiBaseUrl: "", exportedAt: now, createdBy: a } as never);
    }
    await run();
    expect((await db().select().from(lmsImportBatches))[0]).toMatchObject({ fileName: "Выгрузка 1.xlsx", warningsJson: null });
    expect(await db().select().from(assignmentAccessTokens)).toEqual([]);
    expect(await db().select().from(passwordResetTokens)).toEqual([]);
    const secrets = (await db().select().from(scormPackages)).map((p) => p.secretKey);
    expect(new Set([...secrets, "same"]).size).toBe(3);
  });

  it("сохранённые срезы и фильтры называют те же подразделения новыми именами", async () => {
    const a = await person("a@corp.test", { organization: "Северсталь", unit: "Цех 1" });
    await db().insert(analyticsSlices).values({ name: "С", kind: "filter", createdBy: a, conditionsJson: { organizations: ["северсталь"], sources: ["web"] } } as never);
    await db().insert(savedListFilters).values({ scope: "users", name: "Ф", createdBy: a, conditionsJson: { units: ["Цех 1", "Нет такого"] } } as never);
    await run();
    expect((await db().select().from(analyticsSlices))[0].conditionsJson).toEqual({ organizations: ["Организация 1"], sources: ["web"] });
    expect((await db().select().from(savedListFilters))[0].conditionsJson).toEqual({ units: ["Подразделение 1", "Подразделение 2"] });
  });

  it("повторный запуск ничего не меняет", async () => {
    for (let n = 1; n <= 12; n++) {
      await person(`p${n}@corp.test`, { externalKey: `TAB-${n}`, organization: `Орг ${n}` });
    }
    await person("keep@x.test", { name: "Владелец" });
    await passage({ participantKey: "p1", lmsUserName: "Петров", lmsUserId: "TAB-3" });
    const image = async () => ({
      users: (await db().select().from(users).orderBy(users.createdAt)).map(({ passwordHash: _p, ...u }) => u),
      attempts: await db().select().from(scormAttempts),
    });
    await run();
    const first = await image();
    await run();
    expect(await image()).toEqual(first);
    // Thirteen people are encrypted twice: scrypt alone takes about as long as the default limit.
  }, 30_000);

  it.each([
    ["текущая база не та, что названа", { database: "stand" }],
    ["текущая база — источник", { sourceDatabase: "postgres" }],
  ])("отказ: %s", async (_case, over) => {
    const id = await person("a@corp.test");
    await expect(run(over)).rejects.toThrow();
    expect((await user(id)).name).toBe("Имя a@corp.test");
  });

  it("отказ, если список сохраняемых учёток не задан или прежние ключи не подходят", async () => {
    const id = await person("a@corp.test");
    await expect(run({ oldKeys: { password: "x", salt: "y" } })).rejects.toThrow();
    config.email.allowedRecipients = null;
    await expect(run()).rejects.toThrow();
    expect((await user(id)).name).toBe("Имя a@corp.test");
  });

  it("ошибка посередине откатывает всё", async () => {
    const id = await person("a@corp.test");
    await db().insert(scormPackages).values({ id: "p1", testTitle: "T", secretKey: "s", apiBaseUrl: "", exportedAt: now, createdBy: id } as never);
    await h.current!.client.exec(`CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'boom'; END $$;
      CREATE TRIGGER boom BEFORE UPDATE ON scorm_packages FOR EACH ROW EXECUTE FUNCTION boom();`);
    try {
      await expect(run()).rejects.toThrow();
    } finally {
      await h.current!.client.exec("DROP TRIGGER boom ON scorm_packages; DROP FUNCTION boom();");
    }
    expect((await user(id)).name).toBe("Имя a@corp.test");
  });

  it("у каждой колонки с персональными данными есть правило, и оно действует", async () => {
    const columns = referencesOfKind("pii").map((r) => `${r.table}.${r.column}`);
    expect(columns.filter((c) => !(c in ANONYMIZED_COLUMNS))).toEqual([]);

    const id = await person("a@corp.test", { externalKey: "TAB-1", lmsLearnerId: "L-1", expiresAt: now });
    await passage({ userId: id, lmsUserId: "L-1", lmsUserName: "Имя", lmsUserEmail: "a@corp.test", lmsUserOrg: "О", lmsUserUnit: "П", lmsUserPosition: "Д" });
    const read = async () => {
      const [u] = (await h.current!.client.query<Record<string, unknown>>("SELECT * FROM users")).rows;
      const [a] = (await h.current!.client.query<Record<string, unknown>>("SELECT * FROM scorm_attempts")).rows;
      return { users: u, scorm_attempts: a } as Record<string, Record<string, unknown>>;
    };
    const before = await read();
    await run();
    const after = await read();
    for (const column of columns) {
      const [table, name] = column.split(".");
      const same = JSON.stringify(before[table][name]) === JSON.stringify(after[table][name]);
      expect(same, column).toBe(ANONYMIZED_COLUMNS[column] === "keep");
    }
  });
});
