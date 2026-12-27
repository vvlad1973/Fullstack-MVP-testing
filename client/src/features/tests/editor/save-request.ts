/**
 * @module features/tests/editor/save-request
 * @description One write to a resource saved together with a test (scales, result variables,
 * contributions, prices), with a refusal the editor can explain to the author.
 */

/** A refused write: the HTTP status and what the server said about it. */
export class SaveRequestError extends Error {
  /**
   * @param request - «METHOD url», for the log.
   * @param status - HTTP status of the answer.
   * @param reason - The server's own words; empty when it gave none.
   */
  constructor(request: string, readonly status: number, readonly reason: string) {
    super(`${request} → ${status}${reason ? `: ${reason}` : ""}`);
    this.name = "SaveRequestError";
  }
}

/**
 * Sends a write and answers with the parsed body (`null` for an empty one).
 *
 * @param method - HTTP method.
 * @param url - Address of the resource.
 * @param body - Sent as JSON when given.
 * @throws {SaveRequestError} When the server refuses.
 */
export async function mutate(method: string, url: string, body?: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    credentials: "include",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let reason = "";
    try {
      const json = (await res.json()) as { error?: string; message?: string } | null;
      reason = json?.message ?? json?.error ?? "";
    } catch {
      /* not JSON: the status alone is what we know */
    }
    throw new SaveRequestError(`${method} ${url}`, res.status, reason);
  }
  return res.status === 204 ? null : res.json();
}
