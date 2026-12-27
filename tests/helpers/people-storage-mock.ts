/**
 * @module tests/helpers/people-storage-mock
 *
 * Reads of the lists of people and groups over many rows at once, answered from the per-person and
 * per-group getters a suite already mocks.
 */

/** The mocked getters the answers are derived from. */
interface PeopleSource {
  getUserRoles?: (userId: string) => Promise<any>;
  getUserGroups?: (userId: string) => Promise<any>;
  getGroupUsers?: (groupId: string) => Promise<any>;
}

/**
 * @param source the storage mock, read at call time
 */
export function peopleStorage(source: () => PeopleSource) {
  const each = async <T>(ids: readonly string[], read: (id: string) => Promise<T>) =>
    Promise.all(ids.map(async (id) => [id, await read(id)] as const));
  return {
    getUserRolesByUsers: async (ids: readonly string[]) =>
      new Map(await each(ids, async (id) => (await source().getUserRoles?.(id)) ?? [])),
    getGroupsOfUsers: async (ids: readonly string[]) =>
      (await each(ids, async (id) => (await source().getUserGroups?.(id)) ?? []))
        .flatMap(([userId, groups]) => groups.map((group: any) => ({ userId, group }))),
    getGroupMembers: async (ids: readonly string[]) =>
      (await each(ids, async (id) => (await source().getGroupUsers?.(id)) ?? []))
        .flatMap(([groupId, users]) => users.map((user: any) => ({ ...user, groupId }))),
    getGroupImportSummaries: async () => new Map<string, { attempts: number; batches: number }>(),
  };
}
