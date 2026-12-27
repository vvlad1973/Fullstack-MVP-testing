/**
 * @module tests/it/media-fixture
 *
 * A test with a file in every place that can hold one, for the suites that ask whether the media index
 * (`media_usages`) follows the content.
 */
import { contentPages, mediaAssets, mediaUsages, questions, resultVariables, scales, tests, topics } from "@shared/schema";
import type { Harness } from "./db-harness";

/** Seven files, one per place of a test that can hold one. */
export const MEDIA = Object.fromEntries(
  ["question", "page", "design", "test", "topic", "scale", "variable"].map((name, i) => [
    name, `99999999-9999-4999-8999-99999999999${i}`,
  ]),
) as Record<"question" | "page" | "design" | "test" | "topic" | "scale" | "variable", string>;
const mediaAt = (id: string) => `/api/media/${id}`;

export async function seedMedia(db: Harness["db"]): Promise<void> {
  await db.insert(mediaAssets).values(Object.entries(MEDIA).map(([name, id]) => ({
    id, checksum: name, storageKey: `${name}.png`, mimeType: "image/png", byteSize: 1, kind: "image", originalName: `${name}.png`,
  })) as never);
}

/** Puts one file into every place the media index knows; the database holds one test. */
export async function attachMedia(db: Harness["db"]): Promise<void> {
  await db.update(questions).set({ mediaUrl: mediaAt(MEDIA.question) });
  await db.update(contentPages).set({ valuesJson: { values: { hero: mediaAt(MEDIA.page) } } });
  await db.update(tests).set({
    designSettingsJson: { background: mediaAt(MEDIA.design) }, feedbackJson: { assets: [{ url: mediaAt(MEDIA.test) }] } as never,
  });
  await db.update(topics).set({ feedbackJson: { assets: [{ url: mediaAt(MEDIA.topic) }] } as never });
  await db.update(scales).set({ configJson: { feedback: { url: mediaAt(MEDIA.scale) } } });
  await db.update(resultVariables).set({ configJson: { outcomes: [{ code: "vdo", url: mediaAt(MEDIA.variable) }] } });
}

/** Every row of the index, in a comparable order. */
export async function usageRows(db: Harness["db"]): Promise<string[]> {
  return (await db.select().from(mediaUsages)).map((u) => `${u.entityType} ${u.entityId} ${u.assetId} ${u.field}`).sort();
}
