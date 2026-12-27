/**
 * @module server/services/screen-template
 *
 * What the web host needs to draw a learner's screen from the design template of a test (PRD-12): the
 * layout, the styles, the test's colours and, for some screens, what the template declares about them.
 * One screen or several at once — by the same rules, so the two routes cannot drift apart.
 */
import path from "node:path";
import type { DesignSettings, Test } from "@shared/schema";
import { withTemplateAssetBase } from "@shared/template/asset-base";
import { hiddenStartFacts } from "@shared/template/start-facts";
import { startImageForVariant, type StartVariantDecl } from "@shared/template/start-image";
import { logger } from "../logger";
import { storage } from "../storage";
import { resolveSystemScreenDir, resolveTemplateDir } from "./template-dir";
import {
  readManifestContentTemplates, readScreenTemplate, readSimChrome, readVariantLayouts, type ScreenRenderPayload,
} from "./template-render";

/** A screen's template: the common part and, by the screen, what the template declares about it. */
export type ScreenTemplate = Omit<ScreenRenderPayload, "context"> & Record<string, unknown>;

/** Layout file of each screen the client renders itself. */
const SCREEN_LAYOUTS: Record<string, string> = {
  start: "start.html",
  blocked: "system.blocked.html",
  question: "question.html",
  // PRD-19 Block D: обзор (section-finish / test-finish). No backing variant kind
  // (runtime template layout, like blocked) — resolved straight from the template dir.
  review: "review.html",
  // PRD-19 D5 (FR-05a): computed итоги раздела (section-results). Runtime layout
  // (no backing variant kind) — resolved straight from the template dir.
  "section-results": "section-results.html",
  // PRD-12 FR-6: author content pages («До теста» / «После теста» / перед темой /
  // после темы) and the router hub, which renders through the same wrapper. Served
  // with the manifest's contentTemplates below, since the skeleton is built from
  // the placeholder declarations.
  content: "content.html",
  // PRD-1 §4.3: «Введение раздела» has its own layout rather than the generic wrapper.
  "section-intro": "section-intro.html",
  // PRD-4 §4.7 / PRD-12: the adaptive level-change interstitial. A pure system
  // layout (no variant kind), like `blocked` — the file-level fallback below covers
  // a template that does not ship it.
  transition: "system.transition.html",
};
// System variant kind backing each screen (for the default-fallback resolution).
// `blocked` is a pure system layout with no contentTemplate kind, so it has no
// variant-level fallback — the file-level fallback below covers it instead.
const SCREEN_KIND: Record<string, string | undefined> = {
  start: "start",
  question: "questions",
  review: "review",
  "section-results": "section-results",
  "section-intro": "intro",
};

/**
 * Whether a name from a request is a screen.
 *
 * @param name name of the screen
 */
export function isScreenName(name: string): boolean {
  return Object.hasOwn(SCREEN_LAYOUTS, name);
}

/**
 * The template of one screen.
 *
 * @param test the test whose design is used
 * @param screen the screen, see {@link isScreenName}
 * @returns the template; `null` when neither the test's template nor the standard one has the layout
 */
export async function screenTemplateOf(test: Test, screen: string): Promise<ScreenTemplate | null> {
  let layoutFile = SCREEN_LAYOUTS[screen];
  const design = test.designSettingsJson as DesignSettings | null;
  const templateId = design?.templateId || "default";
  // Learner-facing render (PRD-12 web host): never serve a non-active template,
  // and when the active template declares no contentTemplate of this screen's
  // kind, render from `default` (same fallback as «Структура» / the preview).
  const kind = SCREEN_KIND[screen];
  const dir = kind
    ? await resolveSystemScreenDir(templateId, kind, { activeOnly: true })
    : await resolveTemplateDir(templateId, { activeOnly: true });
  // cssVars/branding resolve against the ACTIVE template's manifest even when the
  // layout dir fell back to `default` (a screen kind the active template doesn't own).
  const paramsDir = await resolveTemplateDir(templateId, { activeOnly: true });
  // PRD-1 §4.3: the start screen honours the author's chosen VARIANT
  // (start.image-right, …). The `start` content page's templateKey selects a
  // contentTemplate whose own `layoutFile` replaces the generic start.html —
  // parity with the SCORM runtime (`startPage.resolveStartLayout`) and the editor
  // preview. Only overridden when the variant actually ships its layout in `dir`.
  // PRD-22: the same page also OWNS the illustration (`settings.image` of a
  // variant like `start.image-right`), so its value is carried to the render
  // context below — the page's picture wins over the branding param.
  let startPageSettings: Record<string, unknown> | null = null;
  let startVariant: StartVariantDecl | null = null;
  if (screen === "start") {
    try {
      const startPage = (await storage.getContentPages(test.id)).find((p) => p.kind === "start");
      startPageSettings = (startPage?.settingsJson as Record<string, unknown>) ?? null;
      const startKey = startPage?.templateKey;
      if (startKey) {
        const ct = (
          readManifestContentTemplates(dir) as Array<{ key?: string; layoutFile?: string; settings?: unknown }>
        ).find((c) => c.key === startKey);
        startVariant = (ct as StartVariantDecl | undefined) ?? null;
        const rel = ct?.layoutFile;
        if (typeof rel === "string" && rel && readVariantLayouts(dir)[rel]) {
          layoutFile = rel.replace(/^layouts\//, "");
        }
      }
    } catch {
      /* keep the standard start.html on any lookup failure */
    }
  }
  let payload = readScreenTemplate(dir, layoutFile, design, paramsDir);
  // File-level fallback (PRD-1 §4.3.2, PRD-3 NFR-06): a template that simply does
  // not ship this layout still renders — from the standard template — instead of
  // 404-ing the learner's screen. This is the only fallback `blocked` gets (it has
  // no variant kind), and it also catches a declared-but-absent layout file.
  if (!payload) {
    const fallbackDir = await resolveTemplateDir("default", { activeOnly: false });
    if (path.resolve(fallbackDir) !== path.resolve(dir)) {
      payload = readScreenTemplate(fallbackDir, layoutFile, design, paramsDir);
    }
  }
  if (!payload) return null;
  // PRD-22 FR-36: a layout may point at the template's own files by a relative
  // path. In a SCORM package those files sit next to the page; on the web they
  // are served by the template-assets route, so the base is applied here —
  // otherwise every such image renders broken.
  const assetsBase = `/api/templates/${encodeURIComponent(templateId)}/assets/`;
  payload = { ...payload, layout: withTemplateAssetBase(payload.layout, assetsBase) };
  // PRD-22: the start illustration the author uploaded ON THE PAGE overrides the
  // test-wide branding param. Resolved through the SHARED rule the SCORM runtime
  // uses (`resolveStartImageUrl`), so both hosts show the same picture.
  if (screen === "start") {
    const startImageUrl = startImageForVariant(
      startVariant,
      startPageSettings,
      design?.params ?? null,
    );
    // The illustration is REPLACED, not merged: a variant that does not own it
    // must not keep the one `readScreenTemplate` derived from the branding param.
    const { startImageUrl: _dropped, ...restDesign } = payload.design ?? {};
    payload = {
      ...payload,
      design: { ...restDesign, ...(startImageUrl ? { startImageUrl } : {}) },
    };
    // The facts the author switched off on the page — the client's start builder drops
    // them, by the same shared rule the SCORM runtime applies. Absent when none are off.
    const hiddenFacts = hiddenStartFacts(startVariant, startPageSettings);
    if (hiddenFacts.length) {
      return { ...payload, hiddenFacts };
    }
  }
  // PRD-12 FR-6: the content screen also carries the manifest's placeholder
  // declarations — the web host builds its page skeleton from them through the
  // shared assembler, exactly as the SCORM runtime does from the bundled copy.
  // Read from the ACTIVE template (paramsDir), not a fallen-back layout dir.
  if (screen === "content") {
    const contentTemplates = readManifestContentTemplates(paramsDir);
    const variantDir = contentTemplates.length ? paramsDir : dir;
    // PRD-12 FR-6 / PRD-22: a variant with its own `layoutFile` must render
    // through THAT layout on the web too. Serving only the generic wrapper made
    // every variant of the grid look alike in the web run.
    const variantLayouts = Object.fromEntries(
      Object.entries(readVariantLayouts(variantDir)).map(([rel, html]) => [
        rel,
        withTemplateAssetBase(html, assetsBase),
      ]),
    );
    return {
      ...payload,
      contentTemplates: contentTemplates.length ? contentTemplates : readManifestContentTemplates(dir),
      variantLayouts,
      // PRD-22 FR-36: base for relative links in author CONTENT (the layout is
      // already rewritten above). The stored value is host-independent
      // (`images/x.png`); the web host prefixes it with this route, the SCORM
      // runtime with the package's `template/`.
      assetsBase,
    };
  }
  // Step П4в (П4в-9, П4в-11): the question screen's template also draws the scenario player's panel and
  // windows; the layouts are read from the template itself, never from `default`.
  if (screen === "question") {
    const sim = readSimChrome(dir, design);
    return {
      ...payload,
      sim: {
        ...sim,
        ...(sim.panel ? { panel: withTemplateAssetBase(sim.panel, assetsBase) } : {}),
        ...(sim.dialog ? { dialog: withTemplateAssetBase(sim.dialog, assetsBase) } : {}),
      },
    };
  }
  return payload;
}

/** Templates of several screens, the styles they share printed once. */
export interface ScreenTemplates {
  css: string;
  /** `null` — no such layout; a screen with styles of its own (another template's layout) carries them. */
  screens: Record<string, (Omit<ScreenTemplate, "css"> & { css?: string }) | null>;
}

/**
 * The templates of several screens at once (FIX-032). A screen that could not be read is `null` and costs the
 * others nothing: the page has a fallback view for each of them.
 *
 * @param test the test whose design is used
 * @param screens the screens, see {@link isScreenName}
 */
export async function screenTemplatesOf(test: Test, screens: readonly string[]): Promise<ScreenTemplates> {
  const templates = await Promise.all(screens.map((screen) => screenTemplateOf(test, screen).catch((error: Error) => {
    logger.error(`Screen template "${screen}" of test ${test.id} was not read: ${error.message}`, "tests");
    return null;
  })));
  const common = templates.find((template) => template !== null)?.css ?? "";
  return {
    css: common,
    screens: Object.fromEntries(screens.map((screen, i) => {
      const template = templates[i];
      if (!template) return [screen, null];
      const { css, ...rest } = template;
      return [screen, css === common ? rest : { ...rest, css }];
    })),
  };
}
