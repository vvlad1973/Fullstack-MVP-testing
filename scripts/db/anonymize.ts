/**
 * @module scripts/db/anonymize
 * @description Turns a copy of the production database into data without people: names, addresses,
 * passwords, personnel codes and org structure are replaced by numbered stand-ins, equal values by
 * equal ones, so lists, slices and statistics keep their shape.
 *
 * Accounts of `email.allowedRecipients` — the people who work with the stand — keep their name,
 * address and password. Answers, comments, scenario traces and `participant_key` are not touched.
 *
 * Everything happens in one transaction, and the result does not depend on how many times it ran:
 * the deploy repeats the step until it succeeds. The command line is `scripts/db/anonymize-clone`.
 */
import { randomBytes } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { orgValueKey, type OrgField } from "@shared/org-fields";
import { config } from "../../server/config";
import { db } from "../../server/db";
import { isAllowedRecipient } from "../../server/email";
import { createEmailCipher, encryptEmail, hashEmail, hashPassword, type EmailKeys } from "../../server/utils/crypto";

/** What to anonymise and what it must not be. */
export interface AnonymizeOptions {
  /** Name of the database to change; a connection to any other one is refused. */
  database: string;
  /** Name of the database it was copied from. */
  sourceDatabase: string;
  /** Keys the addresses are encrypted with now; the new ones are those of the config. */
  oldKeys: EmailKeys;
}

/** What was done, for the log of the deploy. */
export interface AnonymizeResult {
  /** Accounts replaced. */
  replaced: number;
  /** Accounts left as they were. */
  kept: number;
  /** Addresses neither key could read; their accounts are replaced like the others. */
  unreadable: number;
  /** Passages whose personal columns were rewritten. */
  passages: number;
}

/**
 * The rule of every column with personal data. The test compares it with the list of the user
 * deletion, so a new column of that kind cannot reach a stand unnoticed.
 */
export const ANONYMIZED_COLUMNS: Readonly<Record<string, "replace" | "keep">> = {
  "users.email": "replace",
  "users.email_hash": "replace",
  "users.password_hash": "replace",
  "users.name": "replace",
  "users.external_key": "replace",
  "users.lms_learner_id": "replace",
  // The term of an account says nothing about the person.
  "users.expires_at": "keep",
  "scorm_attempts.lms_user_id": "replace",
  "scorm_attempts.lms_user_name": "replace",
  "scorm_attempts.lms_user_email": "replace",
  "scorm_attempts.lms_user_org": "replace",
  "scorm_attempts.lms_user_unit": "replace",
  "scorm_attempts.lms_user_position": "replace",
};

/** Org-structure fields: the word of the stand-in, and the key of the values in saved conditions. */
const ORG: Record<OrgField, { word: string; conditions: string }> = {
  organization: { word: "Организация", conditions: "organizations" },
  unit: { word: "Подразделение", conditions: "units" },
  position: { word: "Должность", conditions: "positions" },
};
const ORG_KEYS = Object.keys(ORG) as OrgField[];

/** Rows sent to the database in one statement. */
const CHUNK = 1000;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface UserRow {
  id: string;
  email: string | null;
  email_hash: string | null;
  password_hash: string | null;
  name: string | null;
  status: string;
  external_key: string | null;
  lms_learner_id: string | null;
  organization: string | null;
  unit: string | null;
  position: string | null;
}

interface PassageRow {
  id: string;
  user_id: string | null;
  participant_key: string | null;
  lms_user_id: string | null;
  lms_user_name: string | null;
  lms_user_email: string | null;
  lms_user_org: string | null;
  lms_user_unit: string | null;
  lms_user_position: string | null;
}

interface ConditionsRow {
  id: string;
  conditions_json: Record<string, unknown>;
}

/** Whom a row speaks about on the stand. */
interface Persona {
  name: string;
  email: string;
}

async function rowsOf<T>(tx: Tx, query: SQL): Promise<T[]> {
  return ((await tx.execute(query)) as unknown as { rows: T[] }).rows;
}

const pad = (n: number): string => String(n).padStart(3, "0");
const persona = (n: number): Persona => ({ name: `Участник ${pad(n)}`, email: `user-${pad(n)}@example.invalid` });
const codeKey = (value: string | null): string | null => value?.trim().toLowerCase() || null;

/**
 * Number distinct values. The numeric order keeps «Организация 2» before «Организация 10», which is
 * what makes a second run give every value the number it already has.
 */
function numbered(groups: Array<Array<string | null>>): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const group of groups) {
    const keys = [...new Set(group.filter((k): k is string => k !== null))].filter((k) => !numbers.has(k));
    keys.sort((a, b) => a.localeCompare(b, "ru", { numeric: true }));
    for (const key of keys) numbers.set(key, numbers.size + 1);
  }
  return numbers;
}

/** The strings under one key of saved conditions. */
function conditionValues(row: ConditionsRow, key: string): string[] {
  const value = row.conditions_json?.[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Refuse anything but the copy, before a single row is read. */
async function assertClone(tx: Tx, { database, sourceDatabase }: AnonymizeOptions): Promise<void> {
  const [{ name }] = await rowsOf<{ name: string }>(tx, sql`SELECT current_database()::text AS name`);
  if (name !== database) throw new Error(`connected to "${name}", not to "${database}"`);
  if (name === sourceDatabase) throw new Error(`"${name}" is the source database, not a copy`);
  // Without a list everybody would be kept, and the run would pretend to have anonymised them.
  if (config.email.allowedRecipients === null) throw new Error("email.allowedRecipients is not a list");
}

/**
 * Anonymise the copy.
 *
 * @param options Which database, what it was copied from and the keys it is encrypted with.
 * @returns Counts for the log.
 * @throws When the database is not the named copy, no list of kept accounts is set, or the old keys
 *   read none of the addresses. Nothing is changed then.
 */
export async function anonymizeClone(options: AnonymizeOptions): Promise<AnonymizeResult> {
  const ciphers = [await createEmailCipher(options.oldKeys), await createEmailCipher(config.encryption)];
  // One password for all: nobody knows it, and hashing a separate one per account takes minutes.
  const noPassword = await hashPassword(randomBytes(32).toString("hex"));

  /** The address of a row under whichever key fits; the hash tells a real address from garbage. */
  const readEmail = (row: UserRow): string | null => {
    for (const cipher of ciphers) {
      try {
        const email = cipher.decrypt(row.email!);
        if (email && hashEmail(email) === row.email_hash) return email;
      } catch { /* encrypted with the other key */ }
    }
    return null;
  };

  return db.transaction(async (tx) => {
    await assertClone(tx, options);

    const people = await rowsOf<UserRow>(tx, sql`
      SELECT id, email, email_hash, password_hash, name, status, external_key, lms_learner_id,
             organization, unit, "position" FROM users ORDER BY created_at, id`);
    const passages = await rowsOf<PassageRow>(tx, sql`
      SELECT id, user_id, participant_key, lms_user_id, lms_user_name, lms_user_email, lms_user_org,
             lms_user_unit, lms_user_position FROM scorm_attempts ORDER BY started_at, id`);
    const slices = await rowsOf<ConditionsRow>(tx, sql`SELECT id, conditions_json FROM analytics_slices ORDER BY created_at, id`);
    const filters = await rowsOf<ConditionsRow>(tx, sql`SELECT id, conditions_json FROM saved_list_filters ORDER BY created_at, id`);

    // ─── Stand-ins ──────────────────────────────────────────────────────────
    const codes = numbered([[
      ...people.flatMap((u) => [codeKey(u.external_key), codeKey(u.lms_learner_id)]),
      ...passages.map((p) => codeKey(p.lms_user_id)),
    ]]);
    const code = (value: string | null) => {
      const key = codeKey(value);
      return key && `K-${pad(codes.get(key)!)}`;
    };
    const orgNumbers = {} as Record<OrgField, Map<string, number>>;
    for (const field of ORG_KEYS) {
      const column = { organization: "lms_user_org", unit: "lms_user_unit", position: "lms_user_position" }[field] as keyof PassageRow;
      orgNumbers[field] = numbered([
        [...people.map((u) => orgValueKey(u[field])), ...passages.map((p) => orgValueKey(p[column]))],
        // A saved condition may name a unit nobody belongs to any more.
        [...slices, ...filters].flatMap((row) => conditionValues(row, ORG[field].conditions).map(orgValueKey)),
      ]);
    }
    const org = (field: OrgField, value: string | null) => {
      const key = orgValueKey(value);
      return key && `${ORG[field].word} ${orgNumbers[field].get(key)}`;
    };

    // ─── Accounts ───────────────────────────────────────────────────────────
    const personaOf = new Map<string, Persona>();
    const byEmailHash = new Map<string, string>();
    const byLearnerId = new Map<string, string>();
    const result: AnonymizeResult = { replaced: 0, kept: 0, unreadable: 0, passages: 0 };
    let readable = 0;
    const accounts = [];
    for (const [index, u] of people.entries()) {
      const email = u.email === null ? null : readEmail(u);
      if (email) readable++;
      else if (u.email !== null) result.unreadable++;
      const kept = email !== null && isAllowedRecipient(email);
      const own = kept ? { name: u.name ?? email, email } : persona(index + 1);
      personaOf.set(u.id, own);
      if (u.email_hash) byEmailHash.set(u.email_hash, u.id);
      const learner = codeKey(u.lms_learner_id);
      if (learner) byLearnerId.set(learner, u.id);

      // What the account never had does not appear: an external participant has no password.
      const hasEmail = u.email !== null;
      const replaceName = !kept && u.name !== null && u.status !== "deleted";
      accounts.push({
        id: u.id,
        email: hasEmail ? await encryptEmail(own.email) : null,
        email_hash: hasEmail ? hashEmail(own.email) : null,
        password_hash: u.password_hash === null || kept ? u.password_hash : noPassword,
        name: replaceName ? own.name : u.name,
        external_key: code(u.external_key),
        lms_learner_id: code(u.lms_learner_id),
        organization: org("organization", u.organization),
        unit: org("unit", u.unit),
        position: org("position", u.position),
      });
      if (kept) result.kept++;
      else result.replaced++;
    }
    if (result.unreadable > 0 && readable === 0) throw new Error("the old encryption keys read none of the addresses");

    // Both columns are unique: a stand-in may be held by a row that is only about to change.
    await tx.execute(sql`UPDATE users SET email_hash = NULL, external_key = NULL`);
    for (let i = 0; i < accounts.length; i += CHUNK) {
      await tx.execute(sql`
        UPDATE users AS u SET email = r.email, email_hash = r.email_hash, password_hash = r.password_hash,
          name = r.name, external_key = r.external_key, lms_learner_id = r.lms_learner_id,
          organization = r.organization, unit = r.unit, "position" = r."position"
        FROM jsonb_to_recordset(${JSON.stringify(accounts.slice(i, i + CHUNK))}::jsonb) AS r(id text, email text,
          email_hash text, password_hash text, name text, external_key text, lms_learner_id text,
          organization text, unit text, "position" text)
        WHERE u.id = r.id`);
    }

    // ─── Passages ───────────────────────────────────────────────────────────
    const strangers = new Map<string, Persona>();
    /** The person of a passage: the account it is linked to or names, otherwise one of their own. */
    const personaOfPassage = (p: PassageRow): Persona => {
      const account = p.user_id
        ?? (p.lms_user_email && byEmailHash.get(hashEmail(p.lms_user_email)))
        ?? byLearnerId.get(codeKey(p.lms_user_id) ?? "");
      const known = account ? personaOf.get(account) : undefined;
      if (known) return known;
      const key = p.participant_key ?? codeKey(p.lms_user_id) ?? codeKey(p.lms_user_email) ?? codeKey(p.lms_user_name) ?? p.id;
      let own = strangers.get(key);
      if (!own) strangers.set(key, own = persona(people.length + strangers.size + 1));
      return own;
    };
    const rewritten = passages
      .filter((p) => p.lms_user_id ?? p.lms_user_name ?? p.lms_user_email ?? p.lms_user_org ?? p.lms_user_unit ?? p.lms_user_position)
      .map((p) => {
        const own = personaOfPassage(p);
        return {
          id: p.id,
          lms_user_id: code(p.lms_user_id),
          lms_user_name: p.lms_user_name === null ? null : own.name,
          lms_user_email: p.lms_user_email === null ? null : own.email,
          lms_user_org: org("organization", p.lms_user_org),
          lms_user_unit: org("unit", p.lms_user_unit),
          lms_user_position: org("position", p.lms_user_position),
        };
      });
    result.passages = rewritten.length;
    for (let i = 0; i < rewritten.length; i += CHUNK) {
      await tx.execute(sql`
        UPDATE scorm_attempts AS a SET lms_user_id = r.lms_user_id, lms_user_name = r.lms_user_name,
          lms_user_email = r.lms_user_email, lms_user_org = r.lms_user_org, lms_user_unit = r.lms_user_unit,
          lms_user_position = r.lms_user_position
        FROM jsonb_to_recordset(${JSON.stringify(rewritten.slice(i, i + CHUNK))}::jsonb) AS r(id text, lms_user_id text,
          lms_user_name text, lms_user_email text, lms_user_org text, lms_user_unit text, lms_user_position text)
        WHERE a.id = r.id`);
    }

    // ─── Saved conditions name the same units ───────────────────────────────
    for (const [table, rows] of [["analytics_slices", slices], ["saved_list_filters", filters]] as const) {
      for (const row of rows) {
        const conditions = { ...row.conditions_json };
        for (const field of ORG_KEYS) {
          const key = ORG[field].conditions;
          if (conditionValues(row, key).length > 0) conditions[key] = conditionValues(row, key).map((v) => org(field, v) ?? v);
        }
        if (JSON.stringify(conditions) === JSON.stringify(row.conditions_json)) continue;
        await tx.execute(sql`UPDATE ${sql.identifier(table)} SET conditions_json = ${JSON.stringify(conditions)}::jsonb WHERE id = ${row.id}`);
      }
    }

    // ─── Uploads, links, secrets ────────────────────────────────────────────
    await tx.execute(sql`
      UPDATE lms_import_batches AS b SET file_name = 'Выгрузка ' || n.number || '.xlsx', warnings_json = NULL
      FROM (SELECT id, row_number() OVER (ORDER BY imported_at, id) AS number FROM lms_import_batches) AS n
      WHERE n.id = b.id`);
    await tx.execute(sql`DELETE FROM assignment_access_tokens`);
    await tx.execute(sql`DELETE FROM password_reset_tokens`);
    for (const { id } of await rowsOf<{ id: string }>(tx, sql`SELECT id FROM scorm_packages`)) {
      await tx.execute(sql`UPDATE scorm_packages SET secret_key = ${randomBytes(32).toString("hex")} WHERE id = ${id}`);
    }
    return result;
  });
}
