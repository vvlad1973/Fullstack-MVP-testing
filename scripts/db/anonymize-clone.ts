/**
 * @module scripts/db/anonymize-clone
 * @description Command line of `scripts/db/anonymize`: anonymises a stand's copy of the production
 * database. `scripts/deploy/deploy.sh` runs it after cloning and migrating, before the application
 * starts, and does not start the application when it fails.
 *
 * Usage (inside the image; the new keys and the database come from the instance's `.env`):
 *   OLD_ENCRYPTION_PASSWORD=... OLD_ENCRYPTION_SALT=... \
 *     node dist/anonymize-clone.cjs --database <name> --source-database <name>
 */
import { closeDatabaseConnection } from "../../server/db";
import { initConfig } from "../../server/config";
import { loadEnv } from "../../server/config-loader.mjs";
import { anonymizeClone } from "./anonymize";
import { describeError } from "./db-error";

/** The value of a required option. */
function option(name: string): string {
  const at = process.argv.indexOf(name);
  const value = at < 0 ? undefined : process.argv[at + 1];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** The value of a required environment variable. */
function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** CLI entry: same shape as the other deploy-time scripts. */
async function main(): Promise<void> {
  const options = {
    database: option("--database"),
    sourceDatabase: option("--source-database"),
    oldKeys: { password: env("OLD_ENCRYPTION_PASSWORD"), salt: env("OLD_ENCRYPTION_SALT") },
  };
  loadEnv();
  await initConfig();
  const done = await anonymizeClone(options);
  console.log(
    `[anonymize-clone] accounts replaced: ${done.replaced}, kept: ${done.kept}, ` +
    `addresses unreadable: ${done.unreadable}; passages: ${done.passages}`,
  );
  await closeDatabaseConnection();
}

// Run on import, like `migrate`: the file is only ever started, never imported.
main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error("[anonymize-clone] failed, nothing was changed:", describeError(error));
    process.exit(1);
  });
