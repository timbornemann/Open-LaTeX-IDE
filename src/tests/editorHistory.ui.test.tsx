import { redo, undo } from "@codemirror/commands";
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, defaultSettings, type DocumentData, type EditorGroup, type UserSettings, type Workspace } from "../bridge";

const listeners = vi.hoisted(() => new Map<string, Set<(payload: unknown) => void>>());

vi.mock("../fixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixture")>()),
  fixtureEnabled: true,
}));
vi.mock("../bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge")>()),
  onNative: async (name: string, handler: (payload: unknown) => void) => {
    const handlers = listeners.get(name) ?? new Set();
    listeners.set(name, handlers);
    handlers.add(handler);
    return () => handlers.delete(handler);
  },
}));
vi.mock("../Preview", () => ({ Preview: () => <div>Preview</div> }));

import { App } from "../App";

const main = { kind: "source", path: "main.tex" } as const;
const references = { kind: "source", path: "references.bib" } as const;
const originalMain = "Original manuscript";
const originalReferences = "Original bibliography";
const first: Workspace = {
  workspaceId: "history-first",
  rootName: "History first",
  rootPath: "C:\\History first",
  workspaceRevision: 1,
  projectConfig: {
    schemaVersion: 1, mainDocument: main.path, bibliographyFile: references.path,
    documentLanguage: "auto", pdfProfile: { kind: "latexmk", engine: "pdflatex" },
    htmlProfile: { kind: "make4ht" }, customProfiles: [], outputDirectory: null,
  },
  candidates: [main.path],
};
const second: Workspace = {
  ...first,
  workspaceId: "history-second",
  rootName: "History second",
  rootPath: "C:\\History second",
};

let settings: UserSettings;
let revision: number;
const disk = new Map<string, DocumentData>();
const diskKey = (workspaceId: string, path: string) => JSON.stringify([workspaceId, path]);
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

function diskFile(workspaceId: string, path: string, content: string, workspaceRevision = 1) {
  const file = { path, content, revision: "r" + workspaceRevision, workspaceRevision };
  disk.set(diskKey(workspaceId, path), file);
  return file;
}

beforeEach(() => {
  settings = { ...structuredClone(defaultSettings), autoSave: false, previewMode: "manual" };
  revision = 1;
  listeners.clear();
  disk.clear();
  diskFile(first.workspaceId, main.path, originalMain);
  diskFile(first.workspaceId, references.path, originalReferences);
  diskFile(second.workspaceId, main.path, originalMain);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { height: 600 } } as ResizeObserverEntry], this); }
    disconnect() {}
    unobserve() {}
  });
  vi.spyOn(api, "getUserSettings").mockImplementation(async () => settings);
  vi.spyOn(api, "setUserSettings").mockImplementation(async (next) => {
    settings = next;
    return next;
  });
  vi.spyOn(api, "currentWorkspace").mockResolvedValue(first);
  vi.spyOn(api, "listRecentWorkspaces").mockResolvedValue({ workspaces: [] });
  vi.spyOn(api, "checkUpdate").mockResolvedValue({ available: false });
  vi.spyOn(api, "listThemes").mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
  vi.spyOn(api, "readDocument").mockImplementation(async (workspaceId, path) => {
    const file = disk.get(diskKey(workspaceId, path));
    if (!file) throw new Error("Missing test fixture " + path);
    return file;
  });
  vi.spyOn(api, "saveDocument").mockImplementation(async (workspaceId, path, content) => {
    return diskFile(workspaceId, path, content, ++revision);
  });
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

function restored(workspace: Workspace, groups: EditorGroup[], paths: string[]) {
  settings.workspaceSessions[workspace.workspaceId] = {
    tabs: paths, active: main.path, splitTabs: [], splitActive: null, groups,
    activeGroup: groups[0].id, groupSizes: groups.map(() => 100 / groups.length),
  };
}

async function groupEditor(container: HTMLElement, path: string, group = 0) {
  const pane = await waitFor(() => {
    const found = container.querySelectorAll<HTMLElement>(".workspace-group")[group];
    expect(found).toBeDefined();
    return found;
  });
  const content = await within(pane).findByRole("textbox", { name: "Source editor for " + path });
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error("CodeMirror view is unavailable");
  return view;
}

async function tabs(index = 1) {
  return within(await screen.findByRole("tablist", { name: "Editor group " + index }));
}

function change(view: EditorView, text: string) {
  act(() => view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    annotations: Transaction.userEvent.of("input.type"),
  }));
}

function command(view: EditorView, run: typeof undo, expected = true) {
  act(() => { expect(run(view)).toBe(expected); });
}

async function assertText(view: EditorView, text: string) {
  await waitFor(() => expect(view.state.doc.toString()).toBe(text));
}

describe("editor undo and redo across open source tabs", () => {
  it("reflows open editors without rewriting source or resetting undo and selection", async () => {
    restored(first, [
      { id: "source", tabs: [main], active: "source:main.tex" },
      { id: "split", tabs: [references], active: "source:references.bib" },
    ], [main.path, references.path]);
    const { container } = render(<App />);
    const left = await groupEditor(container, main.path);
    const right = await groupEditor(container, references.path, 1);
    const longLine = "A single logical LaTeX source line. ".repeat(20);
    change(left, longLine);
    act(() => left.dispatch({ selection: { anchor: 5, head: 11 } }));
    expect(left.contentDOM).toHaveClass("cm-lineWrapping");
    expect(right.contentDOM).toHaveClass("cm-lineWrapping");

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settingsPanel = within(await screen.findByRole("dialog", { name: "Settings" }));
    fireEvent.click(settingsPanel.getByRole("tab", { name: "Editor" }));
    const wrap = settingsPanel.getByRole("checkbox", { name: "Wrap long lines" });
    fireEvent.click(wrap);
    await waitFor(() => {
      expect(left.contentDOM).not.toHaveClass("cm-lineWrapping");
      expect(right.contentDOM).not.toHaveClass("cm-lineWrapping");
    });
    fireEvent.click(wrap);
    await waitFor(() => {
      expect(left.contentDOM).toHaveClass("cm-lineWrapping");
      expect(right.contentDOM).toHaveClass("cm-lineWrapping");
    });
    fireEvent.click(settingsPanel.getByRole("button", { name: "Close" }));

    expect(await groupEditor(container, main.path)).toBe(left);
    expect(left.state.doc.toString()).toBe(longLine);
    expect(left.state.doc.lines).toBe(1);
    expect(left.state.selection.main).toMatchObject({ anchor: 5, head: 11 });
    expect(api.saveDocument).not.toHaveBeenCalled();
    command(left, undo);
    await assertText(left, originalMain);
  });

  it("keeps each file's history through autosave and restores pending redo after a tab switch", async () => {
    settings.autoSave = true;
    settings.previewIdleMs = 500;
    restored(first, [{ id: "source", tabs: [main, references], active: "source:main.tex" }], [main.path, references.path]);
    const { container } = render(<App />);
    const group = await tabs();
    let mainEditor = await groupEditor(container, main.path);
    change(mainEditor, "Edited manuscript");
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledWith(
      first.workspaceId, main.path, "Edited manuscript", expect.any(String),
    ), { timeout: 2000 });

    fireEvent.click(group.getByRole("tab", { name: /references\.bib/ }));
    let referencesEditor = await groupEditor(container, references.path);
    change(referencesEditor, "Edited bibliography");
    fireEvent.click(group.getByRole("tab", { name: /main\.tex/ }));
    const restoredMain = await groupEditor(container, main.path);
    expect(restoredMain).not.toBe(mainEditor);
    mainEditor = restoredMain;
    command(mainEditor, undo);
    await assertText(mainEditor, originalMain);

    fireEvent.click(group.getByRole("tab", { name: /references\.bib/ }));
    referencesEditor = await groupEditor(container, references.path);
    await assertText(referencesEditor, "Edited bibliography");
    fireEvent.click(group.getByRole("tab", { name: /main\.tex/ }));
    mainEditor = await groupEditor(container, main.path);
    command(mainEditor, redo);
    await assertText(mainEditor, "Edited manuscript");

    fireEvent.click(group.getByRole("tab", { name: /references\.bib/ }));
    referencesEditor = await groupEditor(container, references.path);
    command(referencesEditor, undo);
    await assertText(referencesEditor, originalReferences);
  });

  it("shares one history between splits and starts empty after the last tab closes", async () => {
    restored(first, [
      { id: "source", tabs: [main], active: "source:main.tex" },
      { id: "split", tabs: [main], active: "source:main.tex" },
    ], [main.path]);
    const { container } = render(<App />);
    const left = await groupEditor(container, main.path);
    const right = await groupEditor(container, main.path, 1);
    change(left, "Shared edit");
    await assertText(right, "Shared edit");
    command(right, undo);
    await assertText(left, originalMain);
    command(left, redo);
    await assertText(right, "Shared edit");

    const split = await tabs(2);
    fireEvent.click(split.getByRole("button", { name: "Close main.tex" }));
    await waitFor(() => expect(split.queryByRole("tab", { name: /main\.tex/ })).not.toBeInTheDocument());
    expect(screen.queryByRole("dialog", { name: /unsaved changes/i })).not.toBeInTheDocument();
    command(left, undo);
    await assertText(left, originalMain);
    command(left, redo);
    await assertText(left, "Shared edit");

    fireEvent.click((await tabs()).getByRole("button", { name: "Close main.tex" }));
    const confirmation = within(await screen.findByRole("dialog", { name: /unsaved changes/i }));
    fireEvent.click(confirmation.getByRole("button", { name: "Save and close" }));
    const mainFile = await screen.findByRole("treeitem", { name: "main.tex" });
    expect(screen.queryByRole("dialog", { name: /unsaved changes/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Source editor for main.tex" })).not.toBeInTheDocument();
    fireEvent.click(mainFile);
    const reopened = await groupEditor(container, main.path);
    await assertText(reopened, "Shared edit");
    command(reopened, undo, false);
    command(reopened, redo, false);
  });

  it("discards history when accepting a disk replacement or switching to a different project", async () => {
    const groups: EditorGroup[] = [{ id: "source", tabs: [main], active: "source:main.tex" }];
    restored(first, groups, [main.path]);
    restored(second, groups, [main.path]);
    vi.spyOn(api, "prepareWorkspaceOpen").mockResolvedValue({
      token: "next-project", target: { rootName: second.rootName, rootPath: second.rootPath, requestedFile: null },
      replacesCurrent: true, currentWorkspaceId: first.workspaceId, focusedElsewhere: false, windowLabel: null,
    });
    vi.spyOn(api, "completeWorkspaceOpen").mockResolvedValue(second);
    const { container } = render(<App />);
    const initialEditor = await groupEditor(container, main.path);
    change(initialEditor, "Unsaved draft");
    await waitFor(() => expect(listeners.get("externalDocumentChanged")?.size).toBeTruthy());
    const external = diskFile(first.workspaceId, main.path, "External version", ++revision);
    act(() => {
      for (const listener of listeners.get("externalDocumentChanged") ?? []) listener({
        workspaceId: first.workspaceId, path: main.path, diskRevision: external.revision, content: external.content,
      });
    });
    const conflict = within(await screen.findByRole("dialog", { name: "File changed outside the app" }));
    fireEvent.click(conflict.getByRole("button", { name: "Use disk version" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "File changed outside the app" })).not.toBeInTheDocument());
    const afterExternal = await groupEditor(container, main.path);
    await assertText(afterExternal, "External version");
    command(afterExternal, undo, false);
    command(afterExternal, redo, false);

    change(afterExternal, "Identical in both projects");
    diskFile(second.workspaceId, main.path, "Identical in both projects", revision + 1);
    fireEvent.click(screen.getByRole("button", { name: /Command palette/i }));
    fireEvent.change(screen.getByRole("combobox", { name: "Type a command" }), { target: { value: "Open folder" } });
    fireEvent.click(screen.getByRole("option", { name: "Open folder" }));
    const confirmation = within(await screen.findByRole("dialog", { name: "Unsaved changes in this project" }));
    fireEvent.click(confirmation.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.readDocument).toHaveBeenCalledWith(second.workspaceId, main.path));
    const switched = await groupEditor(container, main.path);
    expect(switched).not.toBe(afterExternal);
    await assertText(switched, "Identical in both projects");
    command(switched, undo, false);
    command(switched, redo, false);
  });
});
