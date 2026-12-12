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
  empty: '2026-12-12', // 2.1
  'empty-loaded': '2026-12-12', // 2.2
  'panels-hidden': '2026-10-19', // 3.1
  'pane-collapsed': '2026-12-12', // 3.2
  'tree-add': '2026-12-12', // 3.3
  'tree-menu': '2026-12-12', // 3.4
  'tree-drag': '2026-12-12', // 3.5
  'menu-file': '2026-12-12', // 3.6
  'menu-edit': '2026-12-12', // 3.7
  'menu-view': '2026-12-12', // 3.8
  'menu-insert': '2026-12-12', // 3.9
  'insert-place-scene': '2026-12-12', // 3.10
  'insert-place-stage': '2026-12-12', // 3.11
  'menu-scenario': '2026-12-12', // 3.12
  'checks': '2026-12-12', // 13.1
  'checks-clean': '2026-12-12', // 13.2
  'save-dirty': '2026-12-12', // 13.3
  'save-close': '2026-12-12', // 13.4
  'save-revert': '2026-12-12', // 13.5
  'restore': '2026-12-12', // 13.6
  'conflict': '2026-12-12', // 13.7
  'save-unpublished': '2026-12-12', // 13.8
});
