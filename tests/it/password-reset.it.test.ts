/**
 * @module tests/it/password-reset.it.test
 * @description One reset link sets one password. Runs `consumePasswordResetToken` over the real
 * schema: the guarantee is a conditional UPDATE inside a transaction, which a mock cannot show.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { passwordResetTokens, users } from "@shared/schema";
import { createHarness, type Harness } from "./db-harness";

const h = vi.hoisted(() => ({ current: null as Harness | null }));
vi.mock("../../server/db", () => ({
  get db() {
    if (!h.current) throw new Error("harness not initialized");
    return h.current.db;
  },
}));

// eslint-disable-next-line import/first -- must import AFTER vi.mock
import { DatabaseStorage } from "../../server/storage";
// eslint-disable-next-line import/first
import { verifyPassword } from "../../server/utils/crypto";

let storage: DatabaseStorage;
const db = () => h.current!.db;

beforeAll(async () => {
  h.current = await createHarness();
  storage = new DatabaseStorage();
});
afterAll(async () => {
  await h.current!.close();
});
beforeEach(async () => {
  await h.current!.reset();
});

const HOUR = 60 * 60 * 1000;

async function seed(ttlMs = HOUR) {
  const userId = randomUUID();
  await db().insert(users).values({
    id: userId, email: "e", emailHash: userId, name: "Кейт", passwordHash: "old", status: "pending", mustChangePassword: true,
  });
  await storage.createPasswordResetToken(userId, "first", "ip", ttlMs);
  await storage.createPasswordResetToken(userId, "second", "ip", ttlMs);
  return userId;
}
const accountOf = async (id: string) => (await db().select().from(users).where(eq(users.id, id)))[0];

describe("consumePasswordResetToken", () => {
  it("sets the password, opens a pending account and puts out every other link", async () => {
    const userId = await seed();
    expect(await storage.consumePasswordResetToken("first", "newpass123", new Date())).toEqual({ userId });

    const account = await accountOf(userId);
    expect(await verifyPassword("newpass123", account.passwordHash!)).toBe(true);
    expect(account).toMatchObject({ status: "active", mustChangePassword: false });
    const tokens = await db().select().from(passwordResetTokens);
    expect(tokens.every((t) => t.usedAt !== null)).toBe(true);
    expect(await storage.consumePasswordResetToken("second", "another123", new Date())).toBeNull();
  });

  it("lets one of two simultaneous resets through", async () => {
    await seed();
    const results = await Promise.all([
      storage.consumePasswordResetToken("first", "newpass111", new Date()),
      storage.consumePasswordResetToken("first", "newpass222", new Date()),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses an expired and an unknown link, and does not revive a blocked account", async () => {
    const userId = await seed(-1000);
    expect(await storage.consumePasswordResetToken("first", "newpass123", new Date())).toBeNull();
    expect(await storage.consumePasswordResetToken("nope", "newpass123", new Date())).toBeNull();
    expect((await accountOf(userId)).passwordHash).toBe("old");

    await h.current!.reset();
    const blocked = await seed();
    await db().update(users).set({ status: "inactive" }).where(eq(users.id, blocked));
    await storage.consumePasswordResetToken("first", "newpass123", new Date());
    expect((await accountOf(blocked)).status).toBe("inactive");
  });

  it("keeps the link working when the password was not written", async () => {
    await seed();
    await h.current!.client.exec("ALTER TABLE users ADD CONSTRAINT no_write CHECK (password_hash = 'old')");
    try {
      await expect(storage.consumePasswordResetToken("first", "newpass123", new Date())).rejects.toThrow();
      expect((await storage.getPasswordResetToken("first"))!.usedAt).toBeNull();
    } finally {
      await h.current!.client.exec("ALTER TABLE users DROP CONSTRAINT no_write");
    }
  });
});
