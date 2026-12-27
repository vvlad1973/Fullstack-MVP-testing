/**
 * @module components/__tests__/lazy-page.test
 *
 * FIX-031: a page file that is gone from the server. After a release the open tab still asks for the
 * files of the previous build, so the first failure reloads the tab, and only the second one is told.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { PageSlot, lazyPage } from "../lazy-page";

const reload = vi.fn();
const missing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));
const MESSAGE = "Не удалось загрузить раздел. Обновите страницу.";

beforeEach(() => {
  sessionStorage.clear();
  reload.mockReset();
  vi.stubGlobal("location", { ...window.location, reload });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a page loaded on demand", () => {
  it("shows the ready waiting state and then the page", async () => {
    const Page = lazyPage(async () => ({ default: () => <p>Страница</p> }));
    render(<PageSlot resetKey="/a"><Page /></PageSlot>);
    expect(screen.getByText("Загрузка…")).toBeInTheDocument();
    expect(await screen.findByText("Страница")).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads the tab once, and shows the message when the file is still missing", async () => {
    const First = lazyPage(missing);
    const { unmount } = render(<PageSlot resetKey="/a"><First /></PageSlot>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    // Until the browser leaves, the person sees waiting, not an error flashing by.
    expect(screen.queryByText(MESSAGE)).toBeNull();
    unmount();

    const Second = lazyPage(missing);
    render(<PageSlot resetKey="/a"><Second /></PageSlot>);
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload in a circle when the browser refuses to remember", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("denied"); });
    const Page = lazyPage(missing);
    render(<PageSlot resetKey="/a"><Page /></PageSlot>);
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it("lets the person go on to another page after the failure", async () => {
    sessionStorage.setItem("tb.page-reloaded", "1");
    const Missing = lazyPage(missing);
    const { rerender } = render(<PageSlot resetKey="/a"><Missing /></PageSlot>);
    await screen.findByText(MESSAGE);
    rerender(<PageSlot resetKey="/b"><p>Другая</p></PageSlot>);
    expect(await screen.findByText("Другая")).toBeInTheDocument();
  });

  it("leaves an error of the page itself alone", () => {
    const Broken = () => { throw new Error("ошибка страницы"); };
    expect(() => render(<PageSlot resetKey="/a"><Broken /></PageSlot>)).toThrow("ошибка страницы");
  });
});
