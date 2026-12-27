/**
 * @module pages/learner/screen-templates
 *
 * The design-template layouts of the learner's screens, asked for in one request (FIX-032).
 */
import type { StartFact } from "@shared/template/start-facts";
import type { ContentScreenTemplate } from "./template-content-screen";

/** The template of one screen, as the server resolved it for this test. */
export interface LearnerScreenTemplate extends ContentScreenTemplate {
  css: string;
  theme?: { background: string; foreground: string };
  /** The start facts the author switched off on the start page. */
  hiddenFacts?: StartFact[];
  /** The template's layouts of the scenario player's panel and windows, the labels. */
  sim?: { panel?: string; dialog?: string; labels?: Record<string, string> };
}

/**
 * Ask for the templates of several screens.
 *
 * @param testId the test
 * @param screens names of the screens
 * @returns the templates by screen; `null` — the design template has no such layout
 * @throws when the request failed as a whole
 */
export async function fetchScreenTemplates<Name extends string>(
  testId: string,
  screens: readonly Name[],
): Promise<Record<Name, LearnerScreenTemplate | null>> {
  const res = await fetch(`/api/tests/${testId}/screen-templates?screens=${screens.join(",")}`, { credentials: "include" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { css: string; screens: Record<Name, Omit<LearnerScreenTemplate, "css"> | null> };
  // The styles the screens share come once; a screen with styles of its own carries them.
  return Object.fromEntries(screens.map((name) => {
    const own = body.screens[name];
    return [name, own && { css: body.css, ...own }];
  })) as Record<Name, LearnerScreenTemplate | null>;
}
