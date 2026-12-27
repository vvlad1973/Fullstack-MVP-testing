/**
 * @module tests/it/db-harness
 * @description In-process Postgres (pglite) harness for integration tests that
 * exercise the REAL DAL and SQL — transactions, FK cascades, predicate
 * correctness and round-trips — which the mock-based unit suite cannot cover.
 *
 * The schema is built the way a deploy builds it: the versioned migrations under
 * `drizzle/`, applied in journal order by the same drizzle-orm migrator that
 * `scripts/db/migrate.ts` runs. That includes what the drizzle model cannot
 * express (the expression index of 0029, the role check of 0005), so a constraint
 * the production database enforces is enforced here too. Nothing has to be
 * regenerated: a new column needs its migration, and without one the parity test
 * (`tests/storage/schema-migration-parity.test.ts`) names it.
 *
 * Rows written by data migrations are cleared, so every test starts empty.
 *
 * Fidelity caveat: pglite does NOT populate `result.rowCount` for a DELETE/UPDATE
 * without RETURNING (node-postgres does). Assert on observable side effects, or
 * test DAL methods that use `.returning().length`; a few storage methods still
 * read `.rowCount` and will read 0 here.
 */
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@shared/schema";

// vitest always runs from the project root (import.meta.url is not a file URL under
// the vite transform).
const MIGRATIONS_FOLDER = join(process.cwd(), "drizzle");

function makeDb(client: PGlite) {
  return drizzle(client, { schema });
}

/** A drizzle instance backed by the in-process pglite database. */
export type TestDb = ReturnType<typeof makeDb>;

export interface Harness {
  db: TestDb;
  client: PGlite;
  /** Truncate every table — fast, isolated reset between test cases. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Spin up a fresh in-memory Postgres, apply the migrations and return a
 * drizzle instance over it. One harness per test file (`beforeAll`), reset per
 * case (`beforeEach`).
 */
export async function createHarness(): Promise<Harness> {
  const client = new PGlite();
  const db = makeDb(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

  const { rows } = await client.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  const tableList = rows.map((r) => `"${r.tablename}"`).join(", ");

  return {
    db,
    client,
    async reset() {
      if (tableList) {
        await client.exec(`TRUNCATE ${tableList} RESTART IDENTITY CASCADE;`);
      }
    },
    async close() {
      await client.close();
    },
  };
}
