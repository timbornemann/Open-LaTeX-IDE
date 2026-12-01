import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../bridge";
import type { ReviewedChange, TreeEntry, Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()), fixtureEnabled: false,
}));
vi.mock("../Editor", () => ({
  Editor: ({ path, value, onChange }: { path: string; value: string; onChange: (value: string) => void }) => (
    <textarea aria-label={`Source editor ${path}`} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));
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
  vi.spyOn(api, "readDocument").mockImplementation(async (_id, path) => ({
    path, content: "Project text", revision: "r1", workspaceRevision,
  }));
  vi.spyOn(api, "saveDocument").mockImplementation(async (_id, path) => ({ path, revision: "r2", workspaceRevision }));
  vi.spyOn(api, "clearRecovery").mockResolvedValue(undefined);
  vi.spyOn(api, "storeRecovery").mockResolvedValue(undefined);
  vi.spyOn(api, "lspOpenDocument").mockResolvedValue({ opened: true });
  vi.spyOn(api, "lspChangeDocument").mockResolvedValue({ changed: true });
  vi.spyOn(api, "lspCloseDocument").mockResolvedValue({ closed: true });
  vi.spyOn(api, "listTree").mockImplementation(async (_id, directory = "") => ({
    entries: entries.filter((entry) => entry.path.split("/").slice(0, -1).join("/") === directory),
    nextCursor: null,
    workspaceRevision,
  }));
  vi.spyOn(api, "getProjectConfig").mockImplementation(async () => ({ projectConfig: workspace.projectConfig, workspaceRevision }));
  vi.spyOn(api, "previewMove").mockResolvedValue({ changes: [], warnings: [] });
  vi.spyOn(api, "moveEntry").mockImplementation(async (_id, from, to) => {
    entries = entries.map((entry) => {
      if (entry.path !== from && !entry.path.startsWith(`${from}/`)) return entry;
      const path = to + entry.path.slice(from.length);
      return { ...entry, path, name: path.slice(path.lastIndexOf("/") + 1) };
    });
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

function beginExplorerDrag(source: HTMLElement) {
  const contents = new Map<string, string>();
  const dataTransfer = {
    dropEffect: "none",
    effectAllowed: "uninitialized",
    get types() { return [...contents.keys()]; },
    getData: (type: string) => contents.get(type) ?? "",
    setData: (type: string, value: string) => { contents.set(type, value); },
  };
  fireEvent.dragStart(source, { dataTransfer });
  return { dataTransfer };
}

function releaseExplorerDrag(source: HTMLElement, target: HTMLElement, drag: ReturnType<typeof beginExplorerDrag>) {
  fireEvent.drop(target, drag);
  fireEvent.dragEnd(source, drag);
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
    expect(folderActions.queryByRole("menuitem", { name: "Pin file" })).toBeNull();
    choose(folderMenu, "Show in system file manager");
    expect(api.revealEntry).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, folder.path);

    const rootMenu = openContext(screen.getByRole("tree", { name: "Explorer" }), "Folder actions");
    expect(within(rootMenu).getByRole("menuitem", { name: "New folder" })).toBeInTheDocument();
    expect(within(rootMenu).queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(within(rootMenu).queryByRole("menuitem", { name: "Pin file" })).toBeNull();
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

  it("pins and unpins files among their own siblings while keeping folders first", async () => {
    entries.push(
      { path: "chapters/appendix", name: "appendix", kind: "directory" },
      { path: "chapters/alpha.tex", name: "alpha.tex", kind: "file" },
      { path: "chapters/section.tex", name: "section.tex", kind: "file" },
    );
    const tree = await openExplorer();
    fireEvent.click(await tree.findByRole("treeitem", { name: folder.name }));
    const nestedFile = await tree.findByRole("treeitem", { name: "section.tex" });
    const rootFile = tree.getByRole("treeitem", { name: main.name });
    const rowNames = () => tree.getAllByRole("treeitem").map((row) => row.querySelector(".tree-entry-name")?.textContent);
    expect(rowNames()).toEqual(["chapters", "appendix", "alpha.tex", "section.tex", "draft.tex", "main.tex"]);

    nestedFile.focus();
    fireEvent.keyDown(nestedFile, { key: "F10", shiftKey: true });
    choose(screen.getByRole("menu", { name: "File actions" }), "Pin file");
    expect(nestedFile).toHaveFocus();
    await waitFor(() => expect(nestedFile).toHaveAccessibleDescription("Pinned"));
    expect(nestedFile.closest(".explorer-tree-item")?.querySelector(".explorer-pin-indicator")).toBeInTheDocument();
    choose(openContext(rootFile, "File actions"), "Pin file");
    await waitFor(() => expect(rowNames()).toEqual(["chapters", "appendix", "section.tex", "alpha.tex", "main.tex", "draft.tex"]));

    choose(openContext(nestedFile, "File actions"), "Unpin file");
    await waitFor(() => expect(nestedFile).not.toHaveAccessibleDescription("Pinned"));
    expect(nestedFile.closest(".explorer-tree-item")?.querySelector(".explorer-pin-indicator")).toBeNull();
    expect(rootFile).toHaveAccessibleDescription("Pinned");
    expect(rowNames()).toEqual(["chapters", "appendix", "alpha.tex", "section.tex", "main.tex", "draft.tex"]);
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

  it("supports cutting and pasting between Explorer folders with keyboard shortcuts and the menu", async () => {
    vi.mocked(api.previewMove).mockResolvedValue({ changes: [reference], warnings: [] });
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    const directory = tree.getByRole("treeitem", { name: folder.name });
    fireEvent.keyDown(file, { key: "x", ctrlKey: true });
    expect(file.closest("[data-cut]")).toBeInTheDocument();
    expect(api.previewMove).not.toHaveBeenCalled();
    expect(api.moveEntry).not.toHaveBeenCalled();

    fireEvent.keyDown(directory, { key: "v", ctrlKey: true });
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

  it("highlights the destination and reviews reference changes before moving a dragged file", async () => {
    vi.mocked(api.previewMove).mockResolvedValue({ changes: [reference], warnings: [] });
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    const directory = tree.getByRole("treeitem", { name: folder.name });
    choose(openContext(file, "File actions"), "Pin file");
    await waitFor(() => expect(file).toHaveAccessibleDescription("Pinned"));
    const drag = beginExplorerDrag(file);
    expect(file.closest("[data-explorer-drag-source]")).toBeInTheDocument();
    fireEvent.dragOver(directory, drag);
    expect(directory.closest("[data-explorer-drop-target]")).toBeInTheDocument();
    releaseExplorerDrag(file, directory, drag);

    const review = await screen.findByRole("dialog", { name: "Review proposed edits" });
    expect(review).toHaveTextContent(reference.path);
    expect(api.previewMove).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, draft.path, "chapters/draft.tex");
    expect(api.moveEntry).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", { name: "Cancel" }));
    expect(file).toHaveAttribute("aria-level", "1");
    expect(file).toHaveAccessibleDescription("Pinned");
    expect(api.moveEntry).not.toHaveBeenCalled();

    const secondDrag = beginExplorerDrag(file);
    fireEvent.dragOver(directory, secondDrag);
    releaseExplorerDrag(file, directory, secondDrag);
    const confirmedReview = await screen.findByRole("dialog", { name: "Review proposed edits" });
    fireEvent.click(within(confirmedReview).getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      const moved = tree.getByRole("treeitem", { name: draft.name });
      expect(moved).toHaveAttribute("aria-level", "2");
      expect(moved).toHaveAccessibleDescription("Pinned");
    });
    expect(api.moveEntry).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, draft.path, "chapters/draft.tex", [reference]);
    expect(api.saveDocument).not.toHaveBeenCalled();
  });

  it("ignores cyclic and no-op folder drops, then moves the folder and its open file to the project root", async () => {
    const parts: TreeEntry = { path: "chapters/parts", name: "parts", kind: "directory" };
    const deeper: TreeEntry = { path: "chapters/parts/deeper", name: "deeper", kind: "directory" };
    const leaf: TreeEntry = { path: "chapters/parts/leaf.tex", name: "leaf.tex", kind: "file" };
    entries.push(parts, deeper, leaf);
    const tree = await openExplorer();
    const directory = await tree.findByRole("treeitem", { name: folder.name });
    fireEvent.click(directory);
    const source = await tree.findByRole("treeitem", { name: parts.name });
    fireEvent.click(source);
    const childDirectory = await tree.findByRole("treeitem", { name: deeper.name });
    const child = tree.getByRole("treeitem", { name: leaf.name });
    choose(openContext(child, "File actions"), "Pin file");
    await waitFor(() => expect(child).toHaveAccessibleDescription("Pinned"));
    fireEvent.click(child);
    expect(await screen.findByRole("textbox", { name: `Source editor ${leaf.path}` })).toHaveValue("Project text");

    for (const invalidTarget of [source, childDirectory, directory]) {
      const drag = beginExplorerDrag(source);
      fireEvent.dragOver(invalidTarget, drag);
      expect(invalidTarget.closest("[data-explorer-drop-target]")).toBeNull();
      releaseExplorerDrag(source, invalidTarget, drag);
    }
    expect(api.previewMove).not.toHaveBeenCalled();
    expect(api.moveEntry).not.toHaveBeenCalled();

    const heading = screen.getByText("Explorer", { selector: ".section-header strong" });
    const drag = beginExplorerDrag(source);
    fireEvent.dragOver(heading, drag);
    expect(heading.closest("[data-explorer-drop-target]")).toBeInTheDocument();
    releaseExplorerDrag(source, heading, drag);

    expect(await screen.findByRole("textbox", { name: "Source editor parts/leaf.tex" })).toHaveValue("Project text");
    await waitFor(() => {
      expect(tree.getByRole("treeitem", { name: parts.name })).toHaveAttribute("aria-level", "1");
      expect(tree.getByRole("treeitem", { name: leaf.name })).toHaveAccessibleDescription("Pinned");
    });
    expect(api.previewMove).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, parts.path, "parts");
    expect(api.moveEntry).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, parts.path, "parts", []);
    expect(api.saveDocument).not.toHaveBeenCalled();
  });

  it("keeps both files when a drop would overwrite an existing destination", async () => {
    entries.push({ ...draft, path: "chapters/draft.tex" });
    vi.mocked(api.moveEntry).mockRejectedValueOnce({ code: "ALREADY_EXISTS", localizationKey: "operationFailed", retryable: false });
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    const directory = tree.getByRole("treeitem", { name: folder.name });
    const drag = beginExplorerDrag(file);
    fireEvent.dragOver(directory, drag);
    releaseExplorerDrag(file, directory, drag);

    expect(await screen.findByRole("alert")).toHaveTextContent("A file or folder with this name already exists.");
    expect(file).toHaveAttribute("aria-level", "1");
    fireEvent.click(directory);
    await waitFor(() => expect(tree.getAllByRole("treeitem", { name: draft.name }).map((row) => row.getAttribute("aria-level"))).toEqual(["2", "1"]));
    expect(api.saveDocument).not.toHaveBeenCalled();
  });

  it("leaves unsaved source text intact when dropping an open file", async () => {
    const tree = await openExplorer();
    const file = await tree.findByRole("treeitem", { name: draft.name });
    const directory = tree.getByRole("treeitem", { name: folder.name });
    fireEvent.click(file);
    const editor = await screen.findByRole("textbox", { name: `Source editor ${draft.path}` });
    fireEvent.change(editor, { target: { value: "Unsaved text" } });

    const drag = beginExplorerDrag(file);
    fireEvent.dragOver(directory, drag);
    releaseExplorerDrag(file, directory, drag);

    expect(await screen.findByRole("alert")).toHaveTextContent("Save open files before moving or deleting them.");
    expect(editor).toHaveValue("Unsaved text");
    expect(api.saveDocument).not.toHaveBeenCalled();
    expect(api.previewMove).not.toHaveBeenCalled();
    expect(api.moveEntry).not.toHaveBeenCalled();
  });
});
