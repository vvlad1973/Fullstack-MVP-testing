/**
 * @module server/services/analytics/attempt-selection
 * @description PRD-66 FR-51, FR-54b: the order in which the page conditions and the attempt rule
 * are applied.
 *
 * Owner's decision of 2026-12-11 (Р3): first the conditions that name WHICH passages are looked
 * at (period, source, group, organisation, version, variant), then the choice of one attempt per
 * participant, and only then the conditions on the RESULT of the chosen attempt — the outcome
 * and «ошиблись на вопросе».
 *
 * The order is not a detail. Applied before the choice, «Не сдал» together with «первая попытка»
 * would pick the first attempt among the FAILED ones and show the second attempt of a person who
 * had passed at once.
 */
import type { AttemptPick } from "@shared/analytics/attempt-pick";

import { loadObservations, type ObservationFilter, type ObservationScope } from "./observations";
import { pickMatrixResponses } from "./psychometrics";
import { loadResponseMatrix, type ResponseMatrix } from "./response-matrix";

/**
 * The filter without the conditions on the result — the passages an attempt is chosen from.
 *
 * @param filter conditions of the page
 * @returns the same filter without the outcome and «ошиблись на вопросе»
 */
export function withoutResultConditions(filter: ObservationFilter): ObservationFilter {
  const { outcomes: _outcomes, wrongQuestionIds: _wrongQuestionIds, ...rest } = filter;
  return rest;
}

/**
 * Do the conditions on the result have to wait for the choice of the attempt?
 *
 * With every attempt kept the order changes nothing, and one query is enough.
 *
 * @param filter conditions of the page
 * @param attempts which attempt of a participant is kept
 */
export function resultConditionsWait(filter: ObservationFilter, attempts: AttemptPick): boolean {
  return attempts !== "all" && !!(filter.outcomes?.length || filter.wrongQuestionIds?.length);
}

/**
 * The response matrix of the selection with the attempt already chosen.
 *
 * @param filter conditions of the page
 * @param scope tests the reader may see
 * @param grade grading of a web answer
 * @param attempts which attempt of a participant is kept
 * @returns passages that satisfy every condition of the page, and the answers of those the
 *   attempt rule kept
 */
export async function loadPickedMatrix(
  filter: ObservationFilter,
  scope: ObservationScope,
  grade: Parameters<typeof loadResponseMatrix>[2],
  attempts: AttemptPick,
): Promise<ResponseMatrix> {
  if (!resultConditionsWait(filter, attempts)) {
    const matrix = await loadResponseMatrix(filter, scope, grade);
    return { observations: matrix.observations, responses: pickMatrixResponses(matrix, attempts) };
  }

  const [pool, { rows }] = await Promise.all([
    loadResponseMatrix(withoutResultConditions(filter), scope, grade),
    loadObservations({ ...filter, limit: undefined, offset: undefined }, scope),
  ]);
  const matching = new Set(rows.map(row => row.id));
  return {
    observations: pool.observations.filter(observation => matching.has(observation.id)),
    responses: pickMatrixResponses(pool, attempts).filter(response => matching.has(response.observationId)),
  };
}
