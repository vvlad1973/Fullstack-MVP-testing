/**
 * @module shared/analytics/restored-notes
 *
 * What of the details of a web attempt was not kept from the time it was taken. The same sentences
 * stand in the window «Детали попытки» and in its Excel book: whoever is sent the book has not seen
 * the window.
 */

/** The marks the details of an attempt carry; an LMS passage has none. */
export interface RestoredMarks {
  /** Where the questions come from: the version the learner took, or the test as it is now. */
  contentSource?: "version" | "current";
  /** Some points were worked out when the details were opened, as they had not been stored. */
  answersRecomputed?: boolean;
}

/**
 * The reservations a reader of the details must know about.
 *
 * @param marks The details of the attempt.
 * @returns One sentence per reservation; empty when everything was kept.
 */
export function restoredNotes({ contentSource, answersRecomputed }: RestoredMarks): string[] {
  const notes: string[] = [];
  if (contentSource === "current") {
    notes.push("Версия теста не сохранилась. Вопросы и варианты показаны такими, какие они сейчас.");
  }
  if (answersRecomputed) {
    notes.push("Баллы за ответы рассчитаны сейчас: при прохождении они не сохранялись.");
  }
  return notes;
}
