import { act, render, renderHook, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { closeCompletion, completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { Editor } from "../Editor";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildEvent, BuildStage, TreeEntry, TreePage, Workspace } from "../bridge";

const mocks = vi.hoisted(() => ({
  api: {
    listTree: vi.fn(),
    listRecovery: vi.fn(),
    readDocument: vi.fn(),
    saveDocument: vi.fn(),
    storeRecovery: vi.fn(),
    clearRecovery: vi.fn(),
    createEntry: vi.fn(),
    applyChanges: vi.fn(),
    getArtifact: vi.fn(),
    setProjectConfig: vi.fn(),
    getBuildTrustFingerprint: vi.fn(),
    startBuild: vi.fn(),
    getBuild: vi.fn(),
    preparePackageInstall: vi.fn(),
    installPackage: vi.fn(),
    cancelPackageInstall: vi.fn(),
    lspOpenDocument: vi.fn(),
    lspChangeDocument: vi.fn(),
    lspCloseDocument: vi.fn(),
    lspPoll: vi.fn(),
    projectCompletionSymbols: vi.fn(),
    formatDocument: vi.fn(),
  },
  handlers: new Map<string, (value: unknown) => void>(),
  listenGate: null as Promise<void> | null,
}));
vi.mock("../bridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("../bridge")>();
  return {
    ...original,
    api: { ...original.api, ...mocks.api },
    onNative: vi.fn(async (name: string, handler: (value: unknown) => void) => {
      if (name === "packageInstallProgress" && mocks.listenGate)
        await mocks.listenGate;
      mocks.handlers.set(name, handler);
      return () => {
        if (mocks.handlers.get(name) === handler) mocks.handlers.delete(name);
      };
    }),
  };
});

import { useWorkspace } from "../model";
import { defaultSettings } from "../bridge";

const projectConfig: Workspace["projectConfig"] = {
  schemaVersion: 1,
  mainDocument: "main.tex",
  bibliographyFile: null,
  documentLanguage: "auto",
  pdfProfile: { kind: "latexmk", engine: "pdflatex" },
  htmlProfile: { kind: "make4ht" },
  customProfiles: [],
  outputDirectory: null,
};
const workspace = (id: string): Workspace => ({
  workspaceId: id,
  rootName: id,
  rootPath: id,
  workspaceRevision: 1,
  projectConfig,
  candidates: [],
});
const settings = {
  ...defaultSettings,
  autoSave: false,
  previewMode: "manual" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear();
  mocks.listenGate = null;
  mocks.api.listTree.mockResolvedValue({
    entries: [{ path: "main.tex", name: "main.tex", kind: "file" }],
    nextCursor: null,
    workspaceRevision: 1,
  });
  mocks.api.listRecovery.mockResolvedValue({ buffers: [] });
  mocks.api.readDocument.mockResolvedValue({
    path: "main.tex",
    content: "disk",
    revision: "r1",
    workspaceRevision: 1,
  });
  mocks.api.storeRecovery.mockResolvedValue({ saved: true });
  mocks.api.clearRecovery.mockResolvedValue({ cleared: true });
  mocks.api.getBuildTrustFingerprint.mockResolvedValue({
    recipeFingerprint: null,
    trusted: true,
  });
  mocks.api.preparePackageInstall.mockResolvedValue({
    token: "once",
    packages: ["missing"],
    missingFiles: ["missing.sty"],
    unresolvedFiles: [],
    canInstall: true,
    requiresConfirmation: true,
    manualInstruction: "Install manually if needed.",
    dynamicReferencesSkipped: false,
  });
  mocks.api.installPackage.mockResolvedValue({
    installed: true,
    packages: ["missing"],
    log: "installed",
  });
  mocks.api.cancelPackageInstall.mockResolvedValue({ canceled: true });
  mocks.api.lspOpenDocument.mockResolvedValue({ opened: true });
  mocks.api.lspChangeDocument.mockResolvedValue({ changed: true });
  mocks.api.lspCloseDocument.mockResolvedValue({ closed: true });
  mocks.api.lspPoll.mockResolvedValue({ ready: true, events: [] });
});

describe("language document lifecycle", () => {
  it("keeps plain text out of the LaTeX services and sends uppercase bibliography files as BibTeX", async () => {
    mocks.api.readDocument.mockImplementation(async (_workspaceId, path) => ({
      path, content: "disk", revision: "r1", workspaceRevision: 1,
    }));
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => {
      await result.current.openDocument("README.md");
      await result.current.openDocument("references.BIB");
    });

    expect(mocks.api.lspOpenDocument).toHaveBeenCalledExactlyOnceWith(
      "one", "references.BIB", "bibtex", "disk", 1,
    );
    expect(result.current.lspVersion("README.md")).toBeUndefined();
    expect(result.current.lspVersion("references.BIB")).toBe(1);

    act(() => {
      result.current.changeDocument("README.md", "plain edit");
      result.current.changeDocument("references.BIB", "bibliography edit");
    });
    expect(result.current.documents["README.md"]).toMatchObject({ content: "plain edit", dirty: true });
    await waitFor(() => expect(mocks.api.lspChangeDocument).toHaveBeenCalledExactlyOnceWith(
      "one", "references.BIB", "bibliography edit", 2,
    ));

    await act(async () => {
      await result.current.closeDocument("README.md", true);
      await result.current.closeDocument("references.BIB", true);
    });
    expect(mocks.api.lspCloseDocument).toHaveBeenCalledExactlyOnceWith("one", "references.BIB");
  });

  it("switches language tracking when a project file is renamed to or from a supported extension", async () => {
    mocks.api.readDocument.mockImplementation(async (_workspaceId, path) => ({
      path, content: "disk", revision: "r1", workspaceRevision: 1,
    }));
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("package.STY"));

    await act(async () => result.current.remapOpenPaths("package.STY", "package.txt"));
    expect(mocks.api.lspOpenDocument).toHaveBeenCalledExactlyOnceWith(
      "one", "package.STY", "latex", "disk", 1,
    );
    expect(mocks.api.lspCloseDocument).toHaveBeenCalledExactlyOnceWith("one", "package.STY");
    expect(result.current.lspVersion("package.txt")).toBeUndefined();

    await act(async () => result.current.remapOpenPaths("package.txt", "package.LTX"));
    expect(mocks.api.lspCloseDocument).toHaveBeenCalledTimes(1);
    expect(mocks.api.lspOpenDocument).toHaveBeenLastCalledWith("one", "package.LTX", "latex", "disk", 1);
    expect(result.current.lspVersion("package.LTX")).toBe(1);
    expect(result.current.documents["package.txt"]).toBeUndefined();
  });
});

describe("project outline snapshots", () => {
  it("starts from the detected main document and tracks unsaved included text and external changes", async () => {
    const detected: Workspace = {
      ...workspace("one"),
      projectConfig: { ...projectConfig, mainDocument: null },
      mainDocumentResolution: { path: "thesis.tex", source: "detected" },
    };
    const chapter = "chapters/method.tex";
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(detected));
    expect(result.current.active).toBeNull();
    const initial = result.current.projectOutlineSnapshot();
    expect(initial).toMatchObject({ mainPath: "thesis.tex", buffers: [] });
    expect(result.current.projectOutlineKey).toBe(initial?.scope);

    await act(async () => result.current.openDocument(chapter));
    expect(result.current.projectOutlineKey).toBe(initial?.scope);
    act(() => result.current.changeDocument(chapter, "\\chapter{Methods}"));
    const changed = result.current.projectOutlineSnapshot();
    expect(changed?.scope).not.toBe(initial?.scope);
    expect(result.current.projectOutlineKey).toBe(changed?.scope);
    expect(changed?.buffers).toEqual([{ path: chapter, text: "\\chapter{Methods}", version: 2 }]);

    await waitFor(() => expect(mocks.handlers.has("treeChanged")).toBe(true));
    act(() => mocks.handlers.get("treeChanged")?.({
      workspaceId: "one", workspaceRevision: 2, paths: ["chapters/results.tex"],
    }));
    expect(result.current.projectOutlineKey).not.toBe(changed?.scope);
    expect(result.current.projectOutlineSnapshot()?.scope).toBe(result.current.projectOutlineKey);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
  });
});

describe("completion snapshots", () => {
  it.each([
    { formatOnSave: false, dismissed: false },
    { formatOnSave: true, dismissed: false },
    { formatOnSave: true, dismissed: true },
  ])("keeps completion state through autosave (format: $formatOnSave, dismissed: $dismissed)", async ({ formatOnSave, dismissed }) => {
    const rects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getClientRects",
    );
    const rect = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getBoundingClientRect",
    );
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    try {
      const source = "\\begin{document}\n\\fi\nText\n\\end{document}";
      const formatted = "\\begin{document}\n  \\fi\n  Text\n\\end{document}";
      mocks.api.readDocument.mockResolvedValue({
        path: "main.tex", content: source.replace("\\fi", ""), revision: "r1", workspaceRevision: 1,
      });
      mocks.api.formatDocument.mockResolvedValue({ content: formatted });
      mocks.api.saveDocument.mockImplementation(async () => {
        mocks.handlers.get("treeChanged")?.({
          workspaceId: "one",
          workspaceRevision: 2,
          paths: ["main.tex"],
          changeKind: "documentSaved",
        });
        return { path: "main.tex", revision: "r2", workspaceRevision: 2 };
      });
      mocks.api.projectCompletionSymbols.mockImplementation(async (snapshot) => ({
        activeVersion: snapshot.activeVersion,
        partial: false,
        symbols: [
          {
            name: "fixtureexample",
            kind: "command",
            signature: "\\fixtureexample{arg1}",
            requiredArguments: 1,
            source: "macros.tex",
          },
        ],
      }));
      const { result } = renderHook(() =>
        useWorkspace(
          { ...settings, autoSave: true, previewIdleMs: 500, formatOnSave },
          vi.fn(),
        ),
      );
      await act(async () => result.current.loadWorkspace(workspace("one")));
      await act(async () => result.current.openDocument("main.tex"));
      await waitFor(() => expect(mocks.handlers.has("treeChanged")).toBe(true));
      const renderEditor = () => (
        <Editor
          workspaceId="one"
          path="main.tex"
          value={result.current.documents["main.tex"].content}
          formattedSaveVersion={result.current.documents["main.tex"].formattedSaveVersion}
          completionSnapshot={result.current.completionSnapshot}
          completionContextKey={result.current.completionContextKey("main.tex")}
          onChange={(text) => result.current.changeDocument("main.tex", text)}
          onSave={vi.fn()}
          onCursor={vi.fn()}
          diagnostics={[]}
          onForward={vi.fn()}
          onDefinition={vi.fn()}
        />
      );
      const rendered = render(renderEditor());
      const editor = EditorView.findFromDOM(
        rendered.container.querySelector(".cm-content")!,
      )!;
      const from = source.indexOf("\\fi");
      editor.focus();
      act(() => editor.dispatch({
        changes: { from, insert: "\\fi" },
        selection: { anchor: from + 3 },
        userEvent: "input.type",
      }));
      const scope = result.current.completionSnapshot("main.tex")!.scope;
      const key = result.current.completionContextKey("main.tex");
      const hasCompletion = () => currentCompletions(editor.state).some(
        (item) => item.displayLabel === "\\fixtureexample",
      );
      await waitFor(() => expect(hasCompletion()).toBe(true));
      if (dismissed) closeCompletion(editor);
      await waitFor(() => expect(mocks.api.saveDocument).toHaveBeenCalled(), {
        timeout: 1500,
      });
      await waitFor(() =>
        expect(result.current.documents["main.tex"].dirty).toBe(false),
      );
      const saved = formatOnSave ? formatted : source;
      expect(mocks.api.saveDocument).toHaveBeenCalledWith("one", "main.tex", saved, "r1");
      const savedScope = result.current.completionSnapshot("main.tex")!.scope;
      if (formatOnSave) expect(savedScope).not.toBe(scope);
      else expect(savedScope).toBe(scope);
      expect(result.current.completionContextKey("main.tex")).toBe(key);
      rendered.rerender(renderEditor());
      expect(editor.state.doc.toString()).toBe(saved);
      if (dismissed) {
        expect(completionStatus(editor.state)).toBeNull();
        return;
      }
      expect(editor.state.selection.main.head).toBe(saved.indexOf("\\fi") + 3);
      if (formatOnSave) await waitFor(() => expect(hasCompletion()).toBe(true));
      else expect(hasCompletion()).toBe(true);
      act(() =>
        mocks.handlers.get("treeChanged")?.({
          workspaceId: "one",
          workspaceRevision: 3,
          paths: ["macros.tex"],
        }),
      );
      expect(result.current.completionSnapshot("main.tex")!.scope).not.toBe(
        savedScope,
      );
      rendered.rerender(renderEditor());
      await waitFor(() =>
        expect(currentCompletions(editor.state)).toHaveLength(0),
      );
    } finally {
      if (rects)
        Object.defineProperty(Range.prototype, "getClientRects", rects);
      else delete (Range.prototype as Partial<Range>).getClientRects;
      if (rect)
        Object.defineProperty(Range.prototype, "getBoundingClientRect", rect);
      else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
    }
  });

  it("keeps a pending completion snapshot across an own save but invalidates it for another tree mutation", async () => {
    const rects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getClientRects",
    );
    const rect = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getBoundingClientRect",
    );
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    try {
      let rejectFirst!: (error: unknown) => void;
      mocks.api.projectCompletionSymbols
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirst = reject;
            }),
        )
        .mockResolvedValue({
          activeVersion: 2,
          partial: false,
          symbols: [
            {
              name: "fixtureexample",
              kind: "command",
              signature: "\\fixtureexample{arg1}",
              requiredArguments: 1,
              source: "macros.tex",
            },
          ],
        });
      mocks.api.saveDocument.mockImplementation(async () => {
        mocks.handlers.get("treeChanged")?.({
          workspaceId: "one",
          workspaceRevision: 2,
          paths: ["main.tex"],
          changeKind: "documentSaved",
        });
        return { path: "main.tex", revision: "r2", workspaceRevision: 2 };
      });
      const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
      await act(async () => result.current.loadWorkspace(workspace("one")));
      await act(async () => result.current.openDocument("main.tex"));
      await waitFor(() => expect(mocks.handlers.has("treeChanged")).toBe(true));
      act(() => result.current.changeDocument("main.tex", "\\fi"));
      const captured = result.current.completionSnapshot("main.tex")!;
      const renderEditor = () => (
        <Editor
          workspaceId="one"
          path="main.tex"
          value={result.current.documents["main.tex"].content}
          completionSnapshot={result.current.completionSnapshot}
          completionContextKey={result.current.completionContextKey("main.tex")}
          onChange={(text) => result.current.changeDocument("main.tex", text)}
          onSave={vi.fn()}
          onCursor={vi.fn()}
          diagnostics={[]}
          onForward={vi.fn()}
          onDefinition={vi.fn()}
        />
      );
      const rendered = render(renderEditor());
      const editor = EditorView.findFromDOM(
        rendered.container.querySelector(".cm-content")!,
      )!;
      editor.dispatch({ selection: { anchor: 3 } });
      editor.focus();
      startCompletion(editor);
      await waitFor(() =>
        expect(mocks.api.projectCompletionSymbols).toHaveBeenCalledTimes(1),
      );
      await act(async () => result.current.saveDocument("main.tex"));
      expect(result.current.completionSnapshot("main.tex", false)!.scope).toBe(
        captured.scope,
      );
      rendered.rerender(renderEditor());
      rejectFirst({ code: "COMPLETION_STALE" });
      await waitFor(() =>
        expect(
          currentCompletions(editor.state).some(
            (item) => item.displayLabel === "\\fixtureexample",
          ),
        ).toBe(true),
      );
      expect(mocks.api.projectCompletionSymbols).toHaveBeenCalledTimes(2);
      act(() =>
        mocks.handlers.get("treeChanged")?.({
          workspaceId: "one",
          workspaceRevision: 3,
          paths: ["macros.tex"],
        }),
      );
      expect(
        result.current.completionSnapshot("main.tex", false)!.scope,
      ).not.toBe(captured.scope);
      rendered.rerender(renderEditor());
      await waitFor(() =>
        expect(currentCompletions(editor.state)).toHaveLength(0),
      );
    } finally {
      if (rects)
        Object.defineProperty(Range.prototype, "getClientRects", rects);
      else delete (Range.prototype as Partial<Range>).getClientRects;
      if (rect)
        Object.defineProperty(Range.prototype, "getBoundingClientRect", rect);
      else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
    }
  });

  it("updates the language-service version when format-on-save changes an open buffer", async () => {
    mocks.api.saveDocument.mockResolvedValue({
      path: "main.tex",
      revision: "r2",
      workspaceRevision: 2,
    });
    mocks.api.formatDocument.mockResolvedValue({ content: "formatted" });
    const { result } = renderHook(() =>
      useWorkspace({ ...settings, formatOnSave: true }, vi.fn()),
    );
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    const history = result.current.documents["main.tex"].documentHistory!;
    const reconcile = vi.spyOn(history, "reconcile");
    act(() => result.current.changeDocument("main.tex", "unformatted"));
    await act(async () => result.current.saveDocument("main.tex"));
    expect(result.current.documents["main.tex"].content).toBe("formatted");
    expect(result.current.documents["main.tex"].documentHistory).toBe(history);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledWith("formatted");
    expect(result.current.completionSnapshot("main.tex")!.activeVersion).toBe(
      3,
    );
    expect(mocks.api.lspChangeDocument).toHaveBeenCalledWith(
      "one",
      "main.tex",
      "formatted",
      3,
    );
  });

  it("can save source without formatting when a citation is anchored at its current position", async () => {
    mocks.api.saveDocument.mockResolvedValue({ path: "main.tex", revision: "r2", workspaceRevision: 2 });
    const { result } = renderHook(() =>
      useWorkspace({ ...settings, autoSave: false, formatOnSave: true }, vi.fn()),
    );
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    act(() => result.current.changeDocument("main.tex", "  Unformatted text\n"));
    await act(async () => result.current.saveDocument("main.tex", { preserveText: true }));
    expect(mocks.api.formatDocument).not.toHaveBeenCalled();
    expect(mocks.api.saveDocument).toHaveBeenCalledWith("one", "main.tex", "  Unformatted text\n", "r1");
    expect(result.current.getOpenDocument("main.tex")).toMatchObject({
      content: "  Unformatted text\n", dirty: false, revision: "r2",
    });
  });

  it("tracks unsaved imported buffers, debounced versions, restart epochs and omitted large buffers", async () => {
    mocks.api.readDocument.mockImplementation(async (_workspace, path) => ({ path, content: path === "main.tex" ? "\\input{macros}" : "\\newcommand{\\old}{x}", revision: "r1", workspaceRevision: 1 }));
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    await act(async () => result.current.openDocument("macros.tex"));
    const before = result.current.completionSnapshot("main.tex")!;
    act(() => result.current.changeDocument("macros.tex", "\\newcommand{\\new}{x}"));
    const changed = result.current.completionSnapshot("main.tex")!;
    expect(changed.scope).not.toBe(before.scope);
    expect(changed.buffers).toContainEqual({ path: "macros.tex", version: 2, text: "\\newcommand{\\new}{x}" });
    expect(mocks.api.lspChangeDocument).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.api.lspChangeDocument).toHaveBeenCalledWith("one", "macros.tex", "\\newcommand{\\new}{x}", 2), { timeout: 1000 });
    await waitFor(() => expect(mocks.handlers.has("languageServiceState")).toBe(true));
    act(() => mocks.handlers.get("languageServiceState")?.({ workspaceId: "one", server: "texlab", state: "restarted" }));
    expect(result.current.completionSnapshot("main.tex")!.scope).not.toBe(changed.scope);
    act(() => result.current.changeDocument("macros.tex", "x".repeat(1024 * 1024 + 1)));
    const bounded = result.current.completionSnapshot("main.tex")!;
    expect(bounded.partial).toBe(true);
    expect(bounded.excludedPaths).toContain("macros.tex");
    expect(bounded.documentVersions).toContainEqual({ path: "macros.tex", version: 3 });
    expect(bounded.buffers.some((item) => item.path === "macros.tex")).toBe(false);
    await act(async () => result.current.loadWorkspace(workspace("one")));
    expect(result.current.completionSnapshot("main.tex")).toBeNull();
  });
});

describe("progressive workspace tree", () => {
  const entry = (path: string, kind: TreeEntry["kind"] = "file"): TreeEntry => ({
    path,
    name: path.split("/").at(-1)!,
    kind,
  });
  const page = (entries: TreeEntry[], workspaceRevision = 1, nextCursor: number | null = null): TreePage => ({
    entries,
    nextCursor,
    workspaceRevision,
  });

  it("renders the first page before the rest of a large folder completes", async () => {
    let finishSecond!: (page: unknown) => void;
    mocks.api.listTree
      .mockResolvedValueOnce({
        entries: [
          { path: "chapter-0001.tex", name: "chapter-0001.tex", kind: "file" },
        ],
        nextCursor: 200,
        workspaceRevision: 1,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSecond = resolve;
          }),
      );
    const result = renderHook(() => useWorkspace(settings, vi.fn()));
    let loading!: Promise<void>;
    act(() => {
      loading = result.result.current.loadWorkspace(workspace("large"));
    });
    await waitFor(() => {
      expect(result.result.current.tree.map((entry) => entry.path)).toEqual([
        "chapter-0001.tex",
      ]);
      expect(result.result.current.treeLoading[""]).toBe(true);
    });
    await act(async () => {
      await loading;
    });
    expect(result.result.current.treeLoading[""]).toBe(true);
    await act(async () => {
      finishSecond({
        entries: [
          { path: "chapter-0002.tex", name: "chapter-0002.tex", kind: "file" },
        ],
        nextCursor: null,
        workspaceRevision: 1,
      });
    });
    expect(result.result.current.tree.map((entry) => entry.path)).toEqual([
      "chapter-0001.tex",
      "chapter-0002.tex",
    ]);
    expect(result.result.current.treeLoading[""]).toBeFalsy();
    await act(async () => {
      await result.result.current.ensureTree("");
    });
    expect(mocks.api.listTree).toHaveBeenCalledTimes(2);
  });

  it("drops a late directory page after the folder is collapsed", async () => {
    const result = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => {
      await result.result.current.loadWorkspace(workspace("large"));
    });
    let finish!: (page: unknown) => void;
    mocks.api.listTree.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    act(() => {
      void result.result.current.ensureTree("chapters");
    });
    await waitFor(() =>
      expect(result.result.current.treeLoading.chapters).toBe(true),
    );
    act(() => {
      result.result.current.cancelTreeLoad("chapters");
    });
    await act(async () => {
      finish({
        entries: [
          { path: "chapters/late.tex", name: "late.tex", kind: "file" },
        ],
        nextCursor: null,
        workspaceRevision: 1,
      });
    });
    expect(
      result.result.current.tree.some(
        (entry) => entry.path === "chapters/late.tex",
      ),
    ).toBe(false);
    expect(result.result.current.treeLoading.chapters).toBe(false);
  });

  it("keeps an expanded branch when a later page of its parent arrives", async () => {
    let finishParent!: (nextPage: TreePage) => void;
    mocks.api.listTree
      .mockResolvedValueOnce(page([entry("chapters", "directory")], 1, 200))
      .mockImplementationOnce(() => new Promise((resolve) => { finishParent = resolve; }))
      .mockResolvedValueOnce(page([entry("chapters/first.tex")]));
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => {
      result.current.setExpanded((old) => ({ ...old, chapters: true }));
      await result.current.ensureTree("chapters");
    });
    expect(result.current.tree.map(({ path }) => path)).toContain("chapters/first.tex");
    await act(async () => finishParent(page([entry("main.tex")])));
    expect(result.current.tree.map(({ path }) => path)).toEqual([
      "chapters", "main.tex", "chapters/first.tex",
    ]);
    expect(result.current.expanded.chapters).toBe(true);
  });

  it("retains existing rows and nested branches while a refresh reads its replacement", async () => {
    const chapters = entry("chapters", "directory");
    const appendix = entry("chapters/appendix", "directory");
    const existing = entry("chapters/old.tex");
    const nested = entry("chapters/appendix/tables.tex");
    mocks.api.listTree
      .mockResolvedValueOnce(page([chapters]))
      .mockResolvedValueOnce(page([appendix, existing]))
      .mockResolvedValueOnce(page([nested]));
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => {
      result.current.setExpanded({ "": true, chapters: true, "chapters/appendix": true });
      await result.current.ensureTree("chapters");
    });
    const before = result.current.tree;
    let finish!: (nextPage: TreePage) => void;
    mocks.api.listTree
      .mockResolvedValueOnce(page([appendix], 2, 200))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let refreshing!: Promise<void>;
    act(() => { refreshing = result.current.refreshTree("chapters"); });
    await waitFor(() => expect(mocks.api.listTree).toHaveBeenLastCalledWith("one", "chapters", 200));
    expect(result.current.tree).toBe(before);
    expect(result.current.treeLoading.chapters).toBe(false);
    const replacement = entry("chapters/new.tex");
    await act(async () => {
      finish(page([replacement], 2));
      await refreshing;
    });
    expect(result.current.tree).toEqual([chapters, appendix, replacement, nested]);
    expect(result.current.tree.at(-1)).toBe(nested);
    expect(result.current.expanded["chapters/appendix"]).toBe(true);
  });

  it("restarts pagination when two pages describe different workspace revisions", async () => {
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    mocks.api.listTree.mockClear();
    mocks.api.listTree
      .mockResolvedValueOnce(page([entry("older.tex")], 1, 200))
      .mockResolvedValueOnce(page([entry("unmatched.tex")], 2))
      .mockResolvedValueOnce(page([entry("current.tex")], 2));
    await act(async () => result.current.refreshTree(""));
    expect(mocks.api.listTree.mock.calls).toEqual([
      ["one", "", 0], ["one", "", 200], ["one", "", 0],
    ]);
    expect(result.current.tree.map(({ path }) => path)).toEqual(["current.tex"]);
  });

  it("drops a pending page when the workspace watcher removes its folder", async () => {
    let finish!: (nextPage: TreePage) => void;
    const main = entry("main.tex");
    mocks.api.listTree
      .mockResolvedValueOnce(page([entry("chapters", "directory"), main]))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(page([main], 2));
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    act(() => {
      result.current.setExpanded((old) => ({ ...old, chapters: true }));
      void result.current.ensureTree("chapters");
    });
    await act(async () => mocks.handlers.get("treeChanged")?.({
      workspaceId: "one",
      workspaceRevision: 2,
      paths: ["chapters"],
    }));
    await act(async () => finish(page([entry("chapters/deleted.tex")])));
    expect(result.current.tree).toEqual([main]);
    expect(result.current.expanded.chapters).toBeUndefined();
    expect(result.current.treeLoading.chapters).toBeUndefined();
    expect(mocks.api.listTree).toHaveBeenCalledTimes(3);
    expect(report).not.toHaveBeenCalled();
  });

  it("refreshes only affected visible directories and reloads hidden children when reopened", async () => {
    mocks.api.listTree
      .mockResolvedValueOnce(page([entry("chapters", "directory"), entry("images", "directory")]))
      .mockResolvedValueOnce(page([entry("chapters/old.tex")]))
      .mockResolvedValueOnce(page([entry("images/old.png")]));
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => {
      result.current.setExpanded({ "": true, chapters: true, images: true });
      await result.current.ensureTree("chapters");
      await result.current.ensureTree("images");
    });
    act(() => result.current.setExpanded((old) => ({ ...old, images: false })));
    mocks.api.listTree.mockClear();
    mocks.api.listTree.mockResolvedValueOnce(page([entry("chapters/new.tex")], 2));
    await act(async () => mocks.handlers.get("treeChanged")?.({
      workspaceId: "one",
      workspaceRevision: 2,
      paths: ["chapters/new.tex", "images/new.png"],
    }));
    expect(mocks.api.listTree.mock.calls).toEqual([["one", "chapters", 0]]);
    expect(result.current.tree.map(({ path }) => path)).toEqual([
      "chapters", "images", "chapters/new.tex", "images/old.png",
    ]);
    mocks.api.listTree.mockResolvedValueOnce(page([entry("images/new.png")], 2));
    await act(async () => {
      result.current.setExpanded((old) => ({ ...old, images: true }));
      await result.current.ensureTree("images");
    });
    expect(result.current.tree.map(({ path }) => path)).toEqual([
      "chapters", "images", "chapters/new.tex", "images/new.png",
    ]);
  });
});

describe("workspace document state", () => {
  it("keeps a newer edit dirty and recoverable when an earlier save finishes", async () => {
    let resolveSave!: (value: unknown) => void;
    mocks.api.saveDocument.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    act(() => result.current.changeDocument("main.tex", "first"));
    let save!: Promise<void>;
    act(() => {
      save = result.current.saveDocument("main.tex");
    });
    act(() => result.current.changeDocument("main.tex", "second"));
    await act(async () => {
      resolveSave({ path: "main.tex", revision: "r2", workspaceRevision: 2 });
      await save;
    });
    expect(result.current.documents["main.tex"].content).toBe("second");
    expect(result.current.documents["main.tex"].dirty).toBe(true);
    expect(mocks.api.clearRecovery).not.toHaveBeenCalled();
  });

  it("requires an explicit save choice before a dirty manual build", async () => {
    mocks.api.saveDocument.mockResolvedValue({
      path: "main.tex",
      revision: "r2",
      workspaceRevision: 2,
    });
    mocks.api.startBuild.mockResolvedValue({
      buildId: "saved-build",
      state: "queued",
    });
    mocks.api.getBuild.mockResolvedValue({
      buildId: "saved-build",
      workspaceId: "one",
      target: "pdf",
      workspaceRevision: 2,
      state: "succeeded",
      log: "",
      diagnostics: [],
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    act(() => result.current.changeDocument("main.tex", "pending text"));
    await act(async () => result.current.startBuild("pdf", "manual"));
    expect(result.current.buildSaveRequest).toBe("pdf");
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    await act(async () =>
      result.current.startBuild("pdf", "manual", undefined, true),
    );
    expect(mocks.api.saveDocument).toHaveBeenCalledWith(
      "one",
      "main.tex",
      "pending text",
      "r1",
    );
    expect(mocks.api.startBuild).toHaveBeenCalled();
  });

  it("keeps a dirty tab and recovery unless discard was explicitly chosen", async () => {
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    act(() => result.current.changeDocument("main.tex", "draft"));
    await act(async () =>
      expect(await result.current.closeDocument("main.tex")).toBe(false),
    );
    expect(result.current.documents["main.tex"]?.content).toBe("draft");
    expect(mocks.api.clearRecovery).not.toHaveBeenCalled();
    await act(async () =>
      expect(await result.current.closeDocument("main.tex", true)).toBe(true),
    );
    expect(result.current.documents["main.tex"]).toBeUndefined();
    expect(mocks.api.clearRecovery).toHaveBeenCalledWith("one", "main.tex");
  });

  it("retains every buffer and restores recovery if a bulk discard cannot finish", async () => {
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    mocks.api.readDocument.mockResolvedValueOnce({
      path: "chapter.tex", content: "chapter", revision: "chapter-1", workspaceRevision: 1,
    });
    await act(async () => result.current.openDocument("chapter.tex"));
    act(() => {
      result.current.changeDocument("main.tex", "main draft");
      result.current.changeDocument("chapter.tex", "chapter draft");
    });
    mocks.api.clearRecovery.mockResolvedValueOnce({ cleared: true }).mockRejectedValueOnce(new Error("Recovery write blocked"));

    await act(async () => {
      await expect(result.current.closeDocuments(["main.tex", "chapter.tex"], true))
        .rejects.toThrow("Recovery write blocked");
    });
    expect(result.current.tabs).toEqual(["main.tex", "chapter.tex"]);
    expect(result.current.documents["main.tex"].content).toBe("main draft");
    expect(result.current.documents["chapter.tex"].content).toBe("chapter draft");
    expect(mocks.api.storeRecovery).toHaveBeenCalledWith("one", "main.tex", "main draft");
    expect(mocks.api.storeRecovery).toHaveBeenCalledWith("one", "chapter.tex", "chapter draft");
  });

  it("drops a read from a workspace that has been replaced", async () => {
    let resolveRead!: (value: unknown) => void;
    mocks.api.readDocument.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    let opening!: Promise<"opened" | "binary" | "error">;
    act(() => {
      opening = result.current.openDocument("main.tex");
    });
    await act(async () => result.current.loadWorkspace(workspace("two")));
    await act(async () => {
      resolveRead({
        path: "main.tex",
        content: "old project",
        revision: "r1",
        workspaceRevision: 1,
      });
      await opening;
    });
    expect(result.current.workspace?.workspaceId).toBe("two");
    expect(result.current.tabs).toEqual([]);
  });

  it("keeps the first open buffer and its history across overlapping reads", async () => {
    type ReadResult = Awaited<ReturnType<typeof import("../bridge").api.readDocument>>;
    let finishRead!: (value: ReadResult) => void;
    mocks.api.readDocument
      .mockImplementationOnce(() => new Promise<ReadResult>((resolve) => { finishRead = resolve; }))
      .mockResolvedValueOnce({ path: "main.tex", content: "current disk", revision: "r2", workspaceRevision: 2 });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    let pending!: ReturnType<typeof result.current.openDocument>;
    act(() => { pending = result.current.openDocument("main.tex"); });
    await act(async () => result.current.openDocument("main.tex"));
    const history = result.current.documents["main.tex"].documentHistory;
    expect(history).toBeDefined();
    act(() => result.current.changeDocument("main.tex", "edited after opening"));
    await act(async () => {
      finishRead({ path: "main.tex", content: "older disk", revision: "r1", workspaceRevision: 1 });
      expect(await pending).toBe("opened");
    });
    expect(result.current.documents["main.tex"]).toMatchObject({ content: "edited after opening", documentHistory: history });
    expect(result.current.documents["main.tex"].documentHistory).toBe(history);
    expect(mocks.api.lspOpenDocument).toHaveBeenCalledOnce();
  });

  it("keeps one history for the lifetime of an open buffer", async () => {
    mocks.api.saveDocument.mockResolvedValue({ path: "main.tex", revision: "r2", workspaceRevision: 2 });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    const initial = result.current.documents["main.tex"].documentHistory;
    expect(initial).toBeDefined();
    act(() => result.current.changeDocument("main.tex", "draft"));
    await act(async () => result.current.saveDocument("main.tex"));
    expect(result.current.documents["main.tex"].documentHistory).toBe(initial);
    await act(async () => expect(await result.current.closeDocument("main.tex")).toBe(true));
    expect(result.current.documents["main.tex"]).toBeUndefined();
    await act(async () => result.current.openDocument("main.tex"));
    const reopened = result.current.documents["main.tex"].documentHistory;
    expect(reopened).toBeDefined();
    expect(reopened).not.toBe(initial);
    await act(async () => result.current.loadWorkspace(workspace("two")));
    await act(async () => result.current.openDocument("main.tex"));
    expect(result.current.documents["main.tex"].documentHistory).not.toBe(reopened);
  });

  it("reloads a clean external edit without triggering a save", async () => {
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    await waitFor(() =>
      expect(mocks.handlers.has("externalDocumentChanged")).toBe(true),
    );
    const history = result.current.documents["main.tex"].documentHistory;
    act(() => mocks.handlers.get("externalDocumentChanged")?.({
      workspaceId: "one", path: "main.tex", diskRevision: "r1", content: "disk",
    }));
    expect(result.current.documents["main.tex"].documentHistory).toBe(history);
    act(() =>
      mocks.handlers.get("externalDocumentChanged")?.({
        workspaceId: "one",
        path: "main.tex",
        diskRevision: "r2",
        content: "outside",
      }),
    );
    expect(result.current.documents["main.tex"].content).toBe("outside");
    expect(result.current.documents["main.tex"].dirty).toBe(false);
    expect(result.current.documents["main.tex"].documentHistory).not.toBe(history);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    mocks.api.saveDocument.mockResolvedValue({
      path: "main.tex",
      revision: "r3",
      workspaceRevision: 3,
    });
    act(() => result.current.changeDocument("main.tex", "after outside"));
    await act(async () => result.current.saveDocument("main.tex"));
    expect(mocks.api.saveDocument).toHaveBeenCalledWith(
      "one",
      "main.tex",
      "after outside",
      "r2",
    );
  });

  it("advances the workspace revision after an external tree change", async () => {
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await waitFor(() => expect(mocks.handlers.has("treeChanged")).toBe(true));
    act(() =>
      mocks.handlers.get("treeChanged")?.({
        workspaceId: "one",
        workspaceRevision: 9,
      }),
    );
    expect(result.current.workspace?.workspaceRevision).toBe(9);
  });

  it("does not mark a current preview stale for duplicate or older tree notifications", async () => {
    mocks.api.getArtifact.mockResolvedValue({
      artifactId: "a",
      buildId: "b",
      target: "pdf",
      mimeType: "application/pdf",
      dataBase64: "",
      byteLength: 0,
      assets: {},
      workspaceRevision: 1,
      stale: false,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.refreshArtifact("pdf"));
    await waitFor(() => expect(mocks.handlers.has("treeChanged")).toBe(true));
    act(() =>
      mocks.handlers.get("treeChanged")?.({
        workspaceId: "one",
        workspaceRevision: 1,
      }),
    );
    expect(result.current.artifacts.pdf?.stale).toBe(false);
    act(() =>
      mocks.handlers.get("treeChanged")?.({
        workspaceId: "one",
        workspaceRevision: 0,
      }),
    );
    expect(result.current.artifacts.pdf?.stale).toBe(false);
  });

  it("keeps a missing-file recovery visible until it is safely saved under a new path", async () => {
    mocks.api.listRecovery.mockResolvedValue({
      buffers: [
        { path: "removed.tex", content: "unsaved formula", savedAt: "now" },
      ],
    });
    mocks.api.readDocument.mockImplementation(
      async (_workspace: string, path: string) => {
        if (path === "removed.tex")
          throw {
            code: "FILE_NOT_FOUND",
            localizationKey: "fileNotFound",
            retryable: false,
          };
        return {
          path,
          content: "unsaved formula",
          revision: "new",
          workspaceRevision: 2,
        };
      },
    );
    mocks.api.createEntry
      .mockRejectedValueOnce(new Error("already exists"))
      .mockResolvedValueOnce({ workspaceRevision: 2 });
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    expect(result.current.missingRecovery).toMatchObject([
      { path: "removed.tex", content: "unsaved formula" },
    ]);
    const beforeRestore = report.mock.calls.length;
    await act(async () =>
      expect(await result.current.openDocument("removed.tex")).toBe("error"),
    );
    expect(report).toHaveBeenCalledTimes(beforeRestore);
    expect(
      mocks.api.readDocument.mock.calls.filter(([, path]) => path === "removed.tex"),
    ).toHaveLength(1);
    await act(async () => {
      await expect(
        result.current.restoreMissingRecovery("removed.tex", "restored.tex"),
      ).rejects.toThrow("already exists");
    });
    expect(mocks.api.clearRecovery).not.toHaveBeenCalled();
    expect(result.current.missingRecovery).toHaveLength(1);
    await act(async () =>
      result.current.restoreMissingRecovery("removed.tex", "restored.tex"),
    );
    expect(mocks.api.createEntry).toHaveBeenCalledWith(
      "one",
      "restored.tex",
      "file",
      "unsaved formula",
    );
    expect(mocks.api.clearRecovery).toHaveBeenCalledWith("one", "removed.tex");
    expect(result.current.missingRecovery).toEqual([]);
    expect(result.current.documents["restored.tex"].content).toBe(
      "unsaved formula",
    );
  });

  it("preserves an edit made while a reviewed transaction is pending", async () => {
    let resolveApply!: (value: unknown) => void;
    mocks.api.applyChanges.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveApply = resolve;
        }),
    );
    mocks.api.readDocument
      .mockResolvedValueOnce({
        path: "main.tex",
        content: "disk",
        revision: "r1",
        workspaceRevision: 1,
      })
      .mockResolvedValueOnce({
        path: "main.tex",
        content: "reviewed",
        revision: "r2",
        workspaceRevision: 2,
      });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    let applying!: Promise<void>;
    act(() => {
      applying = result.current.applyReview([
        {
          path: "main.tex",
          before: "disk",
          after: "reviewed",
          expectedRevision: "r1",
        },
      ]);
    });
    act(() => result.current.changeDocument("main.tex", "new typing"));
    await act(async () => {
      resolveApply({ workspaceRevision: 2 });
      await applying;
    });
    expect(result.current.documents["main.tex"].content).toBe("new typing");
    expect(result.current.documents["main.tex"].dirty).toBe(true);
    expect(result.current.documents["main.tex"].conflict?.diskContent).toBe(
      "reviewed",
    );
  });

  it("serializes saves for the same file and uses the newer disk revision", async () => {
    let resolveFirst!: (value: unknown) => void;
    mocks.api.saveDocument
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        path: "main.tex",
        revision: "r3",
        workspaceRevision: 3,
      });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    act(() => result.current.changeDocument("main.tex", "first"));
    let first!: Promise<void>, second!: Promise<void>;
    act(() => {
      first = result.current.saveDocument("main.tex");
    });
    act(() => result.current.changeDocument("main.tex", "second"));
    act(() => {
      second = result.current.saveDocument("main.tex");
    });
    await act(async () => {
      resolveFirst({ path: "main.tex", revision: "r2", workspaceRevision: 2 });
      await Promise.all([first, second]);
    });
    expect(mocks.api.saveDocument).toHaveBeenCalledTimes(2);
    expect(mocks.api.saveDocument.mock.calls[1][3]).toBe("r2");
    expect(result.current.documents["main.tex"].dirty).toBe(false);
  });

  it("ignores artifact and config responses from a previous workspace session", async () => {
    let resolveArtifact!: (value: unknown) => void;
    let resolveConfig!: (value: unknown) => void;
    mocks.api.getArtifact.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveArtifact = resolve;
        }),
    );
    mocks.api.setProjectConfig.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConfig = resolve;
        }),
    );
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    let loading!: Promise<boolean>, configuring!: Promise<void>;
    act(() => {
      loading = result.current.refreshArtifact("pdf");
      configuring = result.current.updateConfig((current) => ({
        ...current,
        mainDocument: "other.tex",
      }));
    });
    await act(async () => result.current.loadWorkspace(workspace("two")));
    await act(async () => {
      resolveArtifact({
        artifactId: "old",
        target: "pdf",
        dataBase64: "x",
        mimeType: "application/pdf",
        stale: false,
        buildId: "b",
        workspaceRevision: 2,
      });
      resolveConfig({
        workspaceRevision: 2,
        projectConfig: { ...projectConfig, mainDocument: "other.tex" },
      });
      await Promise.all([loading, configuring]);
    });
    expect(result.current.workspace?.workspaceId).toBe("two");
    expect(result.current.workspace?.projectConfig.mainDocument).toBe(
      "main.tex",
    );
    expect(result.current.artifacts.pdf).toBeUndefined();
  });

  it("keeps quick edits to different project settings when a write is pending", async () => {
    let finishBibliography!: () => void;
    mocks.api.setProjectConfig
      .mockImplementationOnce((_workspaceId, config) =>
        new Promise((resolve) => {
          finishBibliography = () => resolve({ projectConfig: config, workspaceRevision: 2 });
        }),
      )
      .mockImplementationOnce(async (_workspaceId, config) => ({
        projectConfig: config,
        workspaceRevision: 3,
      }));
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));

    await act(async () => {
      const bibliography = result.current.updateConfig((config) => ({ ...config, bibliographyFile: "sources.bib" }));
      const language = result.current.updateConfig((config) => ({ ...config, documentLanguage: "de-DE" }));
      expect(mocks.api.setProjectConfig).toHaveBeenCalledOnce();
      const closing = result.current.flushForClose("preserve");
      finishBibliography();
      await Promise.all([bibliography, language]);
      expect(await closing).toBe(true);
    });

    expect(mocks.api.setProjectConfig.mock.calls[1][1]).toMatchObject({
      bibliographyFile: "sources.bib",
      documentLanguage: "de-DE",
    });
    expect(result.current.workspace?.projectConfig).toMatchObject({
      bibliographyFile: "sources.bib",
      documentLanguage: "de-DE",
    });
  });

  it("clears an autosave timer when switching workspaces", async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() =>
        useWorkspace(
          { ...settings, autoSave: true, previewIdleMs: 500 },
          vi.fn(),
        ),
      );
      await act(async () => result.current.loadWorkspace(workspace("one")));
      await act(async () => result.current.openDocument("main.tex"));
      act(() => result.current.changeDocument("main.tex", "pending"));
      await act(async () => result.current.loadWorkspace(workspace("two")));
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an earlier build result replace the latest build state or log", async () => {
    let resolveOldBuild!: (value: unknown) => void;
    mocks.api.startBuild
      .mockResolvedValueOnce({ buildId: "old", state: "queued" })
      .mockResolvedValueOnce({ buildId: "new", state: "queued" });
    mocks.api.getBuild.mockImplementation(
      (_workspaceId: string, buildId: string) =>
        buildId === "old"
          ? new Promise((resolve) => {
              resolveOldBuild = resolve;
            })
          : Promise.resolve({
              buildId: "new",
              workspaceId: "one",
              target: "pdf",
              workspaceRevision: 1,
              state: "succeeded",
              log: "new log",
              diagnostics: [],
            }),
    );
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("pdf", "manual"));
    await waitFor(() => expect(mocks.handlers.has("buildFinished")).toBe(true));
    act(() =>
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        target: "pdf",
        buildId: "old",
        workspaceRevision: 1,
        state: "failed",
      }),
    );
    await act(async () => result.current.startBuild("pdf", "manual"));
    act(() =>
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        target: "pdf",
        buildId: "new",
        workspaceRevision: 1,
        state: "succeeded",
      }),
    );
    await waitFor(() => expect(result.current.logs.pdf).toBe("new log"));
    await act(async () => {
      resolveOldBuild({
        buildId: "old",
        workspaceId: "one",
        target: "pdf",
        workspaceRevision: 1,
        state: "failed",
        log: "old log",
        diagnostics: [],
      });
    });
    expect(result.current.logs.pdf).toBe("new log");
    expect(result.current.builds.pdf?.buildId).toBe("new");
  });

  it("reconciles a build that finishes before start_build returns", async () => {
    let resolveStart!: (value: unknown) => void;
    mocks.api.startBuild.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    mocks.api.getBuild.mockResolvedValue({
      buildId: "fast",
      workspaceId: "one",
      target: "pdf",
      workspaceRevision: 1,
      state: "failed",
      log: "make4ht missing",
      diagnostics: [],
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await waitFor(() => expect(mocks.handlers.has("buildFinished")).toBe(true));
    let starting!: Promise<void>;
    act(() => {
      starting = result.current.startBuild("pdf", "manual");
    });
    await waitFor(() => expect(mocks.api.startBuild).toHaveBeenCalled());
    act(() =>
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        target: "pdf",
        buildId: "fast",
        workspaceRevision: 1,
        state: "failed",
      }),
    );
    await act(async () => {
      resolveStart({ buildId: "fast", state: "queued" });
      await starting;
    });
    await waitFor(() =>
      expect(result.current.builds.pdf?.state).toBe("failed"),
    );
    expect(result.current.logs.pdf).toBe("make4ht missing");
  });

  it("shows early running output without an old log and never regresses after finish", async () => {
    let resolveStart!: (value: unknown) => void;
    mocks.api.startBuild
      .mockResolvedValueOnce({ buildId: "old", state: "queued" })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );
    let newReads = 0;
    mocks.api.getBuild.mockImplementation((_workspaceId: string, id: string) =>
      Promise.resolve({
        workspaceId: "one",
        buildId: id,
        target: "html",
        workspaceRevision: 1,
        profileId: "make4ht",
        state:
          id === "old" || ++newReads > 1 ? "failed" : "running",
        log: id === "old" ? "previous failure" : "new live output",
        diagnostics: [],
      }),
    );
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("html", "manual"));
    await waitFor(() => expect(result.current.logs.html).toBe("previous failure"));

    let starting!: Promise<void>;
    act(() => {
      starting = result.current.startBuild("html", "manual");
    });
    await waitFor(() => expect(mocks.api.startBuild).toHaveBeenCalledTimes(2));
    expect(result.current.builds.html?.state).toBe("queued");
    expect(result.current.logs.html).toBe("");
    act(() => {
      mocks.handlers.get("buildProgress")?.({
        workspaceId: "one",
        target: "html",
        buildId: "new",
        workspaceRevision: 1,
        profileId: "make4ht",
        state: "running",
      });
      mocks.handlers.get("buildLog")?.({
        workspaceId: "one",
        buildId: "new",
        workspaceRevision: 1,
        stream: "stdout",
        text: "new live output",
        truncated: false,
      });
    });
    await act(async () => {
      resolveStart({ buildId: "new", state: "queued" });
      await starting;
    });
    expect(result.current.builds.html?.state).toBe("running");
    expect(result.current.logs.html).toBe("new live output");

    act(() => {
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        target: "html",
        buildId: "new",
        workspaceRevision: 1,
        profileId: "make4ht",
        state: "failed",
      });
      mocks.handlers.get("buildProgress")?.({
        workspaceId: "one",
        target: "html",
        buildId: "new",
        workspaceRevision: 1,
        profileId: "make4ht",
        state: "running",
      });
      mocks.handlers.get("buildLog")?.({
        workspaceId: "one",
        buildId: "new",
        workspaceRevision: 1,
        stream: "stderr",
        text: "late text",
        truncated: false,
      });
    });
    await waitFor(() => expect(result.current.builds.html?.state).toBe("failed"));
    expect(result.current.logs.html).toBe("new live output");
  });

  it("ends the provisional queued state when start_build rejects", async () => {
    mocks.api.startBuild.mockRejectedValue({
      code: "TOOL_MISSING",
      detail: "make4ht unavailable",
    });
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("html", "manual"));
    expect(result.current.builds.html?.state).toBe("failed");
    expect(result.current.logs.html).toBe("");
    expect(report).toHaveBeenCalled();
  });

  it("keeps terminal state when an earlier running snapshot resolves late", async () => {
    let resolveRunning!: (value: unknown) => void;
    mocks.api.startBuild.mockResolvedValue({ buildId: "race", state: "queued" });
    mocks.api.getBuild
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRunning = resolve;
          }),
      )
      .mockResolvedValue({
        workspaceId: "one",
        buildId: "race",
        target: "html",
        workspaceRevision: 1,
        profileId: "make4ht",
        state: "failed",
        log: "terminal failure",
        diagnostics: [],
      });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("html", "manual"));
    await waitFor(() => expect(mocks.api.getBuild).toHaveBeenCalledTimes(1));
    act(() =>
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        target: "html",
        buildId: "race",
        workspaceRevision: 1,
        profileId: "make4ht",
        state: "failed",
      }),
    );
    await waitFor(() => expect(result.current.logs.html).toBe("terminal failure"));
    await act(async () => {
      resolveRunning({
        workspaceId: "one",
        buildId: "race",
        target: "html",
        workspaceRevision: 1,
        profileId: "make4ht",
        state: "running",
        log: "outdated partial log",
        diagnostics: [],
      });
    });
    expect(result.current.builds.html?.state).toBe("failed");
    expect(result.current.logs.html).toBe("terminal failure");
  });

  it("does not duplicate a delayed live chunk already present in a running snapshot", async () => {
    mocks.api.startBuild.mockResolvedValue({ buildId: "stream", state: "queued" });
    mocks.api.getBuild.mockResolvedValue({
      workspaceId: "one",
      buildId: "stream",
      target: "html",
      workspaceRevision: 1,
      profileId: "make4ht",
      state: "running",
      log: "AB",
      logSequence: 2,
      diagnostics: [],
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("html", "manual"));
    await waitFor(() => expect(result.current.logs.html).toBe("AB"));
    act(() => {
      mocks.handlers.get("buildLog")?.({
        workspaceId: "one",
        buildId: "stream",
        workspaceRevision: 1,
        stream: "stdout",
        sequence: 2,
        text: "B",
        truncated: false,
      });
      mocks.handlers.get("buildLog")?.({
        workspaceId: "one",
        buildId: "stream",
        workspaceRevision: 1,
        stream: "stdout",
        sequence: 3,
        text: "C",
        truncated: false,
      });
    });
    expect(result.current.logs.html).toBe("ABC");
  });

  it("keeps build stages in log order across early events, snapshots, and completion", async () => {
    let resolveStart!: (value: { buildId: string; state: "queued" }) => void;
    mocks.api.startBuild.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStart = resolve;
    }));
    const build = {
      workspaceId: "one",
      buildId: "stages",
      target: "pdf",
      workspaceRevision: 1,
      profileId: "latexmk:pdflatex",
    } as const;
    const phase = (logSequence: number, stage?: BuildStage): BuildEvent => ({
      ...build, state: "running", logSequence, stage,
    });
    const finished = { ...build, state: "canceled" } as const;
    mocks.api.getBuild
      .mockResolvedValue({ ...finished, log: "", diagnostics: [] })
      .mockResolvedValueOnce({
        ...phase(1, { phase: "typesetting", pass: 1 }),
        log: "first pass", diagnostics: [],
      });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    let starting!: Promise<void>;
    act(() => { starting = result.current.startBuild("pdf", "manual"); });
    await waitFor(() => expect(mocks.api.startBuild).toHaveBeenCalledOnce());
    const sendPhase = (event: BuildEvent) => mocks.handlers.get("buildProgress")?.(event);
    act(() => {
      sendPhase(phase(3, { phase: "bibliography", pass: 1 }));
      sendPhase(phase(2, { phase: "typesetting", pass: 1 }));
    });
    await act(async () => {
      resolveStart({ buildId: build.buildId, state: "queued" });
      await starting;
    });
    expect(result.current.builds.pdf?.stage).toEqual({ phase: "bibliography", pass: 1 });
    act(() => {
      sendPhase(phase(5, { phase: "typesetting", pass: 2 }));
      sendPhase(phase(4, { phase: "indexing", pass: 1 }));
      sendPhase(phase(6));
    });
    expect(result.current.builds.pdf).toMatchObject({
      state: "running", logSequence: 5, stage: { phase: "typesetting", pass: 2 },
    });
    await act(async () => {
      mocks.handlers.get("buildFinished")?.(finished);
      sendPhase(phase(7, { phase: "typesetting", pass: 3 }));
    });
    expect(result.current.builds.pdf?.state).toBe("canceled");
    expect(result.current.builds.pdf?.stage).toBeUndefined();
  });

  it("repairs a missing live-log sequence and build stage from a bounded snapshot", async () => {
    mocks.api.startBuild.mockResolvedValue({ buildId: "gap", state: "queued" });
    const snapshot = (log: string, logSequence: number, stage: BuildStage) => ({
      workspaceId: "one",
      buildId: "gap",
      target: "pdf",
      workspaceRevision: 1,
      profileId: "latexmk:pdflatex",
      state: "running",
      log,
      logSequence,
      stage,
      diagnostics: [],
    });
    mocks.api.getBuild
      .mockResolvedValueOnce(snapshot("A", 1, { phase: "typesetting", pass: 1 }))
      .mockResolvedValueOnce(snapshot("ABC", 3, { phase: "bibliography", pass: 1 }));
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("pdf", "manual"));
    await waitFor(() => expect(result.current.logs.pdf).toBe("A"));
    expect(result.current.builds.pdf?.stage).toEqual({ phase: "typesetting", pass: 1 });
    act(() =>
      mocks.handlers.get("buildLog")?.({
        workspaceId: "one",
        buildId: "gap",
        workspaceRevision: 1,
        stream: "stdout",
        sequence: 3,
        text: "C",
        truncated: false,
      }),
    );
    await waitFor(() => expect(result.current.logs.pdf).toBe("ABC"));
    expect(result.current.builds.pdf?.stage).toEqual({ phase: "bibliography", pass: 1 });
    act(() =>
      mocks.handlers.get("buildLog")?.({
        workspaceId: "one",
        buildId: "gap",
        workspaceRevision: 1,
        stream: "stdout",
        sequence: 2,
        text: "B",
        truncated: false,
      }),
    );
    expect(result.current.logs.pdf).toBe("ABC");
  });

  it("shows unsafe MiKTeX policy failure without offering package installation", async () => {
    mocks.api.startBuild.mockResolvedValue({ buildId: "policy", state: "queued" });
    mocks.api.getBuild.mockResolvedValue({
      workspaceId: "one",
      buildId: "policy",
      target: "html",
      workspaceRevision: 1,
      profileId: "make4ht",
      state: "failed",
      errorCode: "PACKAGE_POLICY_UNSAFE",
      missingPackage: "babel-german",
      log: "blocked by selected package policy",
      diagnostics: [],
    });
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("html", "manual"));
    await waitFor(() =>
      expect(result.current.builds.html?.errorCode).toBe("PACKAGE_POLICY_UNSAFE"),
    );
    expect(result.current.packageRequest).toBeNull();
    expect(mocks.api.preparePackageInstall).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        report.mock.calls.some(([message]) => message.includes("MiKTeX Console")),
      ).toBe(true),
    );
  });

  it("shows the MiKTeX Perl setup error and retains the last good PDF", async () => {
    mocks.api.getArtifact.mockResolvedValue({
      artifactId: "good",
      target: "pdf",
      dataBase64: "pdf",
      mimeType: "application/pdf",
      stale: false,
      buildId: "good-build",
      workspaceRevision: 1,
    });
    mocks.api.startBuild.mockResolvedValue({ buildId: "perl-build", state: "queued" });
    mocks.api.getBuild.mockResolvedValue({
      workspaceId: "one",
      buildId: "perl-build",
      target: "pdf",
      workspaceRevision: 1,
      profileId: "latexmk:pdflatex",
      state: "failed",
      errorCode: "MIKTEX_PERL_MISSING",
      log: "MiKTeX could not find the script engine 'perl' which is required to execute 'latexmk'.",
      diagnostics: [],
    });
    const report = vi.fn();
    const { result } = renderHook(() => useWorkspace(settings, report));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.refreshArtifact("pdf"));
    await act(async () => result.current.startBuild("pdf", "manual"));
    act(() =>
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        buildId: "perl-build",
        workspaceRevision: 1,
        target: "pdf",
        profileId: "latexmk:pdflatex",
        state: "failed",
        errorCode: "MIKTEX_PERL_MISSING",
      }),
    );
    await waitFor(() =>
      expect(result.current.builds.pdf?.errorCode).toBe("MIKTEX_PERL_MISSING"),
    );
    expect(result.current.artifacts.pdf?.artifactId).toBe("good");
    expect(result.current.packageRequest).toBeNull();
    expect(mocks.api.preparePackageInstall).not.toHaveBeenCalled();
    expect(report.mock.calls.some(([message]) => message.includes("Perl"))).toBe(true);
  });

  it("uses the accepted disk revision for the next save after a conflict", async () => {
    mocks.api.saveDocument.mockResolvedValue({
      path: "main.tex",
      revision: "r3",
      workspaceRevision: 3,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    const history = result.current.documents["main.tex"].documentHistory;
    act(() => result.current.changeDocument("main.tex", "mine"));
    await waitFor(() =>
      expect(mocks.handlers.has("externalDocumentChanged")).toBe(true),
    );
    act(() =>
      mocks.handlers.get("externalDocumentChanged")?.({
        workspaceId: "one",
        path: "main.tex",
        diskRevision: "r2",
        content: "theirs",
      }),
    );
    expect(result.current.documents["main.tex"].documentHistory).toBe(history);
    await act(async () => result.current.resolveConflict("main.tex", false));
    expect(result.current.documents["main.tex"].documentHistory).not.toBe(history);
    act(() => result.current.changeDocument("main.tex", "new edit"));
    await act(async () => result.current.saveDocument("main.tex"));
    expect(mocks.api.saveDocument).toHaveBeenCalledWith(
      "one",
      "main.tex",
      "new edit",
      "r2",
    );
  });

  it("uses its own resolved revision for the next save after keeping mine", async () => {
    mocks.api.saveDocument
      .mockResolvedValueOnce({
        path: "main.tex",
        revision: "r3",
        workspaceRevision: 3,
      })
      .mockResolvedValueOnce({
        path: "main.tex",
        revision: "r4",
        workspaceRevision: 4,
      });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    const history = result.current.documents["main.tex"].documentHistory;
    act(() => result.current.changeDocument("main.tex", "mine"));
    await waitFor(() =>
      expect(mocks.handlers.has("externalDocumentChanged")).toBe(true),
    );
    act(() =>
      mocks.handlers.get("externalDocumentChanged")?.({
        workspaceId: "one",
        path: "main.tex",
        diskRevision: "r2",
        content: "theirs",
      }),
    );
    await act(async () => result.current.resolveConflict("main.tex", true));
    expect(result.current.documents["main.tex"].documentHistory).toBe(history);
    expect(result.current.workspace?.workspaceRevision).toBe(3);
    act(() => result.current.changeDocument("main.tex", "my next edit"));
    await act(async () => result.current.saveDocument("main.tex"));
    expect(mocks.api.saveDocument).toHaveBeenLastCalledWith(
      "one",
      "main.tex",
      "my next edit",
      "r3",
    );
  });

  it("retains the last good artifact and marks it stale after an edit and failed build", async () => {
    mocks.api.getArtifact.mockResolvedValue({
      artifactId: "good",
      target: "pdf",
      dataBase64: "pdf",
      mimeType: "application/pdf",
      stale: false,
      buildId: "good-build",
      workspaceRevision: 1,
    });
    mocks.api.startBuild.mockResolvedValue({
      buildId: "bad-build",
      state: "queued",
    });
    mocks.api.getBuild.mockResolvedValue({
      buildId: "bad-build",
      workspaceId: "one",
      target: "pdf",
      workspaceRevision: 1,
      state: "failed",
      log: "error",
      diagnostics: [],
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.refreshArtifact("pdf"));
    expect(result.current.artifacts.pdf?.stale).toBe(false);
    await act(async () => result.current.openDocument("main.tex"));
    await act(async () => result.current.startBuild("pdf", "manual"));
    act(() => result.current.changeDocument("main.tex", "edited"));
    expect(result.current.artifacts.pdf?.artifactId).toBe("good");
    expect(result.current.artifacts.pdf?.stale).toBe(true);
    act(() =>
      mocks.handlers.get("buildFinished")?.({
        workspaceId: "one",
        target: "pdf",
        buildId: "bad-build",
        workspaceRevision: 1,
        state: "failed",
      }),
    );
    expect(result.current.artifacts.pdf?.artifactId).toBe("good");
    expect(result.current.artifacts.pdf?.stale).toBe(true);
  });

  it("uses the reviewed file revision when typing and saving after apply", async () => {
    mocks.api.applyChanges.mockResolvedValue({ workspaceRevision: 2 });
    mocks.api.readDocument
      .mockResolvedValueOnce({
        path: "main.tex",
        content: "disk",
        revision: "r1",
        workspaceRevision: 1,
      })
      .mockResolvedValueOnce({
        path: "main.tex",
        content: "reviewed",
        revision: "r2",
        workspaceRevision: 2,
      });
    mocks.api.saveDocument.mockResolvedValue({
      path: "main.tex",
      revision: "r3",
      workspaceRevision: 3,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    await act(async () =>
      result.current.applyReview([
        {
          path: "main.tex",
          before: "disk",
          after: "reviewed",
          expectedRevision: "r1",
        },
      ]),
    );
    expect(mocks.api.readDocument).toHaveBeenCalledTimes(2);
    expect(result.current.documents["main.tex"].revision).toBe("r2");
    act(() => result.current.changeDocument("main.tex", "reviewed and edited"));
    await act(async () => result.current.saveDocument("main.tex"));
    expect(mocks.api.saveDocument).toHaveBeenCalledWith(
      "one",
      "main.tex",
      "reviewed and edited",
      "r2",
    );
  });

  it("remaps an open source tab and its save precondition after a reviewed move", async () => {
    mocks.api.readDocument.mockImplementation(
      (_workspaceId: string, path: string) =>
        Promise.resolve({
          path,
          content: path === "new.tex" ? "moved" : "disk",
          revision: path === "new.tex" ? "r2" : "r1",
          workspaceRevision: 2,
        }),
    );
    mocks.api.saveDocument.mockResolvedValue({
      path: "new.tex",
      revision: "r3",
      workspaceRevision: 3,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    await act(async () => result.current.remapOpenPaths("main.tex", "new.tex"));
    expect(result.current.tabs).toEqual(["new.tex"]);
    expect(result.current.active).toBe("new.tex");
    expect(result.current.documents["main.tex"]).toBeUndefined();
    act(() => result.current.changeDocument("new.tex", "moved and edited"));
    await act(async () => result.current.saveDocument("new.tex"));
    expect(mocks.api.saveDocument).toHaveBeenCalledWith(
      "one",
      "new.tex",
      "moved and edited",
      "r2",
    );
  });

  it("flushes the newest recovery text before an immediate close", async () => {
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.openDocument("main.tex"));
    act(() => result.current.changeDocument("main.tex", "last keystroke"));
    await act(async () =>
      expect(await result.current.flushForClose("preserve")).toBe(true),
    );
    expect(mocks.api.storeRecovery).toHaveBeenCalledWith(
      "one",
      "main.tex",
      "last keystroke",
    );
  });

  it("preserves a second file that becomes dirty while a recovery write is pending", async () => {
    let finishRecovery!: () => void;
    mocks.api.storeRecovery.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishRecovery = resolve; }),
    );
    mocks.api.readDocument.mockImplementation(async (_workspaceId, path) => ({
      path, content: "disk", revision: "r1", workspaceRevision: 1,
    }));
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => {
      await result.current.openDocument("main.tex");
      await result.current.openDocument("chapter.tex");
    });
    act(() => result.current.changeDocument("main.tex", "first draft"));

    let closing!: Promise<boolean>;
    await act(async () => {
      closing = result.current.flushForClose("preserve");
      await vi.waitFor(() => expect(mocks.api.storeRecovery).toHaveBeenCalledOnce());
    });
    act(() => result.current.changeDocument("chapter.tex", "new chapter edit"));
    await act(async () => {
      finishRecovery();
      expect(await closing).toBe(true);
    });

    expect(mocks.api.storeRecovery).toHaveBeenCalledWith(
      "one",
      "chapter.tex",
      "new chapter edit",
    );
  });

  it("keeps recovered text dirty when saved session tabs reopen against changed disk", async () => {
    mocks.api.listRecovery.mockResolvedValue({
      buffers: [
        {
          path: "main.tex",
          content: "Unsaved local recovery verification.",
          savedAt: "now",
        },
      ],
    });
    mocks.api.readDocument.mockResolvedValue({
      path: "main.tex",
      content: "Concurrent external verification.",
      revision: "disk-r2",
      workspaceRevision: 2,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => {
      await result.current.loadWorkspace(workspace("one"));
      await result.current.openDocument("main.tex");
    });
    expect(mocks.api.readDocument).toHaveBeenCalledTimes(1);
    expect(result.current.documents["main.tex"]).toMatchObject({
      content: "Unsaved local recovery verification.",
      dirty: true,
      recovered: true,
      conflict: {
        diskContent: "Concurrent external verification.",
        diskRevision: "disk-r2",
      },
    });
  });

  it.each([
    ["confirm", true],
    ["never", false],
  ] as const)(
    "shows a %s package proposal with correct install permission",
    async (mode, canInstall) => {
      mocks.api.startBuild.mockResolvedValue({
        buildId: "missing-build",
        state: "queued",
      });
      const failed = {
        workspaceId: "one",
        buildId: "missing-build",
        workspaceRevision: 1,
        target: "pdf",
        state: "failed",
        log: "missing",
        diagnostics: [],
        missingPackage: "missing",
      };
      mocks.api.getBuild.mockResolvedValue(failed);
      const { result } = renderHook(() =>
        useWorkspace({ ...settings, packageInstallMode: mode }, vi.fn()),
      );
      await act(async () => result.current.loadWorkspace(workspace("one")));
      await act(async () => result.current.startBuild("pdf", "manual"));
      await waitFor(() =>
        expect(result.current.packageRequest?.canInstall).toBe(canInstall),
      );
      expect(mocks.api.installPackage).not.toHaveBeenCalled();
    },
  );

  it("installs automatically only when native preparation says confirmation is unnecessary", async () => {
    mocks.api.preparePackageInstall.mockResolvedValue({
      token: "once",
      packages: ["missing"],
      missingFiles: ["missing.sty"],
      unresolvedFiles: [],
      canInstall: true,
      requiresConfirmation: false,
      manualInstruction: "",
      dynamicReferencesSkipped: false,
    });
    mocks.api.startBuild
      .mockResolvedValueOnce({ buildId: "missing-build", state: "queued" })
      .mockResolvedValue({ buildId: "retry-build", state: "queued" });
    const failed = {
      workspaceId: "one",
      buildId: "missing-build",
      workspaceRevision: 1,
      target: "pdf",
      state: "failed",
      log: "missing",
      diagnostics: [],
      missingPackage: "missing",
    };
    mocks.api.getBuild
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(failed)
      .mockResolvedValue({
        ...failed,
        buildId: "retry-build",
        state: "queued",
        missingPackage: null,
      });
    const { result } = renderHook(() =>
      useWorkspace({ ...settings, packageInstallMode: "automatic" }, vi.fn()),
    );
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("pdf", "manual"));
    await waitFor(() =>
      expect(mocks.api.installPackage).toHaveBeenCalledWith(
        "one",
        "once",
        true,
      ),
    );
    await waitFor(() => expect(mocks.api.startBuild).toHaveBeenCalledTimes(2));
    expect(result.current.packageRequest).toBeNull();
  });

  it("streams and cancels a confirmed package install before allowing a fresh retry", async () => {
    let rejectInstall!: (reason: unknown) => void;
    mocks.api.installPackage.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectInstall = reject;
        }),
    );
    mocks.api.preparePackageInstall.mockResolvedValue({
      token: "retry-token",
      packages: ["babel-german"],
      missingFiles: ["babel-german.sty"],
      unresolvedFiles: [],
      canInstall: true,
      requiresConfirmation: true,
      manualInstruction: "Review before retrying.",
      dynamicReferencesSkipped: false,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    act(() =>
      result.current.setPackageRequest({
        workspaceId: "one",
        token: "first-token",
        initialMissingFile: "babel-german.sty",
        mainDocument: "main.tex",
        workspaceRevision: 1,
        packages: ["babel-german"],
        missingFiles: ["babel-german.sty"],
        unresolvedFiles: [],
        dynamicReferencesSkipped: false,
        manualInstruction: "Install package?",
        target: "html",
        canInstall: true,
      }),
    );
    let installing!: Promise<void>;
    act(() => {
      installing = result.current.installAndRetry();
    });
    await waitFor(() =>
      expect(mocks.handlers.has("packageInstallProgress")).toBe(true),
    );
    expect(mocks.api.installPackage).toHaveBeenCalledWith(
      "one",
      "first-token",
      true,
    );
    act(() =>
      mocks.handlers.get("packageInstallProgress")?.({
        workspaceId: "one",
        token: "first-token",
        package: "babel-german",
        packageIndex: 1,
        packageCount: 1,
        stream: "stdout",
        text: "Downloading files\n",
        truncated: false,
      }),
    );
    expect(result.current.packageInstall?.log).toBe("Downloading files\n");
    await act(async () => result.current.cancelPackageInstall());
    expect(mocks.api.cancelPackageInstall).toHaveBeenCalledWith(
      "one",
      "first-token",
    );
    await act(async () => {
      rejectInstall({
        code: "PACKAGE_INSTALL_CANCELED",
        localizationKey: "packageInstallCanceled",
        retryable: true,
      });
      await installing;
    });
    expect(result.current.packageInstall).toBeNull();
    expect(result.current.packageRequest).toMatchObject({
      token: "retry-token",
      installLog: "Downloading files\n",
      priorInstallError: "canceled",
    });
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
  });

  it("does not submit a reviewed proposal after the policy changes to Never", async () => {
    const report = vi.fn();
    const { result, rerender } = renderHook(
      ({ mode }: { mode: "confirm" | "never" }) =>
        useWorkspace({ ...settings, packageInstallMode: mode }, report),
      { initialProps: { mode: "confirm" as "confirm" | "never" } },
    );
    await act(async () => result.current.loadWorkspace(workspace("one")));
    act(() =>
      result.current.setPackageRequest({
        workspaceId: "one",
        token: "stale-token",
        initialMissingFile: "babel-german.sty",
        mainDocument: "main.tex",
        workspaceRevision: 1,
        packages: ["babel-german"],
        missingFiles: ["babel-german.sty"],
        unresolvedFiles: [],
        dynamicReferencesSkipped: false,
        manualInstruction: "Old proposal.",
        target: "html",
        canInstall: true,
      }),
    );
    rerender({ mode: "never" });
    await act(async () => result.current.installAndRetry());
    expect(mocks.api.installPackage).not.toHaveBeenCalled();
    expect(result.current.packageRequest).toMatchObject({
      token: "stale-token",
      canInstall: false,
    });
    expect(report).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
  });

  it("prepares one reviewed batch from the failed build and rebuilds once after full success", async () => {
    let finishPreparation!: (value: unknown) => void;
    let finishInstall!: (value: unknown) => void;
    mocks.api.preparePackageInstall.mockImplementation(
      () => new Promise((resolve) => { finishPreparation = resolve; }),
    );
    mocks.api.installPackage.mockImplementation(
      () => new Promise((resolve) => { finishInstall = resolve; }),
    );
    mocks.api.startBuild
      .mockResolvedValueOnce({ buildId: "missing-build", state: "queued" })
      .mockResolvedValueOnce({ buildId: "rebuilt", state: "queued" });
    const failed = {
      workspaceId: "one",
      buildId: "missing-build",
      workspaceRevision: 1,
      target: "pdf",
      state: "failed",
      log: "missing",
      diagnostics: [],
      missingPackage: "babel-german.sty",
    };
    mocks.api.getBuild.mockResolvedValue(failed);
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("pdf", "manual"));
    await waitFor(() => expect(result.current.packagePreparation).toMatchObject({ workspaceId: "one" }));
    expect(mocks.api.preparePackageInstall).toHaveBeenCalledWith(
      "one", "babel-german.sty", "main.tex", 1,
    );
    await act(async () => finishPreparation({
      token: "batch",
      packages: ["babel-german", "csquotes"],
      missingFiles: ["babel-german.sty", "csquotes.sty"],
      unresolvedFiles: [],
      canInstall: true,
      requiresConfirmation: true,
      manualInstruction: "manual fallback",
      dynamicReferencesSkipped: false,
    }));
    await waitFor(() => expect(result.current.packageRequest?.packages).toEqual(["babel-german", "csquotes"]));
    let first!: Promise<void>;
    let duplicate!: Promise<void>;
    act(() => {
      first = result.current.installAndRetry();
      duplicate = result.current.installAndRetry();
    });
    await waitFor(() => expect(mocks.api.installPackage).toHaveBeenCalledTimes(1));
    act(() => mocks.handlers.get("packageInstallProgress")?.({
      workspaceId: "one", token: "batch", package: "csquotes",
      packageIndex: 2, packageCount: 2, stream: "stdout",
      text: "Installing csquotes\n", truncated: false,
    }));
    expect(result.current.packageInstall).toMatchObject({ packageIndex: 2, packageCount: 2 });
    expect(mocks.api.startBuild).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishInstall({ installed: true, packages: ["babel-german", "csquotes"], log: "done" });
      await Promise.all([first, duplicate]);
    });
    expect(mocks.api.startBuild).toHaveBeenCalledTimes(2);
    expect(result.current.packageRequest).toBeNull();
  });

  it("ignores a prepared batch after switching workspaces", async () => {
    let finishPreparation!: (value: unknown) => void;
    mocks.api.preparePackageInstall.mockImplementation(
      () => new Promise((resolve) => { finishPreparation = resolve; }),
    );
    mocks.api.startBuild.mockResolvedValue({ buildId: "missing-build", state: "queued" });
    mocks.api.getBuild.mockResolvedValue({
      workspaceId: "one", buildId: "missing-build", workspaceRevision: 1,
      target: "pdf", state: "failed", log: "missing", diagnostics: [],
      missingPackage: "missing.sty",
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    await act(async () => result.current.startBuild("pdf", "manual"));
    await waitFor(() => expect(result.current.packagePreparation).not.toBeNull());
    await act(async () => result.current.loadWorkspace(workspace("two")));
    await act(async () => finishPreparation({
      token: "old", packages: ["missing"], missingFiles: ["missing.sty"],
      unresolvedFiles: [], canInstall: true, requiresConfirmation: true,
      manualInstruction: "", dynamicReferencesSkipped: false,
    }));
    expect(result.current.packageRequest).toBeNull();
    expect(result.current.packagePreparation).toBeNull();
    expect(mocks.api.installPackage).not.toHaveBeenCalled();
  });

  it("stops after a failed batch and requires a fresh reviewed retry", async () => {
    mocks.api.installPackage.mockRejectedValue({
      code: "PACKAGE_INSTALL_FAILED",
      localizationKey: "packageInstallFailed",
      retryable: true,
    });
    mocks.api.preparePackageInstall.mockResolvedValue({
      token: "fresh", packages: ["babel-german", "csquotes"],
      missingFiles: ["babel-german.sty", "csquotes.sty"],
      unresolvedFiles: [], canInstall: true, requiresConfirmation: true,
      manualInstruction: "Use the package manager manually.",
      dynamicReferencesSkipped: false,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    act(() => result.current.setPackageRequest({
      workspaceId: "one", initialMissingFile: "babel-german.sty",
      mainDocument: "main.tex", workspaceRevision: 1,
      packages: ["babel-german", "csquotes"],
      missingFiles: ["babel-german.sty", "csquotes.sty"],
      unresolvedFiles: [], dynamicReferencesSkipped: false,
      token: "first", manualInstruction: "", target: "pdf", canInstall: true,
    }));
    await act(async () => result.current.installAndRetry());
    expect(mocks.api.installPackage).toHaveBeenCalledTimes(1);
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    expect(result.current.packageRequest).toMatchObject({
      token: "fresh", priorInstallError: "failed", canInstall: true,
    });
  });

  it("honors cancellation before progress subscription resolves and never starts installation or rebuild", async () => {
    let finishListening!: () => void;
    mocks.listenGate = new Promise<void>((resolve) => { finishListening = resolve; });
    mocks.api.preparePackageInstall.mockResolvedValue({
      token: "retry", packages: ["babel-german", "csquotes"],
      missingFiles: ["babel-german.sty", "csquotes.sty"],
      unresolvedFiles: [], canInstall: true, requiresConfirmation: true,
      manualInstruction: "Review again.", dynamicReferencesSkipped: false,
    });
    const { result } = renderHook(() => useWorkspace(settings, vi.fn()));
    await act(async () => result.current.loadWorkspace(workspace("one")));
    act(() => result.current.setPackageRequest({
      workspaceId: "one", initialMissingFile: "babel-german.sty",
      mainDocument: "main.tex", workspaceRevision: 1,
      packages: ["babel-german", "csquotes"],
      missingFiles: ["babel-german.sty", "csquotes.sty"],
      unresolvedFiles: [], dynamicReferencesSkipped: false,
      token: "batch", manualInstruction: "", target: "pdf", canInstall: true,
    }));
    let installing!: Promise<void>;
    act(() => { installing = result.current.installAndRetry(); });
    await waitFor(() => expect(result.current.packageInstall?.token).toBe("batch"));
    await act(async () => result.current.cancelPackageInstall());
    await act(async () => { finishListening(); await installing; });
    expect(mocks.api.installPackage).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    expect(result.current.packageRequest?.token).toBe("retry");
  });
});
