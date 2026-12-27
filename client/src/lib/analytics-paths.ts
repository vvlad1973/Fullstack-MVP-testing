/**
 * @module lib/analytics-paths
 *
 * Адреса уровней аналитики. Отдельно от `features/analytics/levels/analytics-routes`: маршрутизатор
 * знает адреса с первой загрузки, а сам раздел аналитики скачивается, когда его открыли (FIX-031).
 */

/** Общий уровень. */
export const ANALYTICS_ROUTE = "/author/analytics";
/** Уровень теста. */
export const ANALYTICS_TEST_ROUTE = "/author/analytics/tests/:testId";
/** Уровень вопроса в тесте. */
export const ANALYTICS_QUESTION_ROUTE = "/author/analytics/tests/:testId/questions/:questionId";
/** PRD-70 FR-40: уровень «вопрос банка» — вопрос по всем тестам читателя. */
export const ANALYTICS_BANK_QUESTION_ROUTE = "/author/analytics/questions/:questionId";
/**
 * Шаг П6 (П6-9): воспроизведение одного прогона вопроса-сценария — страница своей вкладки браузера, без оболочки
 * автора. Ключ прогона — `simTraceRunKey` сервера.
 */
export const ANALYTICS_RUN_ROUTE = "/author/analytics/tests/:testId/questions/:questionId/runs/:runKey";
/** Прежний адрес уровня теста — перенаправляется на новый, на него ведут закладки. */
export const LEGACY_TEST_ANALYTICS_ROUTE = "/author/tests/:testId/analytics";
