/**
 * @module lib/__tests__/auth.test
 * @description Tests for the auth context/provider (PRD-13). Covers the initial
 * `/api/auth/me` bootstrap, capability checks (`can`) from both the server
 * permission list and the fallback role-based computation, `hasRole`, the
 * `login`/`logout` flows (success + failure), and the guard that `useAuth` must
 * be used inside an `<AuthProvider>`.
 */
import type * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { ROLES } from "@shared/access";
import { AuthProvider, useAuth, type LoginResult } from "../auth";
import { apiRequest, queryClient } from "../queryClient";

type Handler = (url: string, init?: RequestInit) => {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

let handler: Handler;

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  queryClient.clear();
  handler = () => ({ status: 200, body: { user: null } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const { status = 200, body = {}, headers } = handler(String(url), init);
      return jsonResponse(status, body, headers) as unknown as Response;
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function wrapper({ children }: { children: React.ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

async function renderAuth() {
  const rendered = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(rendered.result.current.isLoading).toBe(false));
  return rendered;
}

describe("AuthProvider bootstrap", () => {
  it("starts loading, then resolves to null when the session is anonymous", async () => {
    handler = () => ({ status: 401, body: {} });
    const { result } = await renderAuth();
    expect(result.current.user).toBeNull();
    expect(result.current.can("tests.read")).toBe(false);
    expect(result.current.hasRole(ROLES.AUTHOR)).toBe(false);
  });

  it("loads the authenticated user from /api/auth/me", async () => {
    handler = () => ({
      status: 200,
      body: { user: { id: "u1", name: "Автор", roles: [ROLES.AUTHOR], permissions: ["tests.read"] } },
    });
    const { result } = await renderAuth();
    expect(result.current.user?.id).toBe("u1");
    expect(result.current.hasRole(ROLES.AUTHOR)).toBe(true);
  });

  it("treats a network failure as anonymous", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));
    const { result } = await renderAuth();
    expect(result.current.user).toBeNull();
  });
});

describe("capability checks", () => {
  it("prefers the server-provided permission list", async () => {
    handler = () => ({
      status: 200,
      body: { user: { id: "u1", roles: [ROLES.LEARNER], permissions: ["analytics.read"] } },
    });
    const { result } = await renderAuth();
    expect(result.current.can("analytics.read")).toBe(true);
    // Not in the explicit list, even though it is implied by no role — list wins.
    expect(result.current.can("tests.delete")).toBe(false);
  });

  it("falls back to role-based permissions when no list is present", async () => {
    handler = () => ({ status: 200, body: { user: { id: "u1", roles: [ROLES.AUTHOR] } } });
    const { result } = await renderAuth();
    // Author holds tests.create via the shared role -> permission map.
    expect(result.current.can("tests.create")).toBe(true);
    expect(result.current.can("system.config")).toBe(false);
  });
});

describe("login / logout", () => {
  it("login resolves ok and sets the user on success", async () => {
    handler = (url) => {
      if (url.endsWith("/api/auth/me")) return { status: 401, body: {} };
      if (url.endsWith("/api/auth/login")) return { status: 200, body: { user: { id: "u9", roles: [ROLES.MANAGER] } } };
      return { status: 200, body: {} };
    };
    const { result } = await renderAuth();
    let outcome: LoginResult | undefined;
    await act(async () => {
      outcome = await result.current.login("m@e.test", "pw");
    });
    expect(outcome).toEqual({ outcome: "ok" });
    expect(result.current.user?.id).toBe("u9");
    expect(result.current.hasRole(ROLES.MANAGER)).toBe(true);
  });

  it("login reports bad credentials", async () => {
    handler = (url) => {
      if (url.endsWith("/api/auth/login")) return { status: 401, body: { error: "bad" } };
      return { status: 401, body: {} };
    };
    const { result } = await renderAuth();
    let outcome: LoginResult | undefined;
    await act(async () => {
      outcome = await result.current.login("m@e.test", "wrong");
    });
    expect(outcome).toEqual({ outcome: "invalid-credentials" });
    expect(result.current.user).toBeNull();
  });

  // A refusal by link scope is NOT a wrong password, and saying so was the whole
  // reason the lock-out went unrecognised for so long: the form claimed the
  // credentials were wrong while the password was fine.
  it("login tells a link-scope refusal apart from a wrong password", async () => {
    handler = (url) => {
      if (url.endsWith("/api/auth/login")) {
        return { status: 403, body: { error: "Link scope", code: "MAGIC_SCOPE" } };
      }
      return { status: 401, body: {} };
    };
    const { result } = await renderAuth();
    let outcome: LoginResult | undefined;
    await act(async () => {
      outcome = await result.current.login("m@e.test", "right-password");
    });
    expect(outcome).toEqual({ outcome: "link-scope" });
    expect(result.current.user).toBeNull();
  });

  // Each refusal has its own remedy: wait, ask the administrator, try later. Reported as a wrong
  // password, all of them sent the person to retype a password that was right.
  it.each<[string, ReturnType<Handler>, LoginResult]>([
    ["the limit", { status: 429, headers: { "Retry-After": "421" } }, { outcome: "rate-limited", retryInMinutes: 8 }],
    ["the limit without a term", { status: 429 }, { outcome: "rate-limited" }],
    ["a blocked account", { status: 403, body: { code: "account_blocked" } }, { outcome: "blocked" }],
    ["an expired account", { status: 403, body: { code: "account_expired" } }, { outcome: "expired" }],
    ["a failure of the server", { status: 500, body: { error: "Login failed" } }, { outcome: "unavailable" }],
    ["a gateway that answers for the server", { status: 502, body: "<html>" }, { outcome: "unavailable" }],
    ["a 403 nobody can explain", { status: 403, body: { error: "Forbidden" } }, { outcome: "unavailable" }],
  ])("login names %s", async (_name, answer, expected) => {
    handler = (url) => (url.endsWith("/api/auth/login") ? answer : { status: 401, body: {} });
    const { result } = await renderAuth();
    let outcome: LoginResult | undefined;
    await act(async () => {
      outcome = await result.current.login("m@e.test", "pw");
    });
    expect(outcome).toEqual(expected);
    expect(result.current.user).toBeNull();
  });

  it("login names a dead connection", async () => {
    handler = () => ({ status: 401, body: {} });
    const { result } = await renderAuth();
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new TypeError("offline"));
    let outcome: LoginResult | undefined;
    await act(async () => {
      outcome = await result.current.login("m@e.test", "pw");
    });
    expect(outcome).toEqual({ outcome: "unavailable" });
  });

  it("logout clears the user", async () => {
    handler = (url) => {
      if (url.endsWith("/api/auth/me")) return { status: 200, body: { user: { id: "u1", roles: [ROLES.AUTHOR] } } };
      return { status: 200, body: {} };
    };
    const { result } = await renderAuth();
    expect(result.current.user?.id).toBe("u1");
    await act(async () => {
      await result.current.logout();
    });
    expect(result.current.user).toBeNull();
  });
});

describe("data of the previous user", () => {
  const anna = { id: "anna", roles: [ROLES.AUTHOR] };
  const boris = { id: "boris", roles: [ROLES.AUTHOR] };
  /** Who the server says is signed in; the login answers with {@link nextUser}. */
  let current: Record<string, unknown> | null;
  let nextUser: Record<string, unknown>;

  beforeEach(() => {
    current = anna;
    nextUser = boris;
    handler = (url) => {
      if (url.endsWith("/api/auth/me")) return current ? { body: { user: current } } : { status: 401 };
      if (url.endsWith("/api/auth/login")) {
        current = nextUser;
        return { body: { user: nextUser } };
      }
      return {};
    };
  });

  const cached = () => queryClient.getQueryData(["/api/tests"]);

  it("is gone after a sign-out", async () => {
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["Anna's test"]);
    await act(async () => { await result.current.logout(); });
    expect(cached()).toBeUndefined();
  });

  it("is gone when another person signs in over an open session", async () => {
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["Anna's test"]);
    await act(async () => { await result.current.login("b@e.test", "pw"); });
    expect(result.current.user?.id).toBe("boris");
    expect(cached()).toBeUndefined();
  });

  it("does not come back with an answer that was on its way", async () => {
    const { result } = await renderAuth();
    let answer: (value: string[]) => void = () => undefined;
    const pending = queryClient
      .fetchQuery({ queryKey: ["/api/tests"], queryFn: () => new Promise<string[]>((resolve) => { answer = resolve; }) })
      .catch(() => "cancelled");
    await act(async () => { await result.current.login("b@e.test", "pw"); });
    await act(async () => { answer(["Anna's test"]); await pending; });
    expect(cached()).toBeUndefined();
  });

  it("the cache is empty before the new user is shown", async () => {
    const seen: [string | undefined, unknown][] = [];
    const rendered = renderHook(() => {
      const auth = useAuth();
      seen.push([auth.user?.id, cached()]);
      return auth;
    }, { wrapper });
    await waitFor(() => expect(rendered.result.current.user?.id).toBe("anna"));
    queryClient.setQueryData(["/api/tests"], ["Anna's test"]);
    await act(async () => { await rendered.result.current.login("b@e.test", "pw"); });
    const asBoris = seen.filter(([id]) => id === "boris");
    expect(asBoris.length).toBeGreaterThan(0);
    expect(asBoris.every(([, data]) => data === undefined)).toBe(true);
  });

  it("leaving an invitation link for a full sign-in of the same person clears it too", async () => {
    current = { ...anna, magicScope: { testId: "t1", purpose: "attempt" } };
    nextUser = anna;
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["seen through the link"]);
    await act(async () => { await result.current.login("a@e.test", "pw"); });
    expect(cached()).toBeUndefined();
  });

  it("checking the same person again keeps it", async () => {
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["Anna's test"]);
    await act(async () => { await result.current.refreshUser(); });
    expect(cached()).toEqual(["Anna's test"]);
  });

  it("is gone when the session turns out to be over", async () => {
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["Anna's test"]);
    current = null;
    await act(async () => { await result.current.checkAuth(); });
    expect(result.current.user).toBeNull();
    expect(cached()).toBeUndefined();
  });

  it("the first check of a page load touches nothing: a public page may already be reading", async () => {
    queryClient.setQueryData(["/public"], "kept");
    await renderAuth();
    expect(queryClient.getQueryData(["/public"])).toBe("kept");
  });
});

describe("useAuth guard", () => {
  it("throws when used outside an AuthProvider", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Consumer() {
      useAuth();
      return null;
    }
    expect(() => render(<Consumer />)).toThrow(/must be used within an AuthProvider/);
    errSpy.mockRestore();
  });
});

describe("coming back to the tab", () => {
  const me = (user: unknown, status = 200) => () => ({ status, body: { user } });
  const kate = { id: "u1", name: "Кейт", roles: [ROLES.AUTHOR] };

  /** The tab becomes visible again; waits for the check to settle. */
  async function comeBack() {
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("shows the other person who signed in and drops what the former one had read", async () => {
    handler = me(kate);
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["чужое"]);

    handler = me({ id: "u2", name: "Боб", roles: [ROLES.LEARNER] });
    await comeBack();
    expect(result.current.user?.id).toBe("u2");
    expect(queryClient.getQueryData(["/api/tests"])).toBeUndefined();
  });

  it("changes nothing for the same person", async () => {
    handler = me(kate);
    const { result } = await renderAuth();
    queryClient.setQueryData(["/api/tests"], ["своё"]);
    const before = result.current;

    handler = me({ ...kate });
    await comeBack();
    expect(result.current).toBe(before);
    expect(queryClient.getQueryData(["/api/tests"])).toEqual(["своё"]);
  });

  it("goes anonymous on 401 and stays as it was on a failure of the server or of the network", async () => {
    handler = me(kate);
    const { result } = await renderAuth();

    handler = me(null, 502);
    await comeBack();
    expect(result.current.user?.id).toBe("u1");

    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));
    await comeBack();
    expect(result.current.user?.id).toBe("u1");

    handler = me(null, 401);
    await comeBack();
    expect(result.current.user).toBeNull();
  });

  it("asks once at a time and does not ask while the tab is hidden", async () => {
    handler = me(kate);
    await renderAuth();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await comeBack();
    hidden.mockRestore();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an answer that was on its way does not undo a sign-in", async () => {
    handler = me(null, 401);
    const { result } = await renderAuth();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    let answer!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    document.dispatchEvent(new Event("visibilitychange"));

    handler = () => ({ status: 200, body: { user: kate } });
    await act(async () => { await result.current.login("k@e.test", "pw"); });
    await act(async () => { answer(jsonResponse(401, {})); });
    expect(result.current.user?.id).toBe("u1");
  });
});

describe("the server asks to complete the first sign-in", () => {
  it("reads the user again, so the first sign-in screen opens", async () => {
    handler = () => ({ status: 200, body: { user: { id: "u1", mustChangePassword: false } } });
    const { result } = await renderAuth();
    handler = (url) => url.endsWith("/me")
      ? { status: 200, body: { user: { id: "u1", mustChangePassword: true } } }
      : { status: 403, body: { code: "first_login_required" } };
    await act(async () => {
      await apiRequest("GET", "/api/tests").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.user?.mustChangePassword).toBe(true);
  });
});
