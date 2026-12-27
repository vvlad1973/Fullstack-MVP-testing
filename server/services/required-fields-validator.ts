/**
 * @module server/services/required-fields-validator
 * @description Required fields of the pages of a test (PRD-1 §4.3.6): a page variant of the design
 * template may declare a placeholder `required`, and a test with such a field left empty must not
 * be published.
 *
 * The rule belongs to the PUBLICATION, not to saving: a draft is allowed to be unfinished, and a
 * test that is already published stays editable and republishable — people are taking it, and a
 * refusal would only keep the fix away from them. {@link assessRequiredFields} is asked by the one
 * operation that publishes (`server/services/test-publish`).
 *
 * Empty means: `undefined` / `null`, a blank string, an empty array. Everything else, `false` and
 * `0` included, is filled.
 */
import { inArray } from "drizzle-orm";
import { templates } from "@shared/schema";
import { DEFAULT_TEMPLATE_ID, extractTemplateId } from "@shared/content-pages/lifecycle";
import { db } from "../db";
import { contentPageTitle } from "./content-page-title";
import type { TestSnapshotContent } from "./test-snapshot";

/** A page variant of the template, reduced to what the check reads. */
interface VariantShape {
  key: string;
  placeholders?: Array<{ key: string; label?: string; required?: boolean }>;
}

/** A page of the test, reduced to what the check reads. */
interface PageShape {
  id: string;
  kind?: string;
  templateKey: string | null;
  valuesJson: unknown;
}

/** A page with required fields left empty. */
export interface RequiredFieldsViolation {
  pageId: string;
  /** The heading of the page as the editor shows it. */
  pageTitle: string;
  templateKey: string;
  /** The empty fields; `label` is the template's name of the field, its key when it has none. */
  missingFields: Array<{ key: string; label: string }>;
}

/** Whether a stored value counts as filled. */
function isFilled(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * The pages that leave a required field empty.
 *
 * A page whose variant the template no longer has is skipped: there is nothing to check it
 * against, and the editor already asks the author to map it.
 *
 * @param variants Page variants of the template.
 * @param pages Pages of the test.
 * @returns One entry per page with empty required fields.
 */
export function requiredFieldViolations(
  variants: readonly VariantShape[],
  pages: readonly PageShape[],
): RequiredFieldsViolation[] {
  const variantByKey = new Map(variants.map((v) => [v.key, v]));
  const violations: RequiredFieldsViolation[] = [];
  for (const page of pages) {
    if (!page.templateKey) continue;
    const values = (page.valuesJson as { values?: Record<string, unknown> } | null)?.values ?? {};
    const missingFields = (variantByKey.get(page.templateKey)?.placeholders ?? [])
      .filter((ph) => ph.required && !isFilled(values[ph.key]))
      .map((ph) => ({ key: ph.key, label: ph.label || ph.key }));
    if (missingFields.length === 0) continue;
    violations.push({ pageId: page.id, pageTitle: contentPageTitle(page), templateKey: page.templateKey, missingFields });
  }
  return violations;
}

/**
 * What stops a test from being published for the lack of required texts.
 *
 * The template is the one chosen in the design of the test, the built-in one when it is gone —
 * the same fallback the delivery uses. Without any template there is nothing to require.
 *
 * @param content The version being published: its pages and the test with its design settings.
 * @returns The pages with empty required fields; empty — nothing stops the publication.
 */
export async function assessRequiredFields(
  { test, contentPages: pages }: Pick<TestSnapshotContent, "test" | "contentPages">,
): Promise<RequiredFieldsViolation[]> {
  if (pages.length === 0) return [];

  const templateId = extractTemplateId(test.designSettingsJson);
  const rows = await db
    .select({ id: templates.id, manifest: templates.manifest })
    .from(templates)
    .where(inArray(templates.id, [templateId, DEFAULT_TEMPLATE_ID]));
  const template = rows.find((row) => row.id === templateId) ?? rows.find((row) => row.id === DEFAULT_TEMPLATE_ID);
  const variants = (template?.manifest as { contentTemplates?: VariantShape[] } | undefined)?.contentTemplates ?? [];
  return requiredFieldViolations(variants, pages);
}
