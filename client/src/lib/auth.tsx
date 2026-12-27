import { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import type { User } from "@shared/schema";
import { hasPermission, type Role, type Capability } from "@shared/access";
import { isScopeRefusalBody } from "./magic-scope";
import { onFirstLoginRequired } from "./first-login-signal";
import { resetSessionData } from "./queryClient";

/**
 * User as returned by the auth API: DB fields plus the effective role set and
 * permission list computed by the server (PRD-13). `roles` includes the
 * configuration superadmin when applicable; `permissions` is the union.
 * `magicScope` is present only for a session opened by an assignment link and
 * names the single test that session may reach.
 */
export type AuthUser = User & {
  roles?: Role[];
  permissions?: Capability[];
  magicScope?: { testId: string; purpose?: "attempt" | "review" } | null;
};

/**
 * How a sign-in attempt ended. Every refusal is its own answer on purpose: each has its own
 * remedy — wait, ask the administrator, try later, leave the invitation link — and reporting any
 * of them as `invalid-credentials` sends the person to retype a password that was right.
 *
 * - `invalid-credentials` — the address or the password is wrong;
 * - `link-scope` — the session was opened by an invitation link and admits nothing outside its test;
 * - `rate-limited` — too many failures, the password was not even checked;
 * - `blocked`, `expired` — the password is right, the account is closed or past its term;
 * - `unavailable` — no usable answer: the network, a gateway, a failure of the server.
 */
export type LoginOutcome =
  | "ok"
  | "invalid-credentials"
  | "link-scope"
  | "rate-limited"
  | "blocked"
  | "expired"
  | "unavailable";

/** The outcome, and for `rate-limited` the wait in whole minutes when the server named one. */
export interface LoginResult {
  outcome: LoginOutcome;
  retryInMinutes?: number;
}

/**
 * Tell apart the refusals of `POST /api/auth/login`.
 *
 * @param res A response that is not ok.
 * @returns What to tell the person.
 */
async function loginRefusal(res: Response): Promise<LoginResult> {
  if (res.status === 400 || res.status === 401) return { outcome: "invalid-credentials" };
  if (res.status === 429) {
    const seconds = Number(res.headers.get("Retry-After"));
    return seconds > 0
      ? { outcome: "rate-limited", retryInMinutes: Math.ceil(seconds / 60) }
      : { outcome: "rate-limited" };
  }
  if (res.status === 403) {
    const body = await res.text();
    if (isScopeRefusalBody(body)) return { outcome: "link-scope" };
    const code = refusalCode(body);
    if (code === "account_blocked") return { outcome: "blocked" };
    if (code === "account_expired") return { outcome: "expired" };
  }
  return { outcome: "unavailable" };
}

/** The `code` of a refusal body, or `undefined` when the body is not one of ours. */
function refusalCode(body: string): unknown {
  try {
    return (JSON.parse(body) as { code?: unknown } | null)?.code;
  } catch {
    return undefined;
  }
}

interface AuthContextType {
  user: AuthUser | null;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
  checkAuth: () => Promise<void>;
  refreshUser: () => Promise<void>;
  /** Whether the current user holds the given capability (PRD-13). */
  can: (cap: Capability) => boolean;
  /** Whether the current user has the given effective role. */
  hasRole: (role: Role) => boolean;
}

/**
 * Whose data the session may read: the person and the reach of their session. The same person
 * inside an invitation link and after a full sign-in sees different things under the same
 * addresses, so these are two identities.
 */
function identityOf(user: AuthUser | null): string | null {
  if (!user) return null;
  const scope = user.magicScope;
  return `${user.id}|${scope ? `${scope.purpose ?? "attempt"}:${scope.testId}` : "full"}`;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  /** Identity the cached data belongs to; `undefined` until the first check of the page load. */
  const identity = useRef<string | null | undefined>(undefined);
  /** Grows when the page itself changes the user; an answer asked for before that is stale. */
  const epoch = useRef(0);
  /** A {@link recheck} on its way. */
  const rechecking = useRef(false);

  /**
   * Show the user the server named. When it is not the one shown before, the data read for the
   * former is dropped FIRST: in the other order the next person would see it for a moment.
   */
  const showUser = useCallback(async (next: AuthUser | null) => {
    const nextIdentity = identityOf(next);
    if (identity.current !== undefined && identity.current !== nextIdentity) await resetSessionData();
    identity.current = nextIdentity;
    setUser(next);
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/me", { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        await showUser(data.user);
      } else {
        await showUser(null);
      }
    } catch {
      await showUser(null);
    } finally {
      setIsLoading(false);
    }
  }, [showUser]);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  /**
   * Ask who the session belongs to while the page is open. Unlike {@link checkAuth}, it changes
   * something only on an answer about the person: a lost network must not close the screen.
   *
   * @param sameToo Show the user even when it is the same person: their state has changed.
   */
  const recheck = useCallback(async (sameToo: boolean) => {
    if (rechecking.current || identity.current === undefined) return;
    rechecking.current = true;
    const asked = epoch.current;
    try {
      const res = await fetch("/api/auth/me", { credentials: "include" });
      const refused = res.status === 401 || res.status === 403;
      if (!res.ok && !refused) return;
      const next: AuthUser | null = refused ? null : (await res.json()).user;
      if (asked !== epoch.current) return;
      if (sameToo || identityOf(next) !== identity.current) await showUser(next);
    } catch {
      // No answer: nothing is known about the person, so nothing changes.
    } finally {
      rechecking.current = false;
    }
  }, [showUser]);

  // Another tab shares the session: someone else may have signed in there.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void recheck(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [recheck]);

  useEffect(() => onFirstLoginRequired(() => void recheck(true)), [recheck]);

  const login = async (email: string, password: string): Promise<LoginResult> => {
    setIsLoading(true);
    epoch.current += 1;
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, password }),
      });
      if (res.ok) {
        const data = await res.json();
        epoch.current += 1;
        await showUser(data.user);
        return { outcome: "ok" };
      }
      return await loginRefusal(res);
    } catch {
      return { outcome: "unavailable" };
    } finally {
      setIsLoading(false);
    }
  };

  const logout = async () => {
    epoch.current += 1;
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
      });
    } finally {
      await showUser(null);
    }
  };

  /**
   * Capability check (PRD-13). Prefers the server-provided permission list;
   * falls back to computing from the role set via the shared access layer.
   */
  const can = useCallback(
    (cap: Capability): boolean => {
      if (!user) return false;
      if (user.permissions) return user.permissions.includes(cap);
      if (user.roles) return hasPermission(user.roles, cap);
      return false;
    },
    [user],
  );

  const hasRole = useCallback(
    (role: Role): boolean => !!user?.roles?.includes(role),
    [user],
  );

  return (
    <AuthContext.Provider
      value={{ user, isLoading, login, logout, checkAuth, refreshUser: checkAuth, can, hasRole }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

/**
 * Текущий пользователь ИЛИ `null`, когда провайдера авторизации над деревом нет.
 *
 * Отдельно от {@link useAuth}, который на отсутствие провайдера бросает: тот контракт
 * верен для экранов, где без пользователя делать нечего. Есть и другие — узел, которому
 * пользователь нужен лишь чтобы отличить свои записи от чужих, и который собирают в
 * компонентных тестах без всякого провайдера. Такому узлу падение вместо `null` не
 * помогает: он и с `null` рисуется правильно, просто без подписи «Вы».
 */
export function useOptionalAuth(): AuthContextType | null {
  return useContext(AuthContext);
}
