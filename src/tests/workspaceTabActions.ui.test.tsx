import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, defaultSettings, type EditorGroup, type UserSettings, type Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()),
  fixtureEnabled: true,
}));
vi.mock("../Editor", () => ({
  Editor: ({ path, value, onChange }: { path: string; value: string; onChange: (value: string) => void }) =>
    <textarea aria-label={`Editor ${path}`} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock("../Preview", () => ({ Preview: () => <div>Preview</div> }));
import { App } from "../App";

const workspace: Workspace = {
  workspaceId: "test-tab-actions",
  rootName: "Research article",
  rootPath: "C:\\Tab action fixture",
  workspaceRevision: 1,
  projectConfig: {
    schemaVersion: 1, mainDocument: "main.tex", bibliographyFile: "references.bib",
    documentLanguage: "auto", pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" }, customProfiles: [], outputDirectory: null,
  },
  candidates: ["main.tex"],
};

let settings: UserSettings;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { height: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    disconnect() {}
    unobserve() {}
  });
  settings = { ...structuredClone(defaultSettings), autoSave: false };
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

function restoreGroups(groups: EditorGroup[], paths: string[], active: string) {
  settings.workspaceSessions[workspace.workspaceId] = {
    tabs: paths, active, splitTabs: [], splitActive: null,
    groups, activeGroup: groups[0].id, groupSizes: groups.map(() => 100 / groups.length),
  };
}

async function group(number: number) {
  return within(await screen.findByRole("tablist", { name: `Editor group ${number}` }));
}

function useTabMenu(tab: HTMLElement, action: string) {
  fireEvent.contextMenu(tab, { clientX: 40, clientY: 40 });
  fireEvent.click(screen.getByRole("menuitem", { name: action }));
}

describe("editor tab actions", () => {
  it("leaves every tab open on bulk-close cancellation and preserves pins on confirmation", async () => {
    const save = vi.spyOn(api, "saveDocument");
    restoreGroups([
      {
        id: "source",
        tabs: [
          { kind: "source", path: "main.tex" },
          { kind: "source", path: "references.bib" },
          { kind: "source", path: "sections/method.tex" },
        ],
        active: "source:references.bib",
      },
    ], ["main.tex", "references.bib", "sections/method.tex"], "references.bib");
    render(<App />);

    const editor = await screen.findByRole("textbox", { name: "Editor references.bib" });
    const tabs = await group(1);
    useTabMenu(tabs.getByRole("tab", { name: "main.tex" }), "Pin tab");
    fireEvent.change(editor, { target: { value: "@book{unsaved, title={Unsaved draft}}" } });
    const dirtyTab = () => tabs.getByRole("tab", { name: /references\.bib/ });
    useTabMenu(dirtyTab(), "Close all tabs — Pinned tabs stay open");
    const confirm = within(await screen.findByRole("dialog", { name: /unsaved changes/i }));
    fireEvent.click(confirm.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /unsaved changes/i })).not.toBeInTheDocument());
    expect(tabs.getAllByRole("tab")).toHaveLength(3);
    expect(editor).toHaveValue("@book{unsaved, title={Unsaved draft}}");
    expect(save).not.toHaveBeenCalled();

    useTabMenu(dirtyTab(), "Close all tabs — Pinned tabs stay open");
    const retry = within(await screen.findByRole("dialog", { name: /unsaved changes/i }));
    fireEvent.click(retry.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(tabs.getAllByRole("tab")).toHaveLength(1));
    expect(tabs.getByRole("tab", { name: /main\.tex/ })).toHaveAttribute("aria-selected", "true");
    expect(save).not.toHaveBeenCalled();
    await waitFor(() => expect(settings.workspaceSessions[workspace.workspaceId].groups?.[0].tabs)
      .toEqual([{ kind: "source", path: "main.tex", pinned: true }]));
  });

  it("closes the local view of a dirty document while preserving its buffer in another group", async () => {
    restoreGroups([
      { id: "source", tabs: [{ kind: "source", path: "main.tex" }], active: "source:main.tex" },
      { id: "split", tabs: [{ kind: "source", path: "main.tex" }, { kind: "pdf" }], active: "pdf" },
    ], ["main.tex"], "main.tex");
    render(<App />);

    const editor = await screen.findByRole("textbox", { name: "Editor main.tex" });
    fireEvent.change(editor, { target: { value: "Unsaved shared buffer" } });
    const first = await group(1);
    const second = await group(2);
    useTabMenu(second.getByRole("tab", { name: /main\.tex/ }), "Close tab");
    await waitFor(() => expect(second.queryByRole("tab", { name: /main\.tex/ })).not.toBeInTheDocument());
    expect(screen.queryByRole("dialog", { name: /unsaved changes/i })).not.toBeInTheDocument();
    expect(first.getByRole("tab", { name: /main\.tex/ })).toBeInTheDocument();
    expect(editor).toHaveValue("Unsaved shared buffer");
  });

  it("saves only the dirty documents listed in the group close confirmation", async () => {
    const save = vi.spyOn(api, "saveDocument").mockImplementation(async (_workspaceId, path) => ({
      path, revision: `saved:${path}`, workspaceRevision: 2,
    }));
    restoreGroups([
      {
        id: "source",
        tabs: [{ kind: "source", path: "main.tex" }, { kind: "source", path: "sections/method.tex" }],
        active: "source:main.tex",
      },
      { id: "split", tabs: [{ kind: "source", path: "references.bib" }], active: "source:references.bib" },
    ], ["main.tex", "sections/method.tex", "references.bib"], "main.tex");
    render(<App />);

    const main = await screen.findByRole("textbox", { name: "Editor main.tex" });
    const bibliography = screen.getByRole("textbox", { name: "Editor references.bib" });
    fireEvent.change(main, { target: { value: "Changed main" } });
    fireEvent.change(bibliography, { target: { value: "Keep this unsaved" } });
    const tabs = await group(1);
    fireEvent.click(tabs.getByRole("tab", { name: "sections/method.tex" }));
    const method = await screen.findByRole("textbox", { name: "Editor sections/method.tex" });
    fireEvent.change(method, { target: { value: "Changed method" } });
    useTabMenu(tabs.getByRole("tab", { name: /sections\/method\.tex/ }), "Close all tabs");
    const confirm = within(await screen.findByRole("dialog", { name: /unsaved changes/i }));
    expect(confirm.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "main.tex", "sections/method.tex",
    ]);
    fireEvent.click(confirm.getByRole("button", { name: "Save and close" }));
    await waitFor(() => expect(tabs.queryAllByRole("tab")).toHaveLength(0));
    expect(save.mock.calls.map((call) => call[1]).sort()).toEqual(["main.tex", "sections/method.tex"]);
    expect(bibliography).toHaveValue("Keep this unsaved");
  });
});
