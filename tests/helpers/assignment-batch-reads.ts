/**
 * @module tests/helpers/assignment-batch-reads
 * @description The list of assignments reads people, groups and links in one query each. Suites that
 * describe their fixtures through the one-by-one reads (`getUser`, `getGroup`, …) keep doing so: the
 * batch reads of the storage mock are answered from them here.
 */
import { vi, type Mock } from "vitest";

/** The part of a storage mock this helper touches. */
type StorageMock = Record<string, Mock>;

/** Batch reads and writes of the assignment routes, to be spread into a hoisted storage mock. */
const BATCH_METHODS = [
  "getUsersByIds", "getGroupsByIds", "getGroupMembers", "getAssignmentAccessTokensByAssignments",
  "getGroupMemberships", "setAssignmentLinkDelivery",
] as const;

/**
 * Answer the batch reads of a storage mock from its one-by-one reads. Call after the mock was reset.
 *
 * @param storage The storage mock of the suite; missing methods are added.
 */
export function wireBatchReads(storage: StorageMock): void {
  // A suite may answer some of them with plain functions; here they all follow the one-by-one reads.
  for (const name of BATCH_METHODS) if (!vi.isMockFunction(storage[name])) storage[name] = vi.fn();
  const each = async (ids: string[], read: Mock) => Promise.all(ids.map((id) => read(id)));
  storage.getUsersByIds.mockImplementation(async (ids: string[]) => (await each(ids, storage.getUser)).filter(Boolean));
  storage.getGroupsByIds.mockImplementation(async (ids: string[]) => (await each(ids, storage.getGroup)).filter(Boolean));
  storage.getGroupMembers.mockImplementation(async (ids: string[]) =>
    (await each(ids, storage.getGroupUsers)).flatMap((members, i) =>
      ((members as object[] | undefined) ?? []).map((member) => ({ ...member, groupId: ids[i] }))));
  storage.getAssignmentAccessTokensByAssignments.mockImplementation(async (ids: string[]) =>
    (await each(ids, storage.getAssignmentAccessTokensByAssignment)).flatMap((tokens, i) =>
      ((tokens as object[] | undefined) ?? []).map((token) => ({ ...token, assignmentId: ids[i] }))));
  storage.getGroupMemberships.mockResolvedValue([]);
  storage.setAssignmentLinkDelivery.mockResolvedValue(undefined);
}
