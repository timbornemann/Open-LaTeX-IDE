import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../bridge";
import type { ReviewedChange, TreeEntry, Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()), fixtureEnabled: false,
}));
vi.mock("../Editor", () => ({ Editor: () => <div>Source editor</div> }));
vi.mock("../Preview", () => ({ Preview: () => <div>Preview</div> }));
import { App } from "../App";

const workspace: Workspace = {
  workspaceId: "explorer-test", rootName: "Thesis", rootPath: "C:\\Thesis", workspaceRevision: 1,
  candidates: ["main.tex", "draft.tex"],
  projectConfig: {
    schemaVersion: 1, mainDocument: "main.tex", bibliographyFile: null,
    documentLanguage: "auto", pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" }, customProfiles: [], outputDirectory: null,
  },
};
const folder: TreeEntry = { path: "chapters", name: "chapters", kind: "directory" };
const draft: TreeEntry = { path: "draft.tex", name: "draft.tex", kind: "file" };
const main: TreeEntry = { path: "main.tex", name: "main.tex", kind: "file" };
const reference: ReviewedChange = {
  path: "main.tex", before: "\\input{draft.tex}", after: "\\input{chapters/draft.tex}", expectedRevision: "r1",
};
const { api } = bridge;
let entries: TreeEntry[];
let workspaceRevision: number;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  entries = [draft, folder, main];
  workspaceRevision = workspace.workspaceRevision;
  const settings = structuredClone(bridge.defaultSettings);
  settings.autoSave = false;
  settings.previewMode = "manual";
  vi.spyOn(bridge, "onNative").mockResolvedValue(() => {});
  vi.spyOn(api, "getUserSettings").mockResolvedValue(settings);
  vi.spyOn(api, "setUserSettings").mockImplementation(async (next) => next);
  vi.spyOn(api, "currentWorkspace").mockResolvedValue(workspace);
  vi.spyOn(api, "listRecentWorkspaces").mockResolvedValue({ workspaces: [] });
  vi.spyOn(api, "checkUpdate").mockResolvedValue({ available: false });
  vi.spyOn(api, "listThemes").mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
  vi.spyOn(api, "listRecovery").mockResolvedValue({ buffers: [] });
  vi.spyOn(api, "listTree").mockImplementation(async (_id, directory = "") => ({
    entries: entries.filter((entry) => entry.path.split("/").slice(0, -1).join("/") === directory),
    nextCursor: null,
    workspaceRevision,
  }));
  vi.spyOn(api, "getProjectConfig").mockImplementation(async () => ({ projectConfig: workspace.projectConfig, workspaceRevision }));
  vi.spyOn(api, "previewMove").mockResolvedValue({ changes: [], warnings: [] });
  vi.spyOn(api, "moveEntry").mockImplementation(async (_id, from, to) => {
    entries = entries.map((entry) => entry.path === from ? { ...entry, path: to, name: to.split("/").at(-1)! } : entry);
    workspaceRevision += 1;
    return { workspaceRevision };
  });
  vi.spyOn(api, "deleteEntry").mockResolvedValue({ workspaceRevision: 2 });
  vi.spyOn(api, "revealEntry").mockResolvedValue({ revealed: true });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openExplorer() {
  render(<App />);
  return within(await screen.findByRole("tree", { name: "Explorer" }));
}

function openContext(target: HTMLElement, name: string) {
  fireEvent.contextMenu(target, { clientX: 163, clientY: 212 });
  return screen.getByRole("menu", { name });
}

function choose(menu: HTMLElement, name: string) {
  fireEvent.click(within(menu).getByRole("menuitem", { name }));
}

describe("Explorer file actions in the IDE", () => {
  it("anchors the menu at the pointer and offers actions appropriate to files, folders, and the project root", async () => {
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    expect(tree.getAllByRole("treeitem")[0]).toHaveAccessibleName(folder.name);
    const fileMenu = openContext(file, "File actions");
    expect(fileMenu).toHaveStyle({ left: "163px", top: "212px" });
    const fileActions = within(fileMenu);
    expect(fileActions.getByRole("menuitem", { name: "Open file" })).toHaveFocus();
    expect(fileActions.getByRole("menuitem", { name: "Set as main document" })).toHaveAttribute("aria-disabled", "false");
    expect(fileActions.queryByRole("menuitem", { name: "New folder" })).toBeNull();
    fireEvent.keyDown(fileActions.getByRole("menuitem", { name: "Open file" }), { key: "Escape" });
    expect(file).toHaveFocus();

    const directory = tree.getByRole("treeitem", { name: folder.name });
    const folderMenu = openContext(directory, "Folder actions");
    const folderActions = within(folderMenu);
    expect(folderActions.getByRole("menuitem", { name: "Expand folder" })).toBeInTheDocument();
    expect(folderActions.getByRole("menuitem", { name: "New file" })).toBeInTheDocument();
    expect(folderActions.getByRole("menuitem", { name: "Paste" })).toHaveAttribute("aria-disabled", "true");
    expect(folderActions.queryByRole("menuitem", { name: "Set as main document" })).toBeNull();
    choose(folderMenu, "Show in system file manager");
    expect(api.revealEntry).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, folder.path);

    const rootMenu = openContext(screen.getByRole("tree", { name: "Explorer" }), "Folder actions");
    expect(within(rootMenu).getByRole("menuitem", { name: "New folder" })).toBeInTheDocument();
    expect(within(rootMenu).queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(within(rootMenu).queryByRole("menuitem", { name: "Delete" })).toBeNull();

    choose(openContext(file, "File actions"), "Delete");
    const confirmation = screen.getByRole("dialog", { name: "Delete" });
    expect(confirmation).toHaveTextContent(draft.path);
    expect(api.deleteEntry).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    expect(api.deleteEntry).not.toHaveBeenCalled();
    expect(file).toBeInTheDocument();
    expect(api.moveEntry).not.toHaveBeenCalled();
  });

  it("renames only on confirmation and restores the row focus when editing is canceled", async () => {
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    vi.spyOn(file, "getBoundingClientRect").mockReturnValue(new DOMRect(120, 52, 250, 26));
    choose(openContext(file, "File actions"), "Rename");
    const dialog = screen.getByRole("dialog", { name: "Rename" });
    const input = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    expect(dialog).toHaveStyle({ left: "120px", top: "82px" });
    expect(input).toHaveValue(draft.name);
    expect(input).toHaveFocus();
    expect(input.selectionEnd).toBe("draft".length);
    expect(api.previewMove).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull();
    expect(file).toHaveFocus();
    expect(api.moveEntry).not.toHaveBeenCalled();

    fireEvent.keyDown(file, { key: "F2" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "chapter.tex" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await tree.findByRole("treeitem", { name: "chapter.tex" })).toHaveAttribute("aria-selected", "true");
    expect(api.previewMove).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, draft.path, "chapter.tex");
    expect(api.moveEntry).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, draft.path, "chapter.tex", []);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull());
  });

  it("moves a cut file only after pasting into a folder and accepting proposed reference edits", async () => {
    vi.mocked(api.previewMove).mockResolvedValue({ changes: [reference], warnings: [] });
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    const directory = tree.getByRole("treeitem", { name: folder.name });
    choose(openContext(file, "File actions"), "Cut");
    expect(file.closest("[data-cut]")).toBeInTheDocument();
    expect(api.previewMove).not.toHaveBeenCalled();
    expect(api.moveEntry).not.toHaveBeenCalled();

    choose(openContext(directory, "Folder actions"), "Paste");
    const review = await screen.findByRole("dialog", { name: "Review proposed edits" });
    expect(api.previewMove).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, draft.path, "chapters/draft.tex");
    expect(api.moveEntry).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", { name: "Cancel" }));
    expect(api.moveEntry).not.toHaveBeenCalled();
    expect(file).toBeInTheDocument();

    let finishMove!: () => void;
    const pendingMove = new Promise<void>((resolve) => { finishMove = resolve; });
    const move = vi.mocked(api.moveEntry);
    const applyMove = move.getMockImplementation()!;
    move.mockImplementationOnce(async (...args) => {
      await pendingMove;
      return applyMove(...args);
    });
    choose(openContext(directory, "Folder actions"), "Paste");
    const apply = within(await screen.findByRole("dialog", { name: "Review proposed edits" })).getByRole("button", { name: "Apply" });
    fireEvent.click(apply);
    expect(apply).toBeDisabled();
    fireEvent.click(apply);
    expect(move).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, draft.path, "chapters/draft.tex", [reference]);
    finishMove();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Review proposed edits" })).toBeNull());
    expect(directory).toHaveAttribute("aria-expanded", "true");
    const moved = await tree.findByRole("treeitem", { name: draft.name });
    expect(moved).toHaveAttribute("aria-level", "2");
    expect(moved.closest("[data-cut]")).toBeNull();
  });
});
