/**
 * @module pages/author/__tests__/users.term.test
 * @description The term of an account and the «change the password» flag on the users page
 * (FIX-004): what the drawers send, which accounts have the fields closed, and how a run-out
 * account looks in the list.
 *
 * Harness mirrors users.org.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getQueryFn } from "@/lib/queryClient";

vi.mock("@/lib/auth", () => ({
  useAuth: () => ({ user: { id: "admin1", name: "Admin", roles: ["administrator"] } }),
}));

import UsersPage from "../users";
import { ToastProvider } from "@skillum/ui-kit";

const TERM = "Срок действия";
const FLAG = "Требовать смену пароля при входе";

const base = {
  id: "u1", email: "person@test.dev", name: "Человек", roles: ["learner"], status: "active",
  mustChangePassword: false, gdprConsent: true, isExternal: false, lastLoginAt: null,
  expiresAt: null as string | null, expired: false, createdAt: "2026-01-01T09:00:00Z",
};

let users: Record<string, unknown>[];
let refusal: { status: number; body: unknown } | null;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response;
}

beforeEach(() => {
  users = [base];
  refusal = null;
  fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    const method = (options?.method ?? "GET").toUpperCase();
    if (method === "GET") {
      if (String(url) === "/api/users") return jsonResponse(users);
      if (String(url) === "/api/users/org-values") return jsonResponse({ organization: [], unit: [], position: [] });
      return jsonResponse([]);
    }
    if (method === "PUT" && String(url) === "/api/users/u1" && refusal) {
      return jsonResponse(refusal.body, false, refusal.status);
    }
    return jsonResponse({ id: "u1" });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) } },
  });
  render(
    <QueryClientProvider client={client}><ToastProvider><UsersPage /></ToastProvider></QueryClientProvider>,
  );
}

async function openEdit() {
  renderPage();
  await screen.findByText("person@test.dev");
  fireEvent.click(screen.getByLabelText("Действия"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Редактировать" }));
  await screen.findByRole("heading", { name: "Редактировать пользователя" });
}

/** Body of the first request to `url` with `method`. */
async function sent(url: string, method: string): Promise<Record<string, unknown>> {
  return waitFor(() => {
    const call = fetchMock.mock.calls.find(([u, o]) =>
      String(u) === url && (o?.method ?? "GET").toUpperCase() === method);
    expect(call).toBeDefined();
    return JSON.parse((call![1] as RequestInit).body as string);
  });
}

describe("edit drawer", () => {
  it("shows the stored day and sends the new one", async () => {
    users = [{ ...base, expiresAt: "2026-12-31T00:00:00.000Z" }];
    await openEdit();
    expect(screen.getByLabelText(TERM)).toHaveValue("2026-12-31");
    fireEvent.change(screen.getByLabelText(TERM), { target: { value: "2027-01-31" } });
    fireEvent.click(screen.getByLabelText(FLAG));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(await sent("/api/users/u1", "PUT")).toMatchObject({ expiresAt: "2027-01-31", mustChangePassword: true });
  });

  it("an emptied field removes the term instead of leaving it", async () => {
    users = [{ ...base, expiresAt: "2026-12-31T00:00:00.000Z" }];
    await openEdit();
    fireEvent.change(screen.getByLabelText(TERM), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect((await sent("/api/users/u1", "PUT")).expiresAt).toBeNull();
  });

  it("an external participant has no password, so there is no box about changing it", async () => {
    users = [{ ...base, isExternal: true }];
    await openEdit();
    expect(screen.queryByLabelText(FLAG)).toBeNull();
    expect(screen.getByLabelText(TERM)).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(await sent("/api/users/u1", "PUT")).not.toHaveProperty("mustChangePassword");
  });

  it("both fields of a protected account are closed, with the reason", async () => {
    users = [{ ...base, roles: ["administrator"], credentialsLocked: true }];
    await openEdit();
    expect(screen.getByLabelText(TERM)).toBeDisabled();
    expect(screen.getByLabelText(new RegExp(`^${FLAG}`))).toBeDisabled();
    expect(screen.getByText("Срок действия администратора меняет только суперадминистратор")).toBeInTheDocument();
  });

  it("says in words why the server refused the term", async () => {
    refusal = {
      status: 400,
      body: { code: "superadmin_term", error: "Суперадминистратору срок действия не ставится" },
    };
    await openEdit();
    fireEvent.change(screen.getByLabelText(TERM), { target: { value: "2027-01-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(await screen.findByText("Суперадминистратору срок действия не ставится")).toBeInTheDocument();
  });
});

describe("create drawer", () => {
  it("sends no term as null, for both kinds of account", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Создать пользователя" }));
    fireEvent.change(await screen.findByLabelText(/^Email/), { target: { value: "new@test.dev" } });
    fireEvent.click(screen.getByLabelText(/^Внешний участник/));
    fireEvent.click(screen.getByRole("button", { name: "Создать" }));
    expect((await sent("/api/users", "POST")).expiresAt).toBeNull();
  });
});

describe("the list", () => {
  it("marks an account whose term has run out", async () => {
    users = [{ ...base, expired: true, expiresAt: "2026-01-31T00:00:00.000Z" }];
    renderPage();
    const row = (await screen.findByText("person@test.dev")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Срок истёк")).toBeInTheDocument();
    expect(within(row).queryByText("Активен")).toBeNull();
  });
});
