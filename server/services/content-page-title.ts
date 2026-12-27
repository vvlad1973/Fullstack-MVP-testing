/**
 * @module server/services/content-page-title
 * @description How the server names a page of a test: in the review comments and in the refusal to
 * publish a test with empty required fields.
 *
 * A page has no `title` column of its own — its text lives in the values of the variant's
 * placeholders. The rule is the one of the structure editor (`start-pages-section.tsx`): `title`,
 * then `heading`, then the name of the page kind. A second convention is not allowed: the page
 * would be called one thing in a message and another in the editor the message leads to.
 */

/** Names of the page kinds, used when the author gave the page no heading. */
const PAGE_KIND_LABEL: Record<string, string> = {
  start: "Стартовая",
  intro: "Вводная",
  info: "Информационная",
  summary: "Итоговая",
  results: "Итоги теста",
  review: "Обзор",
  "section-results": "Итоги раздела",
  router: "Выбор темы",
  questions: "Вопросы",
};

/**
 * The heading of a content page.
 *
 * @param page The page row, or the part of it the name is made of.
 * @returns The author's heading, or the name of the page kind.
 */
export function contentPageTitle(page: { valuesJson?: unknown; kind?: string }): string {
  const values = (page.valuesJson as { values?: Record<string, unknown> } | null | undefined)?.values ?? {};
  const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  return (
    text(values.title) ||
    text(values.heading) ||
    (page.kind ? PAGE_KIND_LABEL[page.kind] : undefined) ||
    "Страница"
  );
}
