/**
 * @module server/storage/groups-repository
 * @description Data access for the group domain: groups and user membership
 * (`groups` + `user_groups`). Membership mutations that touch several rows
 * (`deleteGroup`, `setUserGroups`) run inside a transaction so a partial write
 * cannot leave inconsistent state. `getGroupUsers` decrypts member emails on
 * read. Exposed through the `IStorage` facade, never imported by routes.
 */
import { randomUUID } from "crypto";
import { eq, and, desc, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db";
import {
  groups, userGroups, users, scormAttempts, lmsImportBatches,
  type Group, type InsertGroup, type User, type UserGroup,
} from "@shared/schema";
import { decryptEmail } from "../utils/crypto";
import { pickDefined } from "./shared";

/** A person in a group, as the list of groups shows them. */
export type GroupMember = Pick<User, "id" | "email" | "name" | "isExternal"> & { groupId: string };

/** Repository for `groups` and the `user_groups` membership table. */
export class GroupsRepository {
  async getGroups(): Promise<Group[]> {
    return db.select().from(groups).orderBy(desc(groups.createdAt));
  }

  async getGroup(id: string): Promise<Group | undefined> {
    const [group] = await db.select().from(groups).where(eq(groups.id, id));
    return group || undefined;
  }

  /**
   * Several groups in one query. A group that no longer exists is simply absent.
   *
   * @param ids Groups asked for.
   */
  async getGroupsByIds(ids: readonly string[]): Promise<Group[]> {
    if (ids.length === 0) return [];
    return db.select().from(groups).where(inArray(groups.id, [...ids]));
  }

  async createGroup(group: InsertGroup & { createdBy?: string }): Promise<Group> {
    const id = randomUUID();
    const [created] = await db.insert(groups).values({
      id,
      name: group.name,
      description: group.description || null,
      createdAt: new Date(),
      createdBy: group.createdBy || null,
    }).returning();
    return created;
  }

  async updateGroup(id: string, data: Partial<Group>): Promise<Group | undefined> {
    // Whitelist: id/createdAt/createdBy are not writable through updateGroup.
    const set = pickDefined(data, ["name", "description"] as const);
    if (Object.keys(set).length === 0) return this.getGroup(id);
    const [updated] = await db.update(groups).set(set).where(eq(groups.id, id)).returning();
    return updated || undefined;
  }

  async deleteGroup(id: string): Promise<boolean> {
    // Drop the user memberships and the group itself as one unit. Uses
    // returning().length (the dominant idiom here) rather than rowCount so the
    // result is portable across drivers.
    return db.transaction(async (tx) => {
      await tx.delete(userGroups).where(eq(userGroups.groupId, id));
      // PRD-54 BR-54-45: imported passages and batches keep no label pointing at a group that is
      // gone — in the analytics they move to «Без группы».
      await tx.update(scormAttempts).set({ groupId: null }).where(eq(scormAttempts.groupId, id));
      await tx.update(lmsImportBatches).set({ groupId: null }).where(eq(lmsImportBatches.groupId, id));
      const result = await tx.delete(groups).where(eq(groups.id, id)).returning();
      return result.length > 0;
    });
  }

  async getUserGroups(userId: string): Promise<Group[]> {
    const result = await db
      .select({ group: groups })
      .from(userGroups)
      .innerJoin(groups, eq(userGroups.groupId, groups.id))
      .where(eq(userGroups.userId, userId));
    return result.map(r => r.group);
  }

  /**
   * Whole group rows of many people at once, for the list of users.
   *
   * @param userIds people whose groups are asked for
   * @returns one row per membership
   */
  async getGroupsOfUsers(userIds: readonly string[]): Promise<Array<{ userId: string; group: Group }>> {
    if (userIds.length === 0) return [];
    return db
      .select({ userId: userGroups.userId, group: groups })
      .from(userGroups)
      .innerJoin(groups, eq(userGroups.groupId, groups.id))
      .where(inArray(userGroups.userId, [...userIds]));
  }

  /**
   * Groups of many people at once (PRD-56 FR-09): the table «Контроль прохождения по группам» puts
   * every assigned person into their groups, and a query per person would be a query per row.
   *
   * @param userIds people whose groups are asked for
   * @returns one row per membership; a person without groups gives none
   */
  async getGroupMemberships(
    userIds: readonly string[],
  ): Promise<Array<{ userId: string; groupId: string; groupName: string }>> {
    if (userIds.length === 0) return [];
    return db
      .select({ userId: userGroups.userId, groupId: groups.id, groupName: groups.name })
      .from(userGroups)
      .innerJoin(groups, eq(userGroups.groupId, groups.id))
      .where(inArray(userGroups.userId, [...userIds]));
  }

  /**
   * Add a user to a group unless they are already in it (PRD-54 BR-54-41).
   *
   * @returns `true` when the membership was created by this call — the import records it so that a
   *   rollback can take back exactly what it put in.
   */
  async ensureGroupMember(userId: string, groupId: string): Promise<boolean> {
    const inserted = await db
      .insert(userGroups)
      .values({ id: randomUUID(), userId, groupId })
      .onConflictDoNothing({ target: [userGroups.userId, userGroups.groupId] })
      .returning({ id: userGroups.id });
    return inserted.length > 0;
  }

  /**
   * Imported LMS passages labelled with each group and the batches they came from (PRD-54
   * BR-54-45) — the numbers the delete confirmation names.
   *
   * @param groupIds groups asked for
   * @returns group id -> its numbers; a group without imported passages is absent
   */
  async getGroupImportSummaries(
    groupIds: readonly string[],
  ): Promise<Map<string, { attempts: number; batches: number }>> {
    if (groupIds.length === 0) return new Map();
    const rows = await db
      .select({
        groupId: scormAttempts.groupId,
        attempts: sql<number>`count(*)`,
        batches: sql<number>`count(distinct ${scormAttempts.batchId})`,
      })
      .from(scormAttempts)
      .where(and(inArray(scormAttempts.groupId, [...groupIds]), eq(scormAttempts.origin, "import")))
      .groupBy(scormAttempts.groupId);
    return new Map(rows.map((row) => [
      row.groupId!, { attempts: Number(row.attempts), batches: Number(row.batches) },
    ]));
  }

  /**
   * The people of many groups in one query, as the list of groups shows them. An address is decrypted
   * once per person, however many groups they are in.
   *
   * @param groupIds groups asked for
   * @returns one row per membership; deleted people are left out, as in {@link getGroupUsers}
   */
  async getGroupMembers(groupIds: readonly string[]): Promise<GroupMember[]> {
    if (groupIds.length === 0) return [];
    const rows = await db
      .select({
        groupId: userGroups.groupId, id: users.id, email: users.email, name: users.name, isExternal: users.isExternal,
      })
      .from(userGroups)
      .innerJoin(users, eq(userGroups.userId, users.id))
      .where(and(inArray(userGroups.groupId, [...groupIds]), ne(users.status, "deleted")));
    const encrypted = [...new Set(rows.flatMap((row) => (row.email ? [row.email] : [])))];
    const plain = new Map(await Promise.all(encrypted.map(async (email) => [email, await decryptEmail(email)] as const)));
    return rows.map((row) => ({ ...row, email: row.email ? plain.get(row.email)! : null }));
  }

  async getGroupUsers(groupId: string): Promise<User[]> {
    const result = await db
      .select({ user: users })
      .from(userGroups)
      .innerJoin(users, eq(userGroups.userId, users.id))
      // The membership of a deleted user is kept as history, but the member is not listed.
      .where(and(eq(userGroups.groupId, groupId), ne(users.status, "deleted")));
    // PRD-54 BR-54-42: an imported external participant has no email — keep it `null`.
    return Promise.all(result.map(async r => ({
      ...r.user,
      email: r.user.email ? await decryptEmail(r.user.email) : null,
    })));
  }

  async addUserToGroup(userId: string, groupId: string): Promise<UserGroup> {
    const id = randomUUID();
    const [created] = await db.insert(userGroups).values({
      id,
      userId,
      groupId,
      addedAt: new Date(),
    }).returning();
    return created;
  }

  async removeUserFromGroup(userId: string, groupId: string): Promise<boolean> {
    const result = await db.delete(userGroups)
      .where(and(eq(userGroups.userId, userId), eq(userGroups.groupId, groupId)));
    return (result.rowCount ?? 0) > 0;
  }

  async setUserGroups(userId: string, groupIds: string[]): Promise<void> {
    // Replace the whole membership set atomically — a failed insert must not
    // leave the user with zero groups.
    await db.transaction(async (tx) => {
      await tx.delete(userGroups).where(eq(userGroups.userId, userId));
      if (groupIds.length > 0) {
        const values = groupIds.map((groupId) => ({
          id: randomUUID(),
          userId,
          groupId,
          addedAt: new Date(),
        }));
        await tx.insert(userGroups).values(values);
      }
    });
  }
}
