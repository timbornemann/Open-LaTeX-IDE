import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, defaultSettings, type TreeEntry, type Workspace } from "../bridge";

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()), fixtureEnabled: true,
}));
vi.mock("../Preview", () => ({ Preview: () => <div>Preview</div> }));

import { App } from "../App";

const chapter = "chapters/results/draft.tex";
const original = "Text above.\n\nText below.";
const insertion = "Text above.\n".length;
const workspace: Workspace = {
  workspaceId: "figure-first", rootName: "First project", rootPath: "C:\\First project", workspaceRevision: 1,
  candidates: ["manuscript/book.tex"],
  projectConfig: {
    schemaVersion: 1, mainDocument: "manuscript/book.tex", bibliographyFile: null,
    documentLanguage: "auto", pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" }, customProfiles: [], outputDirectory: null,
  },
};
const secondWorkspace: Workspace = {
  ...workspace, workspaceId: "figure-second", rootName: "Second project", rootPath: "C:\\Second project",
};
const figures: TreeEntry = { path: "figures", name: "figures", kind: "directory" };
const projectImage: TreeEntry = { path: "figures/schema.png", name: "schema.png", kind: "file" };
const importedImage: TreeEntry = { path: "figures/chart-2.png", name: "chart-2.png", kind: "file" };
const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQaLD4DwADVAHQsgqvOQAAAABJRU5ErkJggg==";
let entries: TreeEntry[];
let revision: number;
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

beforeEach(() => {
  entries = [figures, projectImage];
  revision = 1;
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { height: 600 } } as ResizeObserverEntry], this); }
    disconnect() {}
    unobserve() {}
  });
  const settings = { ...structuredClone(defaultSettings), autoSave: false, previewMode: "manual" as const };
  for (const project of [workspace, secondWorkspace]) {
    settings.workspaceSessions[project.workspaceId] = {
      tabs: [chapter], active: chapter, splitTabs: [], splitActive: null,
      groups: [{ id: "source", tabs: [{ kind: "source", path: chapter }], active: `source:${chapter}` }],
      activeGroup: "source", groupSizes: [100],
    };
  }
  vi.spyOn(api, "getUserSettings").mockResolvedValue(settings);
  vi.spyOn(api, "setUserSettings").mockImplementation(async (next) => next);
  vi.spyOn(api, "currentWorkspace").mockResolvedValue(workspace);
  vi.spyOn(api, "listRecentWorkspaces").mockResolvedValue({ workspaces: [] });
  vi.spyOn(api, "checkUpdate").mockResolvedValue({ available: false });
  vi.spyOn(api, "listThemes").mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
  vi.spyOn(api, "listTree").mockImplementation(async (_id, directory = "") => ({
    entries: entries.filter((entry) => entry.path.split("/").slice(0, -1).join("/") === directory),
    nextCursor: null, workspaceRevision: revision,
  }));
  vi.spyOn(api, "readDocument").mockImplementation(async (id, path) => ({
    path, content: id === workspace.workspaceId ? original : "Text in the second project.",
    revision: "r1", workspaceRevision: 1,
  }));
  vi.spyOn(api, "saveDocument").mockImplementation(async (_id, path, content) => ({
    path, content, revision: "saved", workspaceRevision: revision,
  }));
  vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(insertion);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (rangeRects) Object.defineProperty(Range.prototype, "getClientRects", rangeRects);
  else delete (Range.prototype as Partial<Range>).getClientRects;
  if (rangeBounds) Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeBounds);
  else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
});

async function sourceEditor() {
  const content = await screen.findByRole("textbox", { name: `Source editor for ${chapter}` });
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error("CodeMirror view is unavailable");
  return view;
}

async function openFigures() {
  const tree = within(await screen.findByRole("tree", { name: "Explorer" }));
  fireEvent.click(await tree.findByRole("treeitem", { name: figures.name }));
  return tree;
}

function transfer(files: File[] = []) {
  const contents = new Map<string, string>();
  return {
    files, dropEffect: "none", effectAllowed: "uninitialized",
    get types() { return files.length ? ["Files", ...contents.keys()] : [...contents.keys()]; },
    getData: (type: string) => contents.get(type) ?? "",
    setData: (type: string, value: string) => { contents.set(type, value); },
  };
}

function exampleImage(name: string) {
  const bytes = Uint8Array.from(atob(imageBase64), (char) => char.charCodeAt(0));
  return Object.assign(new File([bytes], name, { type: "image/png" }), { arrayBuffer: async () => bytes.buffer });
}

function dropImage(view: EditorView, dataTransfer: ReturnType<typeof transfer>) {
  const dragOver = createEvent.dragOver(view.contentDOM, { dataTransfer });
  fireEvent(view.contentDOM, dragOver);
  const drop = createEvent.drop(view.contentDOM, { dataTransfer });
  Object.defineProperties(drop, { clientX: { value: 84 }, clientY: { value: 132 } });
  fireEvent(view.contentDOM, drop);
  return { dragOver, drop };
}

function selectedText(view: EditorView) {
  const { from, to } = view.state.selection.main;
  return view.state.sliceDoc(from, to);
}

describe("image drops into the LaTeX editor", () => {
  it("reuses an Explorer image, references it from the main document and selects the figure fields in Tab order", async () => {
    const prepare = vi.spyOn(api, "prepareFigureImage").mockResolvedValue({
      path: projectImage.path, workspaceRevision: 1, imported: false,
    });
    render(<App />);
    const view = await sourceEditor();
    const tree = await openFigures();
    const source = await tree.findByRole("treeitem", { name: projectImage.name });
    const dataTransfer = transfer();
    fireEvent.dragStart(source, { dataTransfer });
    const { dragOver, drop } = dropImage(view, dataTransfer);
    fireEvent.dragEnd(source, { dataTransfer });

    expect(dragOver.defaultPrevented).toBe(true);
    expect(drop.defaultPrevented).toBe(true);
    await waitFor(() => expect(view.state.doc.toString()).toContain("\\end{figure}"));
    expect(prepare).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, { kind: "project", path: projectImage.path });
    expect(EditorView.prototype.posAtCoords).toHaveBeenCalledWith({ x: 84, y: 132 }, false);
    expect(view.state.doc.toString()).toMatch(/^Text above\.\n+\\begin\{figure\}/);
    expect(view.state.doc.toString()).toContain("\\includegraphics[width=0.8\\linewidth]{../figures/schema.png}");
    expect(view.state.doc.toString()).toMatch(/\\end\{figure\}\n+Text below\.$/);
    expect(selectedText(view)).toBe("0.8\\linewidth");

    fireEvent.keyDown(view.contentDOM, { key: "Tab", code: "Tab" });
    const caption = view.state.doc.toString().indexOf("\\caption{") + "\\caption{".length;
    expect(view.state.selection.main.from).toBe(caption);
    expect(view.state.selection.main.empty).toBe(true);
    fireEvent.keyDown(view.contentDOM, { key: "Tab", code: "Tab" });
    expect(selectedText(view)).toBe("fig:schema");
    act(() => { expect(undo(view)).toBe(true); });
    expect(view.state.doc.toString()).toBe(original);
    expect(api.saveDocument).not.toHaveBeenCalled();
  });

  it("uses the path returned by the importer and refreshes the open Explorer directory", async () => {
    const prepare = vi.spyOn(api, "prepareFigureImage").mockImplementation(async () => {
      revision += 1;
      entries.push(importedImage);
      return { path: importedImage.path, workspaceRevision: revision, imported: true };
    });
    render(<App />);
    const view = await sourceEditor();
    const tree = await openFigures();
    await tree.findByRole("treeitem", { name: projectImage.name });
    dropImage(view, transfer([exampleImage("chart.png")]));

    await waitFor(() => expect(view.state.doc.toString()).toContain("{../figures/chart-2.png}"));
    expect(prepare).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, {
      kind: "dropped", name: "chart.png", dataBase64: imageBase64,
    });
    expect(await tree.findByRole("treeitem", { name: importedImage.name })).toBeVisible();
  });

  it("reports an unsupported dropped file without invoking the importer or changing the document", async () => {
    const prepare = vi.spyOn(api, "prepareFigureImage");
    render(<App />);
    const view = await sourceEditor();
    const unsupported = new File(["<svg></svg>"], "drawing.svg", { type: "image/svg+xml" });
    const { drop } = dropImage(view, transfer([unsupported]));

    expect(drop.defaultPrevented).toBe(true);
    expect(await screen.findByText("Use a PNG, JPEG, or PDF image.")).toBeVisible();
    expect(prepare).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(original);
  });

  it("does not insert a figure if the import completes after a project switch", async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.prepareFigureImage>>) => void;
    const prepare = vi.spyOn(api, "prepareFigureImage").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue({
      token: "figure-switch", target: { rootName: secondWorkspace.rootName, rootPath: secondWorkspace.rootPath, requestedFile: null },
      replacesCurrent: true, currentWorkspaceId: workspace.workspaceId, focusedElsewhere: false, windowLabel: null,
    });
    vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue(secondWorkspace);
    render(<App />);
    dropImage(await sourceEditor(), transfer([exampleImage("chart.png")]));
    await waitFor(() => expect(prepare).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: /Command palette/i }));
    fireEvent.change(screen.getByRole("combobox", { name: "Type a command" }), { target: { value: "Open folder" } });
    fireEvent.click(screen.getByRole("option", { name: "Open folder" }));
    const view = await waitFor(async () => {
      const current = await sourceEditor();
      expect(current.state.doc.toString()).toBe("Text in the second project.");
      return current;
    });
    await act(async () => { finish({ path: importedImage.path, workspaceRevision: 2, imported: true }); });
    expect(view.state.doc.toString()).toBe("Text in the second project.");
    expect(api.saveDocument).not.toHaveBeenCalled();
  });
});
