/**
 * @module tests/helpers/publication-storage-mock
 *
 * Storage reads behind `publicationStates`, answered from the getters a suite already mocks: the latest
 * version from `getLatestSnapshot`, pools from `getQuestionsByTopic`. The version has no digest, so the
 * state is judged the way it is for versions published before digests existed.
 */

/** The mocked getters the answers are derived from. */
interface PublicationSource {
  getLatestSnapshot: (testId: string) => Promise<any>;
  getQuestionsByTopic: (topicId: string) => Promise<any>;
}

/**
 * @param source the storage mock, read at call time
 */
export function publicationStorage(source: () => PublicationSource) {
  let latest: any[] = [];
  return {
    getLatestSnapshotDigests: async (testIds: string[]) => {
      latest = [];
      for (const testId of testIds) {
        const snapshot = await source().getLatestSnapshot(testId);
        if (snapshot) latest.push({ ...snapshot, testId });
      }
      return latest.map(({ id, testId }) => ({ id, testId, digest: null }));
    },
    getSnapshot: async (id: string) => latest.find((snapshot) => snapshot.id === id),
    saveSnapshotDigest: async () => undefined,
    getPublishableParts: async () => ({
      contentPages: [], scales: [], measurements: [], resultVariables: [], excludedQuestions: [],
    }),
    getPoolHashes: async (topicIds: string[]) =>
      (await Promise.all(topicIds.map(async (topicId) =>
        ((await source().getQuestionsByTopic(topicId)) ?? []).map((q: any) => ({ ...q, topicId }))))).flat(),
  };
}

/** The per-test getters a suite of the tests list mocks. */
interface ListSource {
  getTestSections: (testId: string) => Promise<any>;
  getTestQuestionScoring?: (testId: string) => Promise<any>;
  getAdaptiveTopicSettingsByTest?: (testId: string) => Promise<any>;
  getAdaptiveLevelsByTest?: (testId: string) => Promise<any>;
  getAdaptiveLevelLinks?: (levelId: string) => Promise<any>;
}

/**
 * Reads of the tests list over many tests at once, answered from the per-test getters.
 *
 * @param source the storage mock, read at call time
 */
export function testsListStorage(source: () => ListSource) {
  const each = async (ids: string[], read: ((id: string) => Promise<any>) | undefined, owner: "testId" | "levelId") =>
    (await Promise.all(ids.map(async (id) =>
      ((await read?.(id)) ?? []).map((row: any) => ({ ...row, [owner]: id }))))).flat();
  return {
    getTestSectionsByTests: (ids: string[]) => each(ids, source().getTestSections, "testId"),
    getTestQuestionScoringByTests: (ids: string[]) => each(ids, source().getTestQuestionScoring, "testId"),
    getAdaptiveSetupByTests: async (ids: string[]) => {
      const levels = await each(ids, source().getAdaptiveLevelsByTest, "testId");
      return {
        topicSettings: await each(ids, source().getAdaptiveTopicSettingsByTest, "testId"),
        levels,
        links: await each(levels.map((level) => level.id), source().getAdaptiveLevelLinks, "levelId"),
      };
    },
  };
}
