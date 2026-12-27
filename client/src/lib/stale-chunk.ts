/**
 * @module lib/stale-chunk
 *
 * Loading a page file that may no longer exist. A release replaces the files of the build, while a tab
 * opened before it still asks for the old ones. Reloading the tab brings the new build, so the first
 * failure does that; if the file is missing even then, reloading again would go in a circle, and the
 * failure is reported instead.
 *
 * Only whole pages go through here. The global `vite:preloadError` event also fires for the files an
 * open page loads later (the icon list, the Excel library), and a reload there would throw away what
 * the person is editing.
 */

/** Set once the tab has been reloaded for a missing file; lives as long as the tab. */
const RELOADED_KEY = "tb.page-reloaded";

/** A page file could not be loaded, and reloading the tab did not help. */
export class PageLoadError extends Error {
  constructor(cause: unknown) {
    super("Page file could not be loaded", { cause });
    this.name = "PageLoadError";
  }
}

/**
 * Take the only reload of this tab.
 *
 * @returns `false` when it has been used, or when the browser keeps no session storage and could not
 *   tell us that it has.
 */
function takeReload(): boolean {
  try {
    if (sessionStorage.getItem(RELOADED_KEY)) return false;
    sessionStorage.setItem(RELOADED_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

/**
 * Load the file of a page.
 *
 * @param load the dynamic import
 * @returns the module; while the tab is being reloaded the promise stays pending, so the person keeps
 *   seeing the waiting state
 * @throws PageLoadError when the reload has already been spent
 */
export async function loadPage<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!takeReload()) throw new PageLoadError(error);
    window.location.reload();
    return new Promise<T>(() => undefined);
  }
}
