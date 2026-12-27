/**
 * @module server/services/user-sessions
 *
 * Ending the open sessions of a user. A session outlives the password it was opened with, so
 * whoever changes the password, blocks or deletes the account ends the sessions too: otherwise a
 * stolen session keeps working for a day after the person has reacted.
 */
import type { SessionData, Store } from "express-session";
import { logger } from "../logger";

/**
 * End the sessions of a user.
 *
 * @param store The session store (`req.sessionStore`).
 * @param userId Whose sessions to end.
 * @param exceptId Session to keep: the one the request came from.
 * @returns How many sessions were ended; `0` when the store cannot list sessions.
 */
export async function destroyUserSessions(store: Store, userId: string, exceptId?: string): Promise<number> {
  if (!store.all) return 0;
  const all = await new Promise<Record<string, SessionData> | SessionData[]>((resolve, reject) =>
    store.all!((error, sessions) => (error ? reject(error) : resolve((sessions ?? {}) as never))),
  );
  const entries = Array.isArray(all)
    ? all.map((s) => [(s as SessionData & { id?: string }).id ?? "", s] as const)
    : Object.entries(all);
  const ids = entries.filter(([id, s]) => id && id !== exceptId && s?.userId === userId).map(([id]) => id);
  await Promise.all(
    ids.map((id) => new Promise<void>((resolve, reject) => store.destroy(id, (e) => (e ? reject(e) : resolve())))),
  );
  return ids.length;
}

/**
 * {@link destroyUserSessions} for a change that is already written: a failure of the store is
 * logged and does not turn the finished change into an error.
 *
 * @param store The session store.
 * @param userId Whose sessions to end.
 * @param exceptId Session to keep.
 */
export async function endUserSessions(store: Store, userId: string, exceptId?: string): Promise<void> {
  try {
    await destroyUserSessions(store, userId, exceptId);
  } catch (error) {
    logger.error(`Sessions of user ${userId} were not ended: ${(error as Error).message}`, "auth");
  }
}
