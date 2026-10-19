/**
 * @module gen-simed/acceptance
 * @description Acceptance status of the wireframe states, the single source for the navigation of the sketch: a state
 * listed here is accepted by the owner, every other state is still in review. The generator stops when an id is unknown.
 * To accept a state add it with the date of the acceptance; to return it to review remove the line.
 */

/**
 * Accepted states: state id to the date of the owner's acceptance (the verb «принять» of review-2026-10-18.md).
 * @type {Readonly<Record<string, string>>}
 */
export const ACCEPTED = Object.freeze({
  empty: '2026-10-18', // 2.1
  'empty-loaded': '2026-10-19', // 2.2
  'panels-hidden': '2026-10-19', // 3.1
});
