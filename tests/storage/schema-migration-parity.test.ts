// @vitest-environment node
/**
 * @module tests/storage/schema-migration-parity.test
 *
 * @description Guards the drizzle model (`shared/schema.ts`) against the versioned
 * migrations (`drizzle/`), which are what a deploy and the pglite harness apply.
 *
 * A column added to the model without a migration compiles, and then an unrelated DAL
 * test dies deep inside drizzle with `column "..." does not exist`. This test names the
 * column instead. Tables, columns, nullability and index names must match; an object
 * that only the migrations can express is listed in {@link MIGRATION_ONLY_INDEXES}
 * with the reason. Types and defaults are not compared.
 *
 * It lives under `tests/`, not `tests/it/`, on purpose: the main suite also runs DAL
 * tests over the harness, so the drift breaks it and has to be explained there.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schema from "@shared/schema";
import { createHarness, type Harness } from "../it/db-harness";

/** Indexes the drizzle model cannot declare, with the reason. */
const MIGRATION_ONLY_INDEXES: Record<string, string> = {
  users_external_key_idx: "0029: unique over lower(external_key), drizzle-kit does not generate expression indexes",
};

/** `table.column` -> NOT NULL. */
type Columns = Record<string, boolean>;

let harness: Harness;
let live: { columns: Columns; indexes: string[] };

/** What `shared/schema.ts` declares. */
function declared(): { columns: Columns; indexes: string[] } {
  const columns: Columns = {};
  const indexes: string[] = [];
  for (const value of Object.values(schema)) {
    if (!is(value as never, PgTable)) continue;
    const cfg = getTableConfig(value as never);
    for (const c of cfg.columns) columns[`${cfg.name}.${c.name}`] = c.notNull;
    for (const i of cfg.indexes) indexes.push(i.config.name ?? `${cfg.name}: unnamed index`);
  }
  return { columns, indexes: indexes.sort() };
}

beforeAll(async () => {
  harness = await createHarness();
  const cols = await harness.client.query<{ name: string; not_null: boolean }>(
    `SELECT table_name || '.' || column_name AS name, is_nullable = 'NO' AS not_null
       FROM information_schema.columns WHERE table_schema = 'public'`,
  );
  // An index that backs a primary key or a unique CONSTRAINT is not an index of the model.
  const idx = await harness.client.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u'))`,
  );
  live = {
    columns: Object.fromEntries(cols.rows.map((r) => [r.name, r.not_null])),
    indexes: idx.rows.map((r) => r.name).sort(),
  };
});

afterAll(async () => {
  await harness?.close();
});

describe("shared/schema.ts and the migrations describe one database", () => {
  it("has the same tables, columns and nullability", () => {
    expect(live.columns).toEqual(declared().columns);
  });

  it("has the same indexes, apart from the listed migration-only ones", () => {
    const expected = [...declared().indexes, ...Object.keys(MIGRATION_ONLY_INDEXES)].sort();
    expect(live.indexes).toEqual(expected);
  });
});
