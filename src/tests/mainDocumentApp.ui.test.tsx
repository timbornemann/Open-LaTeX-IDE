import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, defaultSettings, type ProjectConfig, type UserSettings, type Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()),
  fixtureEnabled: true,
}));
vi.mock("../Editor", () => ({
  Editor: ({ path, value, onChange }: { path: string; value: string; onChange: (value: string) => void }) =>
    <textarea aria-label={`Editor ${path}`} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock("../Preview", () => ({ Preview: () => <div>Preview</div> }));

const paths = ["main.tex", "sections/method.tex"];
const baseWorkspace: Workspace = {
  workspaceId: "main-document-qa",
  rootName: "Research article",
  rootPath: "C:\\Research",
  workspaceRevision: 1,
  projectConfig: {
    schemaVersion: 1,
    mainDocument: null,
    bibliographyFile: "references.bib",
    documentLanguage: "auto",
    pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" },
    customProfiles: [],
    outputDirectory: null,
  },
  candidates: paths,
  mainDocumentChoices: paths,
  mainDocumentResolution: null,
  detectedMainDocument: null,
};

let workspace: Workspace;
let settings: UserSettings;

function configSnapshot(value = workspace) {
  return {
    projectConfig: value.projectConfig,
    workspaceRevision: value.workspaceRevision,
    candidates: value.candidates,
    mainDocumentChoices: value.mainDocumentChoices,
    mainDocumentResolution: value.mainDocumentResolution,
    detectedMainDocument: value.detectedMainDocument,
  };
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() {
      this.callback([{ contentRect: { height: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
    unobserve() {}
  });
  workspace = structuredClone(baseWorkspace);
  settings = { ...structuredClone(defaultSettings), previewMode: "manual" };
  vi.spyOn(api, "getUserSettings").mockImplementation(async () => settings);
  vi.spyOn(api, "setUserSettings").mockImplementation(async (next) => { settings = next; return next; });
  vi.spyOn(api, "currentWorkspace").mockImplementation(async () => workspace);
  vi.spyOn(api, "restoreLastWorkspace").mockResolvedValue(null);
  vi.spyOn(api, "listRecentWorkspaces").mockResolvedValue({ workspaces: [] });
  vi.spyOn(api, "checkUpdate").mockResolvedValue({ available: false });
  vi.spyOn(api, "listThemes").mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
  vi.spyOn(api, "getProjectConfig").mockImplementation(async () => configSnapshot());
  vi.spyOn(api, "setProjectConfig").mockImplementation(async (_, projectConfig: ProjectConfig) => {
    const main = projectConfig.mainDocument;
    const detected = workspace.detectedMainDocument;
    workspace = {
      ...workspace,
      projectConfig,
      workspaceRevision: workspace.workspaceRevision + 1,
      mainDocumentResolution: main ? { path: main, source: "project" }
        : detected ? { path: detected, source: "detected" } : null,
    };
    return configSnapshot();
  });
  vi.spyOn(api, "getBuildTrustFingerprint").mockResolvedValue({ recipeFingerprint: null, trusted: true });
  vi.spyOn(api, "startBuild").mockResolvedValue({ buildId: "main-document-build", state: "queued" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function startApp() {
  render(<App />);
  await screen.findByRole("tree", { name: "Explorer" });
}

const footer = () => within(screen.getByRole("contentinfo"));
const mainDialog = () => screen.findByRole("dialog", { name: /main document/i });

async function pickMainDocument(dialog: HTMLElement, path: string, action: string) {
  const picker = within(dialog);
  await picker.findByRole("option", { name: path });
  fireEvent.change(picker.getByRole("combobox", { name: "Main document" }), { target: { value: path } });
  fireEvent.click(picker.getByRole("button", { name: action }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  await screen.findByRole("contentinfo");
}

describe("main document", () => {
  it("opens the picker from the unset status without adding a selector to the explorer", async () => {
    await startApp();
    expect(screen.queryByRole("combobox", { name: "Main document" })).not.toBeInTheDocument();
    fireEvent.click(footer().getByText("Choose a main document"));
    const dialog = await mainDialog();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /main document/i })).not.toBeInTheDocument();
    expect(api.setProjectConfig).not.toHaveBeenCalled();
    expect(api.startBuild).not.toHaveBeenCalled();
  });

  it("stores a nested selection from status and opens the same picker when the path is already set", async () => {
    await startApp();
    fireEvent.click(footer().getByText("Choose a main document"));
    await pickMainDocument(await mainDialog(), paths[1], "Apply");
    expect(api.setProjectConfig).toHaveBeenCalledExactlyOnceWith(
      baseWorkspace.workspaceId,
      expect.objectContaining({ mainDocument: paths[1] }),
    );
    expect(api.startBuild).not.toHaveBeenCalled();

    fireEvent.click(footer().getByText(paths[1]));
    const dialog = await mainDialog();
    expect(within(dialog).getByRole("combobox", { name: "Main document" })).toHaveValue(paths[1]);
    await pickMainDocument(dialog, paths[0], "Apply");
    expect(footer().getByText(paths[0])).toBeInTheDocument();
    expect(api.startBuild).not.toHaveBeenCalled();
  });

  it("refreshes the main document choices in Settings → Project before saving the choice", async () => {
    workspace = { ...workspace, candidates: [paths[0]], mainDocumentChoices: [paths[0]] };
    await startApp();
    workspace = { ...workspace, mainDocumentChoices: paths };
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settingsDialog = within(await screen.findByRole("dialog", { name: "Settings" }));
    fireEvent.click(settingsDialog.getByRole("tab", { name: "Project" }));
    const project = within(settingsDialog.getByRole("tabpanel", { name: "Project" }));
    await project.findByRole("option", { name: paths[1] });
    expect(api.getProjectConfig).toHaveBeenCalledWith(baseWorkspace.workspaceId);
    fireEvent.change(project.getByRole("combobox", { name: "Main document" }), { target: { value: paths[1] } });
    await waitFor(() => expect(api.setProjectConfig).toHaveBeenCalledExactlyOnceWith(
      baseWorkspace.workspaceId,
      expect.objectContaining({ mainDocument: paths[1] }),
    ));
    fireEvent.click(settingsDialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(footer().getByText(paths[1])).toBeInTheDocument());
  });

  it("asks before a PDF build when the root is unset and does not start a canceled build", async () => {
    await startApp();
    fireEvent.click(screen.getByRole("button", { name: "Build PDF" }));
    const dialog = await mainDialog();
    expect(api.getBuildTrustFingerprint).not.toHaveBeenCalled();
    expect(api.startBuild).not.toHaveBeenCalled();
    const picker = within(dialog).getByRole("combobox", { name: "Main document" });
    await waitFor(() => expect(picker).toHaveFocus());
    fireEvent.keyDown(picker, { key: "Escape" });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(api.setProjectConfig).not.toHaveBeenCalled();
    expect(api.startBuild).not.toHaveBeenCalled();
  });

  it.each([
    { target: "pdf", key: "b", profileId: "latexmk:pdflatex" },
    { target: "html", key: "h", profileId: "make4ht" },
  ])("resumes only the requested $target build after confirmation", async ({ target, key, profileId }) => {
    await startApp();
    fireEvent.keyDown(document, { key, ctrlKey: true, altKey: true });
    const dialog = await mainDialog();
    expect(api.startBuild).not.toHaveBeenCalled();
    await pickMainDocument(dialog, paths[1], "Choose and build");
    await waitFor(() => expect(api.startBuild).toHaveBeenCalledExactlyOnceWith({
      workspaceId: baseWorkspace.workspaceId,
      mainDocument: paths[1],
      target,
      profileId,
      reason: "manual",
      workspaceRevision: 2,
    }));
    expect(api.getBuildTrustFingerprint).toHaveBeenCalledOnce();
    expect(api.setProjectConfig).toHaveBeenCalledOnce();
    expect(vi.mocked(api.setProjectConfig).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(api.startBuild).mock.invocationCallOrder[0]);
  });

  it("uses a detected root for the status and build without writing project configuration or showing a picker", async () => {
    workspace = {
      ...workspace,
      candidates: [paths[0]],
      detectedMainDocument: paths[0],
      mainDocumentResolution: { path: paths[0], source: "detected" },
    };
    await startApp();
    expect(footer().getByText(paths[0])).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Build PDF" }));
    await waitFor(() => expect(api.startBuild).toHaveBeenCalledOnce());
    expect(api.startBuild).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: baseWorkspace.workspaceId, mainDocument: paths[0], target: "pdf", reason: "manual",
    }));
    expect(screen.queryByRole("dialog", { name: /main document/i })).not.toBeInTheDocument();
    expect(api.setProjectConfig).not.toHaveBeenCalled();
    expect(workspace.projectConfig.mainDocument).toBeNull();
  });

  it("asks for a root when saving an edit removes the automatically detected document", async () => {
    settings.autoSave = false;
    workspace = {
      ...workspace,
      candidates: [paths[0]],
      detectedMainDocument: paths[0],
      mainDocumentResolution: { path: paths[0], source: "detected" },
    };
    const save = vi.spyOn(api, "saveDocument").mockImplementation(async (_, path) => {
      workspace = {
        ...workspace,
        workspaceRevision: 2,
        candidates: [],
        detectedMainDocument: null,
        mainDocumentResolution: null,
      };
      return { path, workspaceRevision: 2, revision: "saved-without-documentclass" };
    });
    await startApp();
    fireEvent.click(await screen.findByRole("treeitem", { name: paths[0] }));
    const editor = await screen.findByRole("textbox", { name: `Editor ${paths[0]}` });
    const text = "\\section{Now a standalone chapter}";
    fireEvent.change(editor, { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Build PDF" }));
    const saveDialog = within(await screen.findByRole("dialog", { name: "Save modified files before building." }));
    fireEvent.click(saveDialog.getByRole("button", { name: "Save and build" }));
    const dialog = await mainDialog();
    expect(save).toHaveBeenCalledExactlyOnceWith(baseWorkspace.workspaceId, paths[0], text, expect.any(String));
    expect(api.getBuildTrustFingerprint).not.toHaveBeenCalled();
    expect(api.startBuild).not.toHaveBeenCalled();
    await pickMainDocument(dialog, paths[1], "Choose and build");
    await waitFor(() => expect(api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mainDocument: paths[1], target: "pdf", workspaceRevision: 3,
    })));
  });

  it("shows a manually set root instead of another detected candidate", async () => {
    workspace = {
      ...workspace,
      projectConfig: { ...workspace.projectConfig, mainDocument: paths[1] },
      detectedMainDocument: paths[0],
      mainDocumentResolution: { path: paths[1], source: "project" },
    };
    await startApp();
    expect(footer().getByText(paths[1])).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Build PDF" }));
    await waitFor(() => expect(api.startBuild).toHaveBeenCalledOnce());
    expect(api.startBuild).toHaveBeenCalledWith(expect.objectContaining({ mainDocument: paths[1] }));
    expect(api.setProjectConfig).not.toHaveBeenCalled();
  });

  it.each([
    { change: "opening another project", returnToFirst: false },
    { change: "leaving and reopening the original project", returnToFirst: true },
  ])("drops an earlier build resolution after $change", async ({ returnToFirst }) => {
    await startApp();
    let finishRefresh!: (result: ReturnType<typeof configSnapshot>) => void;
    vi.mocked(api.getProjectConfig).mockImplementationOnce(() => new Promise((resolve) => {
      finishRefresh = resolve;
    }));
    fireEvent.click(screen.getByRole("button", { name: "Build PDF" }));
    await waitFor(() => expect(finishRefresh).toBeTypeOf("function"));
    const prepareOpen = vi.spyOn(api, "prepareWorkspaceOpen");
    const completeOpen = vi.spyOn(api, "completeWorkspaceOpen");
    async function openProject(next: Workspace) {
      prepareOpen.mockResolvedValueOnce({
        token: `open-${next.workspaceId}`,
        target: { rootName: next.rootName, rootPath: next.rootPath, requestedFile: null },
        replacesCurrent: true,
        currentWorkspaceId: workspace.workspaceId,
        focusedElsewhere: false,
        windowLabel: null,
      });
      completeOpen.mockImplementationOnce(async () => {
        workspace = next;
        return next;
      });
      fireEvent.click(screen.getByRole("button", { name: "File" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Open folder" }));
      await within(screen.getByRole("banner")).findByText(next.rootName);
      await waitFor(() => expect(screen.getByRole("button", { name: "Command palette" })).toBeEnabled());
    }
    await openProject({
      ...baseWorkspace,
      workspaceId: "second-workspace",
      rootName: "Second project",
      rootPath: "C:\\Second",
    });
    if (returnToFirst) {
      await openProject({
        ...baseWorkspace,
        detectedMainDocument: paths[0],
        mainDocumentResolution: { path: paths[0], source: "detected" },
      });
    }
    await act(async () => finishRefresh(configSnapshot({
      ...baseWorkspace,
      detectedMainDocument: paths[1],
      mainDocumentResolution: { path: paths[1], source: "detected" },
    })));
    expect(screen.queryByRole("dialog", { name: /main document/i })).not.toBeInTheDocument();
    expect(api.getBuildTrustFingerprint).not.toHaveBeenCalled();
    expect(api.startBuild).not.toHaveBeenCalled();
    expect(api.setProjectConfig).not.toHaveBeenCalled();
  });
});
