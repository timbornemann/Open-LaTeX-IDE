import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, defaultSettings, type Artifact, type UserSettings, type Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()),
  fixtureEnabled: true,
}));
vi.mock("../Editor", () => ({
  Editor: ({ path, value, onChange }: { path: string; value: string; onChange: (value: string) => void }) =>
    <textarea aria-label={`Editor ${path}`} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock("../Preview", () => ({
  Preview: ({ artifact }: { artifact?: Artifact }) =>
    <div>{artifact ? `Preview ${artifact.artifactId}` : "Preview"}</div>,
}));
import { App } from "../App";

const first: Workspace = {
  workspaceId: "first", rootName: "First", rootPath: "C:\\First", workspaceRevision: 1,
  projectConfig: {
    schemaVersion: 1, mainDocument: "main.tex", bibliographyFile: null,
    documentLanguage: "auto", pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" }, customProfiles: [], outputDirectory: null,
  }, candidates: ["main.tex"],
};
const second: Workspace = { ...first, workspaceId: "second", rootName: "Second", rootPath: "C:\\Second" };
const restoredPdf: Artifact = {
  artifactId: "previous-pdf", target: "pdf", mimeType: "application/pdf",
  dataBase64: "cGRm", stale: true, buildId: "previous-build", workspaceRevision: 0,
};
let settings: UserSettings;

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
  vi.spyOn(api, "currentWorkspace").mockResolvedValue(null);
  vi.spyOn(api, "restoreLastWorkspace").mockResolvedValue(null);
  vi.spyOn(api, "listRecentWorkspaces").mockResolvedValue({ workspaces: [] });
  vi.spyOn(api, "checkUpdate").mockResolvedValue({ available: false });
  vi.spyOn(api, "listThemes").mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function choosePaletteCommand(name: string) {
  fireEvent.click(screen.getByRole("button", { name: /Command palette/i }));
  fireEvent.change(screen.getByRole("combobox", { name: "Type a command" }), { target: { value: name } });
  fireEvent.click(screen.getByRole("option", { name }));
}
function selectSettingsPage(dialog: HTMLElement, name: string) {
  const modal = within(dialog);
  fireEvent.click(modal.getByRole("tab", { name }));
  return within(modal.getByRole("tabpanel", { name }));
}
function restoredEditorSession(withPdf = true) {
  settings.workspaceSessions[first.workspaceId] = {
    tabs: ["main.tex"], active: "main.tex", splitTabs: [], splitActive: null,
    groups: [
      { id: "source", tabs: [{ kind: "source", path: "main.tex" }], active: "source:main.tex" },
      ...(withPdf ? [{ id: "preview", tabs: [{ kind: "pdf" as const }], active: "pdf" }] : []),
    ], activeGroup: "source", groupSizes: withPdf ? [60, 40] : [100],
  };
}
function prepared(replacesCurrent = true) {
  return {
    token: "switch-1", target: { rootName: "Second", rootPath: second.rootPath, requestedFile: null },
    replacesCurrent, currentWorkspaceId: first.workspaceId, focusedElsewhere: false, windowLabel: null,
  };
}

describe("App update notice", () => {
  it("offers the startup update and downloads only when installation is selected", async () => {
    settings.autoSave = false;
    restoredEditorSession();
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    vi.mocked(api.checkUpdate).mockResolvedValue({ available: true, version: "1.2.3" });
    const prepare = vi.spyOn(api, "installUpdate").mockResolvedValue({
      installed: false, readyToInstall: true, token: "update-token",
    });
    const save = vi.spyOn(api, "saveDocument").mockResolvedValue({
      path: "main.tex", revision: "updated-document", workspaceRevision: 2,
    });
    const complete = vi.spyOn(api, "completeUpdateInstall").mockResolvedValue({ installed: true });
    render(<App />);

    const editor = await screen.findByRole("textbox", { name: "Editor main.tex" });
    fireEvent.change(editor, { target: { value: "latest edits" } });
    expect(await screen.findByText("Update available 1.2.3")).toBeInTheDocument();
    expect(prepare).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Install update" }));

    await waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith("update-token", "install"));
    expect(prepare).toHaveBeenCalledExactlyOnceWith("1.2.3");
    expect(save).toHaveBeenCalledExactlyOnceWith("first", "main.tex", "latest edits", expect.any(String));
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(complete.mock.invocationCallOrder[0]);
    expect(vi.mocked(api.setUserSettings).mock.invocationCallOrder[0])
      .toBeLessThan(complete.mock.invocationCallOrder[0]);
  });

  it("lets users dismiss the localized notice and install later from Settings", async () => {
    settings.language = "de";
    vi.mocked(api.checkUpdate).mockResolvedValue({ available: true, version: "1.2.3" });
    render(<App />);

    const dismiss = await screen.findByRole("button", { name: "Update-Hinweis schließen" });
    expect(screen.getByText("Update verfügbar 1.2.3")).toBeInTheDocument();
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(screen.queryByText("Update verfügbar 1.2.3")).not.toBeInTheDocument();
    const settingsButton = screen.getByRole("button", { name: "Einstellungen" });
    expect(settingsButton).toHaveFocus();
    fireEvent.click(settingsButton);
    const settingsDialog = await screen.findByRole("dialog", { name: "Einstellungen" });
    expect(selectSettingsPage(settingsDialog, "Updates").getByRole("button", { name: "Update installieren 1.2.3" }))
      .toBeEnabled();
  });
});

describe("App settings navigation", () => {
  it("opens General first and uses the sidebar to switch sections by keyboard", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const settingsDialog = within(dialog);
    const tabs = within(settingsDialog.getByRole("tablist"));
    const general = tabs.getByRole("tab", { name: "General" });
    const appearance = tabs.getByRole("tab", { name: "Appearance" });

    expect(settingsDialog.getByRole("tablist")).toHaveAttribute("aria-orientation", "vertical");
    expect(general).toHaveAttribute("aria-selected", "true");
    expect(general).toHaveFocus();
    expect(settingsDialog.getByRole("tabpanel", { name: "General" }))
      .toContainElement(settingsDialog.getByRole("combobox", { name: "Language" }));
    expect(settingsDialog.queryByRole("combobox", { name: "Appearance" })).toBeNull();

    fireEvent.keyDown(general, { key: "ArrowDown" });
    expect(appearance).toHaveFocus();
    expect(appearance).toHaveAttribute("aria-selected", "true");
    const panel = settingsDialog.getByRole("tabpanel", { name: "Appearance" });
    expect(appearance).toHaveAttribute("aria-controls", panel.id);
    expect(settingsDialog.getAllByRole("tabpanel")).toHaveLength(1);
    expect(settingsDialog.queryByRole("combobox", { name: "Language" })).toBeNull();
    fireEvent.change(within(panel).getByRole("combobox", { name: "Appearance" }), {
      target: { value: "dark" },
    });
    await waitFor(() => expect(settings.appearance).toBe("dark"));

    fireEvent.keyDown(appearance, { key: "Home" });
    expect(general).toHaveFocus();
    expect(general).toHaveAttribute("aria-selected", "true");
    expect(selectSettingsPage(dialog, "Appearance").getByRole("combobox", { name: "Appearance" }))
      .toHaveValue("dark");
  });

  it("persists the line wrapping preference from Editor settings", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const wrapping = selectSettingsPage(dialog, "Editor").getByRole("checkbox", { name: "Wrap long lines" });
    expect(wrapping).toBeChecked();
    fireEvent.click(wrapping);
    await waitFor(() => expect(settings.editorLineWrapping).toBe(false));

    selectSettingsPage(dialog, "General");
    const reopened = selectSettingsPage(dialog, "Editor").getByRole("checkbox", { name: "Wrap long lines" });
    expect(reopened).not.toBeChecked();
    fireEvent.click(reopened);
    await waitFor(() => expect(settings.editorLineWrapping).toBe(true));
  });

  it("keeps build preferences available with no project open", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const build = selectSettingsPage(dialog, "Build & preview");
    const previewMode = build.getByRole("combobox", { name: "Preview updates" });
    expect(previewMode).toHaveValue("idle");
    expect(build.getByRole("spinbutton", { name: "Typing pause (ms)" })).toBeInTheDocument();
    expect(build.queryByRole("spinbutton", { name: "Preview interval (seconds)" })).toBeNull();
    expect(build.getByRole("textbox", { name: "TeX installation path" })).toBeInTheDocument();
    fireEvent.change(previewMode, { target: { value: "interval" } });
    const interval = await build.findByRole("spinbutton", { name: "Preview interval (seconds)" });
    expect(build.queryByRole("spinbutton", { name: "Typing pause (ms)" })).toBeNull();
    fireEvent.change(interval, { target: { value: "17" } });
    fireEvent.blur(interval);
    await waitFor(() => expect(settings.previewIntervalSeconds).toBe(17));
    expect(settings.previewIdleMs).toBe(defaultSettings.previewIdleMs);

    const project = selectSettingsPage(dialog, "Project");
    expect(project.getByText("Open a project to change its document settings and build profiles."))
      .toBeInTheDocument();
    expect(project.queryByRole("combobox", { name: "PDF engine" })).toBeNull();
    expect(project.queryByRole("button", { name: "Revoke trust" })).toBeNull();
  });

  it("keeps personal dictionary changes when switching settings pages", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const dictionary = selectSettingsPage(dialog, "Dictionary");
    const word = dictionary.getByRole("textbox", { name: "Word" });

    fireEvent.change(word, { target: { value: "SyncTeX" } });
    fireEvent.click(dictionary.getByRole("button", { name: "Add to dictionary" }));
    expect(await dictionary.findByRole("button", { name: "Remove word SyncTeX" })).toBeInTheDocument();
    selectSettingsPage(dialog, "General");
    const reopened = selectSettingsPage(dialog, "Dictionary");
    fireEvent.click(reopened.getByRole("button", { name: "Remove word SyncTeX" }));
    await waitFor(() => expect(reopened.queryByRole("button", { name: "Remove word SyncTeX" })).toBeNull());
    expect(settings.personalDictionary["en-US"]).toEqual([]);
  });
});

describe("App project session flow", () => {
  it("reopens the previous PDF beside the restored source even when the preview tab was closed", async () => {
    restoredEditorSession(false);
    vi.mocked(api.restoreLastWorkspace).mockResolvedValue(first);
    const getArtifact = vi.spyOn(api, "getArtifact").mockResolvedValue(restoredPdf);
    const trust = vi.spyOn(api, "getBuildTrustFingerprint").mockResolvedValue({ recipeFingerprint: null, trusted: false });
    const startBuild = vi.spyOn(api, "startBuild").mockResolvedValue({ buildId: "unused-build", state: "running" });
    render(<App />);

    const editor = await screen.findByRole("textbox", { name: "Editor main.tex" });
    expect(await screen.findByText("Preview previous-pdf")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "PDF" })).toHaveAttribute("aria-selected", "true");
    expect(editor.closest(".focused-group")).not.toBeNull();
    expect(getArtifact).toHaveBeenCalledExactlyOnceWith(first.workspaceId, "pdf");
    expect(trust).not.toHaveBeenCalled();
    expect(startBuild).not.toHaveBeenCalled();
  });

  it("starts the first idle build when the generated PDF preview becomes visible", async () => {
    restoredEditorSession(false);
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    const getArtifact = vi.spyOn(api, "getArtifact").mockResolvedValue(null);
    vi.spyOn(api, "getBuildTrustFingerprint").mockResolvedValue({ recipeFingerprint: null, trusted: false });
    const startBuild = vi.spyOn(api, "startBuild").mockResolvedValue({ buildId: "live-pdf", state: "running" });
    render(<App />);

    await screen.findByRole("textbox", { name: "Editor main.tex" });
    await waitFor(() => expect(getArtifact).toHaveBeenCalledWith(first.workspaceId, "pdf"));
    expect(screen.queryByRole("tab", { name: "PDF" })).not.toBeInTheDocument();
    expect(startBuild).not.toHaveBeenCalled();

    await choosePaletteCommand("Open PDF preview");
    await waitFor(() => expect(startBuild).toHaveBeenCalledExactlyOnceWith({
      workspaceId: first.workspaceId, mainDocument: "main.tex", target: "pdf",
      profileId: "latexmk:pdflatex", reason: "idle", workspaceRevision: first.workspaceRevision,
    }));
    expect(getArtifact).toHaveBeenCalledExactlyOnceWith(first.workspaceId, "pdf");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("discards a PDF restored for a project that has already been replaced", async () => {
    restoredEditorSession(false);
    settings.workspaceSessions[second.workspaceId] = structuredClone(settings.workspaceSessions[first.workspaceId]);
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    let finishRestore!: (value: Artifact) => void;
    const pending = new Promise<Artifact>((resolve) => { finishRestore = resolve; });
    const getArtifact = vi.spyOn(api, "getArtifact").mockImplementation((id) =>
      id === first.workspaceId ? pending : Promise.resolve(null));
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(prepared());
    vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue(second);
    const startBuild = vi.spyOn(api, "startBuild").mockResolvedValue({ buildId: "unused-build", state: "running" });
    render(<App />);

    await screen.findByRole("textbox", { name: "Editor main.tex" });
    await waitFor(() => expect(getArtifact).toHaveBeenCalledWith(first.workspaceId, "pdf"));
    await choosePaletteCommand("Open folder");
    await waitFor(() => expect(getArtifact).toHaveBeenCalledWith(second.workspaceId, "pdf"));
    await act(async () => finishRestore(restoredPdf));

    expect(screen.getAllByText(second.rootName).length).toBeGreaterThan(0);
    expect(screen.queryByRole("tab", { name: "PDF" })).not.toBeInTheDocument();
    expect(screen.queryByText("Preview previous-pdf")).not.toBeInTheDocument();
    expect(startBuild).not.toHaveBeenCalled();
  });

  it("shows the detected PDF engine and keeps an explicit pdfLaTeX override", async () => {
    const pdfEngineResolution = { engine: "lualatex", source: "directive" } as const;
    vi.mocked(api.currentWorkspace).mockResolvedValue({
      ...first,
      pdfEngineResolution,
    });
    vi.spyOn(api, "getProjectConfig").mockResolvedValue({
      projectConfig: first.projectConfig,
      workspaceRevision: first.workspaceRevision,
      pdfEngineResolution,
    });
    const configure = vi.spyOn(api, "setProjectConfig").mockImplementation(async (_, config) => ({
      workspaceRevision: 2,
      projectConfig: config,
      pdfEngineResolution: { engine: "pdflatex", source: "project" },
    }));
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "LuaLaTeX" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    const project = within(dialog).getByRole("tabpanel", { name: "Project" });
    const engine = within(project).getByRole("combobox", { name: "PDF engine" });
    expect(engine).toHaveDisplayValue("Automatic from main document (LuaLaTeX)");

    fireEvent.change(engine, { target: { value: "pdflatex" } });
    await waitFor(() => expect(engine).toHaveDisplayValue("pdfLaTeX"));
    expect(configure).toHaveBeenCalledExactlyOnceWith("first", {
      ...first.projectConfig,
      pdfEngineMode: "manual",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "pdfLaTeX" })).toBeInTheDocument();
  });

  it("restores source tabs and groups from personal settings", async () => {
    restoredEditorSession();
    vi.mocked(api.restoreLastWorkspace).mockResolvedValue(first);
    render(<App />);
    expect(await screen.findByRole("textbox", { name: "Editor main.tex" })).toBeInTheDocument();
    expect(screen.getAllByText("First").length).toBeGreaterThan(0);
    expect(api.restoreLastWorkspace).toHaveBeenCalledOnce();
  });

  it("keeps Explorer pins personal to each workspace when switching and returning", async () => {
    settings.previewMode = "manual";
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    vi.spyOn(api, "listTree").mockResolvedValue({
      entries: [
        { path: "main.tex", name: "main.tex", kind: "file" },
        { path: "appendix.tex", name: "appendix.tex", kind: "file" },
      ],
      nextCursor: null,
      workspaceRevision: 1,
    });
    vi.spyOn(api, "prepareWorkspaceOpen")
      .mockResolvedValueOnce(prepared())
      .mockResolvedValueOnce({
        ...prepared(), token: "switch-2", currentWorkspaceId: second.workspaceId,
        target: { rootName: first.rootName, rootPath: first.rootPath, requestedFile: null },
      });
    const complete = vi.spyOn(api, "completeWorkspaceOpen")
      .mockResolvedValueOnce(second).mockResolvedValueOnce(first);
    render(<App />);

    const tree = () => within(screen.getByRole("tree", { name: "Explorer" }));
    const main = await within(await screen.findByRole("tree", { name: "Explorer" })).findByRole("treeitem", { name: "main.tex" });
    fireEvent.contextMenu(main);
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin file" }));
    await choosePaletteCommand("Open folder");
    await waitFor(() => expect(complete).toHaveBeenCalledWith("switch-1"));
    await waitFor(() => expect(screen.getAllByText(second.rootName).length).toBeGreaterThan(0));
    expect(settings.workspaceSessions.first.explorerPins).toEqual(["main.tex"]);
    expect(await tree().findByRole("treeitem", { name: "main.tex" })).not.toHaveAccessibleDescription("Pinned");
    expect(tree().getAllByRole("treeitem")[0]).toHaveAccessibleName("appendix.tex");

    await choosePaletteCommand("Open folder");
    await waitFor(() => expect(complete).toHaveBeenCalledWith("switch-2"));
    await waitFor(() => expect(screen.getAllByText(first.rootName).length).toBeGreaterThan(0));
    expect(await tree().findByRole("treeitem", { name: "main.tex" })).toHaveAccessibleDescription("Pinned");
    expect(tree().getAllByRole("treeitem")[0]).toHaveAccessibleName("main.tex");
    expect(settings.workspaceSessions.second?.explorerPins ?? []).toEqual([]);
  });

  it("shows an actionable notice when startup restoration is unavailable", async () => {
    vi.mocked(api.restoreLastWorkspace).mockRejectedValue({ code: "WORKSPACE_UNAVAILABLE", localizationKey: "operationFailed", retryable: true });
    render(<App />);
    expect(await screen.findByText(/last project could not be reopened/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Open folder" }).length).toBeGreaterThan(0);
  });

  it("does not restore when the startup setting is disabled", async () => {
    settings.restoreLastWorkspace = false;
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    expect(api.restoreLastWorkspace).not.toHaveBeenCalled();
  });

  it("prepares a folder before asking to save and cancels without replacing the project", async () => {
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    restoredEditorSession();
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(prepared());
    const complete = vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue(second);
    const cancel = vi.spyOn(api, "cancelWorkspaceOpen").mockResolvedValue({ canceled: true });
    render(<App />);
    await screen.findByRole("textbox", { name: "Editor main.tex" });
    fireEvent.change(await screen.findByRole("textbox", { name: "Editor main.tex" }), { target: { value: "changed" } });
    await choosePaletteCommand("Open folder");
    expect(await screen.findByText("Unsaved changes in this project")).toBeInTheDocument();
    expect(api.prepareWorkspaceOpen).toHaveBeenCalledWith("folder", "current", undefined);
    expect(complete).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Unsaved changes in this project" })).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith("switch-1"));
    expect(screen.getAllByText("First").length).toBeGreaterThan(0);
    expect(complete).not.toHaveBeenCalled();
  });

  it("saves dirty text and the latest tab layout before completing a switch", async () => {
    settings.autoSave = false;
    restoredEditorSession();
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(prepared());
    const complete = vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue(second);
    const save = vi.spyOn(api, "saveDocument");
    render(<App />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Editor main.tex" }), { target: { value: "new content" } });
    await choosePaletteCommand("Open folder");
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Unsaved changes in this project" })).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(complete).toHaveBeenCalledWith("switch-1"));
    expect(save).toHaveBeenCalledWith("first", "main.tex", "new content", expect.any(String));
    expect(settings.workspaceSessions.first.groups?.[0].tabs[0].path).toBe("main.tex");
    expect(screen.getAllByText("Second").length).toBeGreaterThan(0);
  });

  it("preserves recovery when requested, and retains the first project if save fails", async () => {
    settings.autoSave = false;
    restoredEditorSession();
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(prepared());
    const complete = vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue(second);
    const recovery = vi.spyOn(api, "storeRecovery");
    const save = vi.spyOn(api, "saveDocument").mockRejectedValue({ code: "PERMISSION_DENIED", localizationKey: "operationFailed", retryable: false });
    render(<App />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Editor main.tex" }), { target: { value: "unsaved" } });
    await choosePaletteCommand("Open folder");
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Unsaved changes in this project" })).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(complete).not.toHaveBeenCalled();
    expect(screen.getAllByText("First").length).toBeGreaterThan(0);
    await choosePaletteCommand("Open folder");
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Unsaved changes in this project" })).getByRole("button", { name: "Preserve recovery copy" }));
    await waitFor(() => expect(complete).toHaveBeenCalled());
    expect(recovery).toHaveBeenCalledWith("first", "main.tex", "unsaved");
  });

  it("opens a selected file in the current project and acknowledges its request", async () => {
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue({ ...prepared(false), target: { ...prepared(false).target, requestedFile: "main.tex" } });
    vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue({ ...first, requestedFile: { requestId: "file-1", path: "main.tex" } });
    const acknowledge = vi.spyOn(api, "acknowledgeRequestedFile").mockResolvedValue({ acknowledged: true });
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("First").length).toBeGreaterThan(0));
    await choosePaletteCommand("Open file…");
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith("first", "file-1"));
    expect(await screen.findByRole("textbox", { name: "Editor main.tex" })).toBeInTheDocument();
  });

  it("places a startup file request into the restored group before acknowledging it", async () => {
    settings.workspaceSessions.first = {
      tabs: [], active: null, splitTabs: [], splitActive: null,
      groups: [
        { id: "draft", tabs: [], active: null },
        { id: "preview", tabs: [{ kind: "pdf" }], active: "pdf" },
      ], activeGroup: "draft", groupSizes: [65, 35],
    };
    vi.mocked(api.currentWorkspace).mockResolvedValue({ ...first, requestedFile: { requestId: "startup-file", path: "main.tex" } });
    const acknowledge = vi.spyOn(api, "acknowledgeRequestedFile").mockResolvedValue({ acknowledged: true });
    render(<App />);
    expect(await screen.findByRole("textbox", { name: "Editor main.tex" })).toBeInTheDocument();
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith("first", "startup-file"));
    expect(screen.getAllByText("First").length).toBeGreaterThan(0);
  });

  it("uses the selected external file's new workspace and opens the relative path", async () => {
    vi.mocked(api.currentWorkspace).mockResolvedValueOnce(first)
      .mockImplementation(async () => ({ ...second, requestedFile: { requestId: "external-file", path: "paper.tex" } }));
    const prepare = vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue({
      ...prepared(), target: { rootName: "Second", rootPath: second.rootPath, requestedFile: "paper.tex" },
    });
    vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue({ ...second, requestedFile: { requestId: "external-file", path: "paper.tex" } });
    const read = vi.spyOn(api, "readDocument").mockImplementation(async (_workspaceId, path) => ({
      path, content: "external", revision: "r1", workspaceRevision: 1,
    }));
    const acknowledge = vi.spyOn(api, "acknowledgeRequestedFile").mockResolvedValue({ acknowledged: true });
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("First").length).toBeGreaterThan(0));
    await choosePaletteCommand("Open file…");
    expect(await screen.findByRole("textbox", { name: "Editor paper.tex" })).toBeInTheDocument();
    expect(prepare).toHaveBeenCalledWith("file", "current", undefined);
    expect(read).toHaveBeenCalledWith("second", "paper.tex");
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith("second", "external-file"));
  });

  it("closes a project to the welcome view after persisting its session", async () => {
    restoredEditorSession();
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    const close = vi.spyOn(api, "closeWorkspace").mockResolvedValue({ closed: true });
    render(<App />);
    await screen.findByRole("textbox", { name: "Editor main.tex" });
    await choosePaletteCommand("Close project");
    await waitFor(() => expect(close).toHaveBeenCalledWith("first"));
    expect(await screen.findByRole("heading", { name: "Open a folder to start writing" })).toBeInTheDocument();
    expect(settings.workspaceSessions.first.active).toBe("main.tex");
  });

  it("opens another window without prompting for the dirty current project", async () => {
    settings.autoSave = false;
    restoredEditorSession();
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    const prepare = vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue({ ...prepared(false), focusedElsewhere: true });
    const complete = vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue({ ...second, focusedElsewhere: true });
    render(<App />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Editor main.tex" }), { target: { value: "dirty" } });
    await choosePaletteCommand("Open folder in new window…");
    await waitFor(() => expect(complete).toHaveBeenCalled());
    expect(prepare).toHaveBeenCalledWith("folder", "new", undefined);
    expect(screen.queryByRole("dialog", { name: "Unsaved changes in this project" })).not.toBeInTheDocument();
    expect(screen.getAllByText("First").length).toBeGreaterThan(0);
  });

  it("serializes duplicate folder actions during native selection", async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.prepareWorkspaceOpen>>) => void;
    const waiting = new Promise<Awaited<ReturnType<typeof api.prepareWorkspaceOpen>>>((resolve) => { finish = resolve; });
    const prepare = vi.spyOn(api, "prepareWorkspaceOpen").mockReturnValue(waiting);
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    const folder = screen.getAllByRole("button", { name: "Open folder" })[0];
    fireEvent.click(folder);
    fireEvent.click(folder);
    expect(prepare).toHaveBeenCalledTimes(1);
    finish(null);
  });

  it("lets an in-flight startup restoration finish when the native picker is canceled", async () => {
    restoredEditorSession();
    let finishRestore!: (value: Workspace | null) => void;
    vi.mocked(api.restoreLastWorkspace).mockReturnValue(new Promise((resolve) => { finishRestore = resolve; }));
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(null);
    render(<App />);
    await waitFor(() => expect(api.restoreLastWorkspace).toHaveBeenCalled());
    fireEvent.click(screen.getAllByRole("button", { name: "Open folder" })[0]);
    await waitFor(() => expect(api.prepareWorkspaceOpen).toHaveBeenCalled());
    finishRestore(first);
    expect(await screen.findByRole("textbox", { name: "Editor main.tex" })).toBeInTheDocument();
  });

  it("finishes an in-flight startup session when a selected switch fails", async () => {
    restoredEditorSession();
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    const originalListTree = api.listTree;
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => { releaseTree = resolve; });
    let firstPage = true;
    vi.spyOn(api, "listTree").mockImplementation(async (...args) => {
      if (firstPage) { firstPage = false; await treeGate; }
      return originalListTree(...args);
    });
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(prepared());
    const complete = vi.spyOn(api, "completeWorkspaceOpen").mockRejectedValue({ code: "OPEN_STALE", localizationKey: "operationFailed", retryable: true });
    const cancel = vi.spyOn(api, "cancelWorkspaceOpen").mockResolvedValue({ canceled: false });
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("First").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open folder" }));
    await waitFor(() => expect(complete).toHaveBeenCalled());
    releaseTree();
    expect(await screen.findByRole("textbox", { name: "Editor main.tex" })).toBeInTheDocument();
    expect(cancel).toHaveBeenCalledWith("switch-1");
  });

  it("routes file shortcuts through the enabled action state and keeps dialog capture isolated", async () => {
    const prepare = vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue(null);
    render(<App />);
    await screen.findByRole("heading", { name: "Open a folder to start writing" });
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect(screen.getByRole("menuitem", { name: /New file/i })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(document, { key: "o", ctrlKey: true });
    await waitFor(() => expect(prepare).toHaveBeenCalledWith("file", "current", undefined));
    fireEvent.click(screen.getByRole("button", { name: /Command palette/i }));
    fireEvent.keyDown(document, { key: "o", ctrlKey: true });
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("remaps an unassigned File action and dispatches it through the same registry", async () => {
    vi.mocked(api.currentWorkspace).mockResolvedValue(first);
    const close = vi.spyOn(api, "closeWorkspace").mockResolvedValue({ closed: true });
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("First").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    const field = selectSettingsPage(dialog, "Keyboard shortcuts").getByRole("textbox", { name: "Close project" });
    expect(field).toHaveValue("");
    fireEvent.keyDown(field, { key: "x", ctrlKey: true, altKey: true });
    await waitFor(() => expect(settings.keybindings.closeProject).toBe("Ctrl+Alt+X"));
    fireEvent.keyDown(field, { key: "Backspace" });
    await waitFor(() => expect(settings.keybindings.closeProject).toBe(""));
    fireEvent.keyDown(field, { key: "x", ctrlKey: true, altKey: true });
    await waitFor(() => expect(settings.keybindings.closeProject).toBe("Ctrl+Alt+X"));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument());
    fireEvent.keyDown(document, { key: "x", ctrlKey: true, altKey: true });
    await waitFor(() => expect(close).toHaveBeenCalledWith("first"));
  });
});
