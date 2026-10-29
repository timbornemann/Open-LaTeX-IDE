import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()),
  fixtureEnabled: true,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);

describe("Zotero connection loss", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("clears prior results and blocks import until another successful search", async () => {
    window.history.replaceState({}, "", "/?fixture=1");
    const { App } = await import("../App");
    const { api } = await import("../bridge");
    vi.spyOn(api, "zoteroSearch")
      .mockResolvedValueOnce({
        items: [{ key: "A", title: "First", creators: "Writer", year: "2024" }],
      })
      .mockRejectedValueOnce({
        code: "ZOTERO_UNAVAILABLE",
        localizationKey: "zoteroUnavailable",
        detail: "connection timed out",
        retryable: true,
      });
    render(<App />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Zotero" }),
      ).toBeInTheDocument(),
    );
    fireEvent.keyDown(document, { key: "=", ctrlKey: true });
    await waitFor(() =>
      expect(document.documentElement.style.zoom).toBe("1.25"),
    );
    fireEvent.keyDown(document, { key: "0", ctrlKey: true });
    await waitFor(() => expect(document.documentElement.style.zoom).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "Zotero" }));
    const dialog = screen.getByRole("dialog", { name: "Zotero" });
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Search Zotero" }),
      { target: { value: "article" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(within(dialog).getByText("First")).toBeInTheDocument(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /First/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(
        within(dialog).getByText(/Zotero is not reachable/),
      ).toBeInTheDocument(),
    );
    expect(within(dialog).queryByText("First")).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", {
        name: "Import and insert citation",
      }),
    ).toBeDisabled();
    expect(screen.queryByText("connection timed out")).not.toBeInTheDocument();
  });
});
