/**
 * @module pages/learner/__tests__/screen-templates-mock
 *
 * The answer of `GET /api/tests/:id/screen-templates` for a `fetch` stub: every screen the page asked for.
 */

/**
 * @param url the requested address with its `screens` parameter
 * @param template the template of a screen; `null` — the design template does not have it
 */
export function screenTemplatesBody(url: string, template: (screen: string) => object | null) {
  const names = new URL(url, "http://test").searchParams.get("screens")!.split(",");
  return { css: "", screens: Object.fromEntries(names.map((name) => [name, template(name)])) };
}
