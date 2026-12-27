/**
 * @module client/src/lib/first-login-signal
 *
 * Tells the auth provider that the server refused a request with `first_login_required`: the
 * password was reset or the consent withdrawn while the page was open. The provider reads the user
 * again, and the routing opens the first sign-in screen by itself.
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/**
 * Subscribe to the refusals.
 *
 * @param listener Called on every refused request.
 * @returns The unsubscribe function.
 */
export function onFirstLoginRequired(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Report a refusal to the subscribers when the body of a 403 is one.
 *
 * @param body Text of the answer.
 */
export function noticeFirstLoginRefusal(body: string): void {
  try {
    if ((JSON.parse(body) as { code?: string } | null)?.code !== "first_login_required") return;
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}
