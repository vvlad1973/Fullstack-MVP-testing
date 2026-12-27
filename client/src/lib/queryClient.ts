import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { noticeFirstLoginRefusal } from "./first-login-signal";
import { isScopeRefusalBody, raiseScopeViolation } from "./magic-scope";

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    // A magic-link session hit something outside its test. Routing normally
    // prevents this; when it does not, the learner is sent to the login form
    // rather than left with a bare 403.
    if (res.status === 403 && isScopeRefusalBody(text)) raiseScopeViolation();
    if (res.status === 403) noticeFirstLoginRefusal(text);
    throw new Error(`${res.status}: ${text}`);
  }
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(url, {
    method,
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
  });

  await throwIfResNotOk(res);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const res = await fetch(queryKey.join("/") as string, {
      credentials: "include",
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await res.json();
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});

/**
 * Forget everything read for the user who has just left.
 *
 * Requests on their way are cancelled first: an answer that arrives after the next person has
 * signed in must not land in the cache as theirs. The settings of the view kept elsewhere — the
 * theme, the sorting of lists — stay: they belong to the browser.
 */
export async function resetSessionData(): Promise<void> {
  await queryClient.cancelQueries();
  queryClient.clear();
}
