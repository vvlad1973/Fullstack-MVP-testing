/**
 * @module server/utils/group-by
 *
 * Splits the rows of one query between their owners: a list reads everything at once and then hands
 * each item its own rows.
 */

/**
 * @param rows rows of several owners
 * @param key the owner of a row
 * @returns owner -> its rows, in the order they were read
 */
export function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}
