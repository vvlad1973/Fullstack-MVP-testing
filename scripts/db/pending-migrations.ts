/**
 * @module scripts/db/pending-migrations
 *
 * Which migrations of this code a database or another version does not have, and whether the code
 * without them can keep working. Reads only the files under `drizzle/`, never a database.
 *
 * Three callers ask three questions:
 * - the start of the dev server ({@link module:scripts/db/check-migrations}) — what is not applied
 *   to the dev database, matched by hash or by time;
 * - the deploy (`migrate.cjs --pending-after`) — what the migrator is about to apply, so that the
 *   database is copied first;
 * - the return to a previous version (`migrate.cjs --compare`) — what that version does not know.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** One journal entry as drizzle-kit writes it. */
interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

/** A migration that is missing somewhere. */
export interface PendingMigration {
  tag: string;
  /** Code that does not know this migration stops working on the new schema. */
  destructive: boolean;
  /** The operations that make it so. */
  reasons: string[];
}

/**
 * Operations after which older code breaks: a column disappears, changes its name or type, or
 * becomes required. Deliberately coarse: a mistake has to lead to asking a person.
 */
const DESTRUCTIVE = [
  { re: /\bDROP\s+TABLE\b/i, what: "DROP TABLE" },
  { re: /\bDROP\s+COLUMN\b/i, what: "DROP COLUMN" },
  { re: /\bRENAME\s+(COLUMN|TO)\b/i, what: "RENAME" },
  { re: /\bALTER\s+COLUMN\b[\s\S]{0,80}?\bTYPE\b/i, what: "ALTER COLUMN TYPE" },
  { re: /\bDROP\s+(CONSTRAINT|INDEX)\b/i, what: "DROP CONSTRAINT/INDEX" },
  { re: /\bTRUNCATE\b/i, what: "TRUNCATE" },
  { re: /\bSET\s+NOT\s+NULL\b/i, what: "SET NOT NULL" },
  // Older code inserts rows without the column it has never heard of.
  { re: /\bADD\s+COLUMN\b(?![^;]*\bDEFAULT\b)[^;]*\bNOT\s+NULL\b/i, what: "ADD NOT NULL COLUMN" },
];

/** Classify the text of one migration. */
export function classifyMigration(sqlText: string): { destructive: boolean; reasons: string[] } {
  const reasons = DESTRUCTIVE.filter((rule) => rule.re.test(sqlText)).map((rule) => rule.what);
  return { destructive: reasons.length > 0, reasons };
}

/** Parse the text of a journal; anything that is not one is an error. */
function parseJournal(text: string): JournalEntry[] {
  const journal = JSON.parse(text) as { entries?: unknown };
  if (!Array.isArray(journal.entries)) throw new Error("not a migration journal: no entries");
  return journal.entries as JournalEntry[];
}

/** The journal of this code; empty when the repository has none. */
function ownJournal(root: string): JournalEntry[] {
  const file = path.join(root, "drizzle", "meta", "_journal.json");
  return existsSync(file) ? parseJournal(readFileSync(file, "utf8")) : [];
}

/** Text of a migration, `null` when the file is missing. */
function readMigration(root: string, tag: string): string | null {
  const file = path.join(root, "drizzle", `${tag}.sql`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** Describe journal entries; one without a file is taken for an irreversible one. */
function describeEntries(entries: JournalEntry[], root: string): PendingMigration[] {
  return entries.map(({ tag }) => {
    const text = readMigration(root, tag);
    return text === null ? { tag, destructive: true, reasons: ["no SQL file"] } : { tag, ...classifyMigration(text) };
  });
}

/**
 * Migrations not yet applied to a database, matched by hash or by time.
 *
 * @param appliedHashes Hashes in the ledger of the database.
 * @param root Root of the repository, the one that holds `drizzle`.
 * @param appliedWhens `created_at` of the ledger rows: a match with `when` means the migration was
 *   applied even if its text was edited afterwards.
 */
export function pendingFromJournal(
  appliedHashes: Set<string>,
  root = process.cwd(),
  appliedWhens: ReadonlySet<number> = new Set(),
): PendingMigration[] {
  const out: PendingMigration[] = [];
  for (const entry of ownJournal(root)) {
    if (appliedWhens.has(entry.when)) continue;
    const text = readMigration(root, entry.tag);
    if (text === null) continue;
    if (appliedHashes.has(createHash("sha256").update(text).digest("hex"))) continue;
    out.push({ tag: entry.tag, ...classifyMigration(text) });
  }
  return out;
}

/**
 * Migrations of this code that another version does not have.
 *
 * @param otherJournal Text of `drizzle/meta/_journal.json` of that version.
 * @param root Root of this code.
 * @throws When the text is not a journal: «nothing is missing» would be a dangerous answer.
 */
export function migrationsMissingFrom(otherJournal: string, root = process.cwd()): PendingMigration[] {
  const known = new Set(parseJournal(otherJournal).map((entry) => entry.tag));
  return describeEntries(ownJournal(root).filter((entry) => !known.has(entry.tag)), root);
}

/**
 * Migrations the migrator will apply: it compares the time of the last applied one.
 *
 * @param lastApplied `MAX(created_at)` of the ledger, 0 for a database without one.
 * @param root Root of this code.
 */
export function migrationsAfter(lastApplied: number, root = process.cwd()): PendingMigration[] {
  return describeEntries(ownJournal(root).filter((entry) => entry.when > lastApplied), root);
}

/** The list as the deploy scripts read it: `additive|destructive`, name and reasons, tab-separated. */
export function formatMigrations(list: readonly PendingMigration[]): string {
  return list.map((m) => `${m.destructive ? "destructive" : "additive"}\t${m.tag}\t${m.reasons.join(", ")}\n`).join("");
}
