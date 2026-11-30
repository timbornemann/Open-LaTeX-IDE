import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, defaultSettings, type UserSettings, type Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()),
  fixtureEnabled: true,
}));
vi.mock("../Preview", () => ({ Preview: () => <div>Preview</div> }));

let settings: UserSettings;
const workspace: Workspace = {
  workspaceId: "shell-navigation",
  rootName: "Thesis",
  rootPath: "C:\\Thesis",
  workspaceRevision: 1,
  projectConfig: {
    schemaVersion: 1, mainDocument: "main.tex", bibliographyFile: "references.bib",
    documentLanguage: "auto", pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" }, customProfiles: [], outputDirectory: null,
  },
  candidates: ["main.tex"],
};

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { height: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    disconnect() {}
    unobserve() {}
  });
  settings = structuredClone(defaultSettings);
  vi.spyOn(api, "getUserSettings").mockImplementation(async () => settings);
  vi.spyOn(api, "setUserSettings").mockImplementation(async (next) => { settings = next; return next; });
  vi.spyOn(api, "currentWorkspace").mockResolvedValue(workspace);
  vi.spyOn(api, "listRecentWorkspaces").mockResolvedValue({ workspaces: [] });
  vi.spyOn(api, "checkUpdate").mockResolvedValue({ available: false });
  vi.spyOn(api, "listThemes").mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rail = () => within(screen.getByRole("navigation", { name: "Workspace views" }));
const railButton = (name: string) => rail().getByRole("button", { name });
const paletteLauncher = () => within(screen.getByRole("banner")).getByRole("button", { name: /command palette/i });
const searchInput = () => screen.getByPlaceholderText("Search project");

describe("workspace navigation", () => {
  it("keeps the primary header clear and places Settings after the assistants in the rail", async () => {
    render(<App />);
    await screen.findByRole("tree", { name: "Explorer" });
    const header = within(screen.getByRole("banner"));
    expect(header.getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(header.getByText(workspace.rootName)).toBeInTheDocument();
    expect(paletteLauncher()).toBeInTheDocument();
    for (const name of ["Open folder", "Settings", "Hide sidebar", "Show sidebar"]) {
      expect(header.queryByRole("button", { name })).not.toBeInTheDocument();
    }

    const settingsButton = railButton("Settings");
    expect(railButton("Assistants").compareDocumentPosition(settingsButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    settingsButton.focus();
    fireEvent.click(settingsButton);
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(settingsButton).toHaveFocus();

    fireEvent.click(header.getByRole("button", { name: "File" }));
    expect(screen.getByRole("menuitem", { name: "Open folder" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Settings" })).toBeInTheDocument();
  });

  it("reopens a collapsed sidebar from both the current and a different rail view", async () => {
    render(<App />);
    await screen.findByRole("tree", { name: "Explorer" });
    const visibleIcon = railButton("Hide sidebar").querySelector("svg")?.outerHTML;
    fireEvent.click(railButton("Hide sidebar"));
    expect(screen.queryByRole("tree", { name: "Explorer" })).not.toBeInTheDocument();
    const hiddenIcon = railButton("Show sidebar").querySelector("svg")?.outerHTML;
    expect(visibleIcon).toBeTruthy();
    expect(hiddenIcon).toBeTruthy();
    expect(hiddenIcon).not.toBe(visibleIcon);

    fireEvent.click(railButton("Explorer"));
    expect(screen.getByRole("tree", { name: "Explorer" })).toBeVisible();
    fireEvent.click(railButton("Hide sidebar"));
    fireEvent.click(railButton("Search"));
    expect(searchInput()).toBeVisible();
    expect(railButton("Search")).toHaveAttribute("aria-pressed", "true");
    expect(railButton("Explorer")).toHaveAttribute("aria-pressed", "false");
  });

  it("opens and focuses collapsed project search from both the shortcut and command palette", async () => {
    render(<App />);
    await screen.findByRole("tree", { name: "Explorer" });
    fireEvent.click(railButton("Hide sidebar"));
    fireEvent.keyDown(document, { key: "F", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(searchInput()).toHaveFocus());
    fireEvent.click(railButton("Hide sidebar"));

    const launcher = paletteLauncher();
    launcher.focus();
    fireEvent.click(launcher);
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const query = within(dialog).getByRole("combobox");
    expect(query).toHaveFocus();
    fireEvent.keyDown(query, { key: "Escape" });
    await waitFor(() => expect(launcher).toHaveFocus());

    fireEvent.click(launcher);
    const searchCommand = within(await screen.findByRole("dialog", { name: "Command palette" })).getByRole("combobox");
    fireEvent.change(searchCommand, { target: { value: "search" } });
    fireEvent.keyDown(searchCommand, { key: "Enter" });
    await waitFor(() => expect(searchInput()).toHaveFocus());
    expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument();
  });

  it("keeps Settings available before opening a project", async () => {
    settings.restoreLastWorkspace = false;
    vi.mocked(api.currentWorkspace).mockResolvedValue(null);
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    const toolbar = within(screen.getByRole("banner"));
    expect(toolbar.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
    fireEvent.click(railButton("Settings"));
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeInTheDocument();
  });

  it("shows the configured palette shortcut and uses it to open the dialog", async () => {
    settings.keybindings = { ...settings.keybindings, palette: "Ctrl+Alt+K" };
    render(<App />);
    await screen.findByRole("tree", { name: "Explorer" });
    expect(paletteLauncher()).toHaveAttribute("aria-keyshortcuts", "Control+Alt+K");
    fireEvent.keyDown(document, { key: "k", ctrlKey: true, altKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    expect(within(palette).getByRole("combobox")).toHaveFocus();
  });
});
