import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  acceptCompletion,
  currentCompletions,
  setSelectedCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import { Transaction } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "../Editor";
import type { ProjectCompletionSnapshot } from "../bridge";
import type { Language } from "../i18n";

const mocks = vi.hoisted(() => ({ project: vi.fn(), request: vi.fn(), tree: vi.fn() }));
vi.mock("../bridge", () => ({
  api: { projectCompletionSymbols: mocks.project, listTree: mocks.tree },
  requestLsp: mocks.request,
}));

const rects = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getClientRects",
);
const rect = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getBoundingClientRect",
);
beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
  mocks.request.mockResolvedValue([]);
  mocks.tree.mockResolvedValue({ entries: [], nextCursor: null, workspaceRevision: 1 });
  mocks.project.mockResolvedValue({
    symbols: [],
    partial: false,
    activeVersion: 3,
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  if (rects) Object.defineProperty(Range.prototype, "getClientRects", rects);
  else delete (Range.prototype as Partial<Range>).getClientRects;
  if (rect)
    Object.defineProperty(Range.prototype, "getBoundingClientRect", rect);
  else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
});

function setup(text: string, cursor = text.length, language: Language = "en", mainPath?: string) {
  let scope = "scope-1";
  const snapshot = (
    path: string,
    include = true,
  ): ProjectCompletionSnapshot => ({
    workspaceId: "w",
    activePath: path,
    activeVersion: 3,
    mainPath,
    buffers: include
      ? [
          { path, text, version: 3 },
          { path: "macros.tex", text: "unsaved", version: 4 },
        ]
      : [],
    excludedPaths: [],
    documentVersions: [
      { path, version: 3 },
      { path: "macros.tex", version: 4 },
    ],
    partial: false,
    scope,
  });
  const save = vi.fn();
  const rendered = render(
    <Editor
      workspaceId="w"
      path="main.tex"
      value={text}
      completionSnapshot={snapshot}
      completionContextKey={scope}
      language={language}
      onChange={vi.fn()}
      onSave={save}
      onCursor={vi.fn()}
      diagnostics={[]}
      onForward={vi.fn()}
      onDefinition={vi.fn()}
    />,
  );
  const editor = EditorView.findFromDOM(
    rendered.container.querySelector(".cm-content")!,
  )!;
  editor.dispatch({ selection: { anchor: cursor } });
  editor.focus();
  return {
    editor,
    save,
    rendered,
    invalidate: () => {
      scope = "scope-2";
    },
  };
}
async function select(editor: EditorView, label: string) {
  startCompletion(editor);
  await waitFor(() =>
    expect(
      currentCompletions(editor.state).some(
        (item) => item.displayLabel === label || item.label === label,
      ),
    ).toBe(true),
  );
  const index = currentCompletions(editor.state).findIndex(
    (item) => item.displayLabel === label || item.label === label,
  );
  editor.dispatch({ effects: setSelectedCompletion(index) });
}

async function choose(editor: EditorView, label: string) {
  await select(editor, label);
  await waitFor(() => expect(acceptCompletion(editor)).toBe(true));
}

describe("editor completion", () => {
  it("adds required groups, highlights each argument and advances by Tab", async () => {
    const { editor, save } = setup("\\fr", 3, "de");
    await choose(editor, "\\frac");
    expect(editor.state.doc.toString()).toBe("\\frac{}{}");
    expect(editor.state.selection.main.head).toBe(6);
    expect(editor.dom.querySelector(".cm-argument-hint-active")?.textContent).toContain("Zähler");
    editor.dispatch(editor.state.replaceSelection("a"));
    fireEvent.keyDown(editor.contentDOM, { key: "Tab" });
    expect(editor.state.selection.main.head).toBe(9);
    expect(editor.dom.querySelector(".cm-argument-hint-active")?.textContent).toContain("Nenner");
    editor.dispatch(editor.state.replaceSelection("b"));
    fireEvent.keyDown(editor.contentDOM, { key: "Tab" });
    expect(editor.state.doc.toString()).toBe("\\frac{a}{b}");
    expect(editor.state.selection.main.head).toBe(11);
    expect(editor.dom.querySelector(".cm-argument-hint")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ["\\textb", 6, "\\textbf", "\\textbf{}"],
    ["\\textbExtra{Already here}", 6, "\\textbf", "\\textbf{Already here}"],
    ["\\includegr[width=2cm]{chart.png}", 10, "\\includegraphics", "\\includegraphics[width=2cm]{chart.png}"],
    ["\\alp", 4, "\\alpha", "\\alpha"],
  ])("completes %s with the known required braces and preserves existing text", async (text, cursor, selection, result) => {
    const { editor } = setup(text, cursor);
    await choose(editor, selection);
    expect(editor.state.doc.toString()).toBe(result);
    expect(undo(editor)).toBe(true);
    expect(editor.state.doc.toString()).toBe(text);
  });

  it("browses project paths inside an inserted input snippet without TexLab", async () => {
    mocks.tree.mockImplementation(async (_workspace, directory: string) => ({
      entries: directory === "paper" ? [
        { name: "sections", path: "paper/sections", kind: "directory" },
        { name: "references.bib", path: "paper/references.bib", kind: "file" },
      ] : [
        { name: "intro.tex", path: "paper/sections/intro.tex", kind: "file" },
      ],
      nextCursor: null,
      workspaceRevision: 1,
    }));
    const { editor } = setup("\\inp", 4, "en", "paper/book.tex");
    await choose(editor, "\\input");
    expect(editor.state.doc.toString()).toBe("\\input{}");
    expect(editor.state.selection.main.head).toBe(7);
    mocks.request.mockClear();
    async function pickPath(label: string) {
      await waitFor(() => expect(currentCompletions(editor.state).some((item) => item.label === label)).toBe(true));
      expect(currentCompletions(editor.state).some((item) => item.label.endsWith(".bib"))).toBe(false);
      editor.dispatch({ effects: setSelectedCompletion(currentCompletions(editor.state).findIndex((item) => item.label === label)) });
      await waitFor(() => expect(acceptCompletion(editor)).toBe(true));
    }
    await pickPath("sections/");
    expect(editor.state.doc.toString()).toBe("\\input{sections/}");
    await pickPath("intro.tex");
    expect(editor.state.doc.toString()).toBe("\\input{sections/intro.tex}");
    fireEvent.keyDown(editor.contentDOM, { key: "Tab" });
    expect(editor.state.selection.main.head).toBe(editor.state.doc.length);
    expect(mocks.tree.mock.calls.map((call) => call[1])).toEqual(["paper", "paper/sections"]);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    ["en", "Example", "Sets a fraction with the numerator above the denominator in math mode."],
    ["de", "Beispiel", "Setzt im Mathemodus einen Bruch mit dem Zähler über dem Nenner."],
  ] as const)("shows purpose and example for the selected command in %s", async (language, exampleLabel, description) => {
    const text = "\\fr";
    const { editor } = setup(text, text.length, language);
    await select(editor, "\\frac");
    const panel = editor.dom.querySelector(".cm-completion-details");
    expect(panel?.querySelector("p")).toHaveTextContent(description);
    expect(panel?.querySelector("small")).toHaveTextContent(exampleLabel);
    expect(panel?.querySelector("pre")).toHaveTextContent("$\\frac{1}{2}$");
    expect(editor.dom.querySelector('[role="option"][aria-selected="true"]'))
      .toHaveAttribute("aria-describedby", panel?.parentElement?.id);
  });

  it("uses the project signature and source when a project redefines a known command", async () => {
    mocks.project.mockResolvedValue({
      activeVersion: 3,
      partial: true,
      symbols: [{
        name: "section",
        kind: "command",
        signature: "\\section[optional]{arg1}{arg2}",
        requiredArguments: 2,
        source: "macros.tex",
      }],
    });
    const { editor } = setup("\\sec");
    await select(editor, "\\section");
    const panel = editor.dom.querySelector(".cm-completion-details");
    expect(panel?.textContent).toContain("Syntax");
    expect(panel?.textContent).toContain("\\section[optional]{arg1}{arg2}");
    expect(panel?.textContent).toContain("macros.tex");
    expect(panel?.textContent).toContain("partial project scan");
    expect(panel?.textContent).not.toContain("Creates a section heading");
    expect(mocks.project).toHaveBeenCalledTimes(1);
  });

  it("shows textual TexLab documentation without treating server text as markup", async () => {
    const documentation = "First paragraph\n\n<img src='https://example.org/preview.png'>";
    mocks.request.mockResolvedValue([{
      label: "documentation",
      detail: "package.sty",
      documentation: { kind: "markdown", value: documentation },
    }]);
    const { editor } = setup("\\docu");
    await select(editor, "\\documentation");
    const panel = editor.dom.querySelector(".cm-completion-details");
    expect(panel?.textContent).toBe(documentation);
    expect(panel?.querySelector("img")).toBeNull();
  });

  it("merges matching project and TexLab commands, inserts one slash and navigates snippet fields", async () => {
    mocks.project.mockResolvedValue({
      activeVersion: 3,
      partial: false,
      symbols: [
        {
          name: "pair",
          kind: "command",
          signature: "\\pair[optional]{arg1}{arg2}",
          requiredArguments: 2,
          source: "macros.tex",
        },
      ],
    });
    mocks.request.mockResolvedValue([
      {
        label: "pair",
        detail: "user-defined",
        textEdit: {
          newText: "pair",
          range: {
            start: { line: 0, character: 7 },
            end: { line: 0, character: 9 },
          },
        },
      },
    ]);
    const { editor, save } = setup("Grüße \\pa");
    startCompletion(editor);
    await waitFor(() =>
      expect(
        currentCompletions(editor.state).filter(
          (item) => item.displayLabel === "\\pair",
        ),
      ).toHaveLength(1),
    );
    expect(mocks.request).toHaveBeenCalledWith(
      "w",
      "texlab",
      "textDocument/completion",
      "main.tex",
      expect.objectContaining({ position: { line: 0, character: 9 } }),
      3,
      expect.any(AbortSignal),
      [
        { path: "main.tex", version: 3 },
        { path: "macros.tex", version: 4 },
      ],
    );
    expect(mocks.project.mock.calls[0][0].buffers).toEqual(
      expect.arrayContaining([
        { path: "macros.tex", text: "unsaved", version: 4 },
      ]),
    );
    editor.dispatch({
      effects: setSelectedCompletion(
        currentCompletions(editor.state).findIndex(
          (item) => item.displayLabel === "\\pair",
        ),
      ),
    });
    await waitFor(() => expect(acceptCompletion(editor)).toBe(true));
    expect(editor.state.doc.toString()).toBe("Grüße \\pair{arg1}{arg2}");
    expect(
      editor.state.sliceDoc(
        editor.state.selection.main.from,
        editor.state.selection.main.to,
      ),
    ).toBe("arg1");
    fireEvent.keyDown(editor.contentDOM, { key: "Tab" });
    expect(
      editor.state.sliceDoc(
        editor.state.selection.main.from,
        editor.state.selection.main.to,
      ),
    ).toBe("arg2");
    fireEvent.keyDown(editor.contentDOM, { key: "Tab", shiftKey: true });
    expect(
      editor.state.sliceDoc(
        editor.state.selection.main.from,
        editor.state.selection.main.to,
      ),
    ).toBe("arg1");
    fireEvent.keyDown(editor.contentDOM, { key: "Escape" });
    expect(undo(editor)).toBe(true);
    expect(editor.state.doc.toString()).toBe("Grüße \\pa");
    expect(save).not.toHaveBeenCalled();
  });

  it("replaces the rest of a local token and leaves existing arguments intact", async () => {
    mocks.project.mockResolvedValue({
      activeVersion: 3,
      partial: false,
      symbols: [
        {
          name: "pair",
          kind: "command",
          signature: "\\pair{arg1}{arg2}",
          requiredArguments: 2,
          source: "macros.tex",
        },
      ],
    });
    const { editor } = setup("\\paXYZ{existing}", 3);
    await choose(editor, "\\pair");
    expect(editor.state.doc.toString()).toBe("\\pair{existing}");
  });

  it("preserves server replacement ranges and citation key completion", async () => {
    mocks.request.mockResolvedValue([
      {
        label: "new-key",
        textEdit: {
          newText: "new-key",
          range: {
            start: { line: 0, character: 12 },
            end: { line: 0, character: 15 },
          },
        },
      },
    ]);
    const { editor } = setup("Grüße \\cite{new}", 15);
    await choose(editor, "new-key");
    expect(editor.state.doc.toString()).toBe("Grüße \\cite{new-key}");
  });

  it("rejects stale project results after an imported buffer or service scope changes", async () => {
    let resolve!: (value: unknown) => void;
    mocks.project.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { editor, invalidate } = setup("\\pa");
    startCompletion(editor);
    await waitFor(() => expect(mocks.project).toHaveBeenCalled());
    invalidate();
    resolve({
      activeVersion: 3,
      partial: false,
      symbols: [
        {
          name: "pair",
          kind: "command",
          signature: "\\pair",
          requiredArguments: 0,
          source: "macros.tex",
        },
      ],
    });
    await new Promise((done) => setTimeout(done, 30));
    expect(currentCompletions(editor.state)).toHaveLength(0);
  });

  it("inserts required environment fields only for begin, including an existing closing brace", async () => {
    const symbol = {
      name: "example",
      kind: "environment",
      signature: "\\begin{example}{arg1}",
      requiredArguments: 1,
      source: "macros.tex",
    };
    mocks.project.mockResolvedValue({
      activeVersion: 3,
      partial: false,
      symbols: [symbol],
    });
    let { editor } = setup("\\begin{exa}", 10);
    await choose(editor, "example");
    expect(editor.state.doc.toString()).toBe("\\begin{example}{arg1}");
    expect(
      editor.state.sliceDoc(
        editor.state.selection.main.from,
        editor.state.selection.main.to,
      ),
    ).toBe("arg1");
    cleanup();
    ({ editor } = setup("\\end{exa}", 8));
    await choose(editor, "example");
    expect(editor.state.doc.toString()).toBe("\\end{example}");
  });

  it("inserts only the name when declarations disagree and retries transient scans", async () => {
    const symbol = {
      name: "pair",
      kind: "command",
      signature: "\\pair{arg1}",
      requiredArguments: 1,
      source: "one.tex",
    };
    mocks.project
      .mockRejectedValueOnce({ code: "COMPLETION_BUSY" })
      .mockResolvedValue({
        activeVersion: 3,
        partial: false,
        symbols: [
          symbol,
          {
            ...symbol,
            signature: "\\pair{arg1}{arg2}",
            requiredArguments: 2,
            source: "two.tex",
          },
        ],
      });
    const { editor } = setup("\\pa");
    await choose(editor, "\\pair");
    expect(mocks.project).toHaveBeenCalledTimes(2);
    expect(editor.state.doc.toString()).toBe("\\pair");
  });

  it("uses live LSP snippet fields and preserves escaped literal braces", async () => {
    mocks.request.mockResolvedValue([
      {
        label: "custom",
        insertTextFormat: 2,
        insertText: "custom\\\\{${1:first}\\\\}{${2:second}}$0",
      },
    ]);
    const { editor } = setup("\\cu");
    await choose(editor, "\\custom");
    expect(editor.state.doc.toString()).toBe("\\custom\\{first\\}{second}");
    expect(
      editor.state.sliceDoc(
        editor.state.selection.main.from,
        editor.state.selection.main.to,
      ),
    ).toBe("first");
    fireEvent.keyDown(editor.contentDOM, { key: "Tab" });
    expect(
      editor.state.sliceDoc(
        editor.state.selection.main.from,
        editor.state.selection.main.to,
      ),
    ).toBe("second");
  });

  it("opens after typing a slash and retries TexLab only for the current unsaved version", async () => {
    let text = "";
    let version = 1;
    const snapshot = (
      path: string,
      include = true,
    ): ProjectCompletionSnapshot => ({
      workspaceId: "w",
      activePath: path,
      activeVersion: version,
      buffers: include ? [{ path, text, version }] : [],
      excludedPaths: [],
      documentVersions: [{ path, version }],
      partial: false,
      scope: `${version}`,
    });
    mocks.project.mockImplementation(async () => ({
      activeVersion: version,
      partial: false,
      symbols: [],
    }));
    mocks.request
      .mockRejectedValueOnce({ code: "LSP_DOCUMENT_NOT_SYNCHRONIZED" })
      .mockResolvedValue([
        {
          label: "section",
          textEdit: {
            newText: "section",
            range: {
              start: { line: 0, character: 1 },
              end: { line: 0, character: 1 },
            },
          },
        },
      ]);
    const rendered = render(
      <Editor
        workspaceId="w"
        path="main.tex"
        value=""
        completionSnapshot={snapshot}
        onChange={(next) => {
          text = next;
          version++;
        }}
        onSave={vi.fn()}
        onCursor={vi.fn()}
        diagnostics={[]}
        onForward={vi.fn()}
        onDefinition={vi.fn()}
      />,
    );
    const editor = EditorView.findFromDOM(
      rendered.container.querySelector(".cm-content")!,
    )!;
    editor.focus();
    editor.dispatch({
      changes: { from: 0, insert: "\\" },
      selection: { anchor: 1 },
      annotations: Transaction.userEvent.of("input.type"),
    });
    await waitFor(() =>
      expect(
        currentCompletions(editor.state).some(
          (item) => item.displayLabel === "\\section",
        ),
      ).toBe(true),
    );
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls.map((call) => call[5])).toEqual([2, 2]);
  });

  it("drops a stale active revision even when the workspace has not changed", async () => {
    mocks.project.mockResolvedValue({
      activeVersion: 2,
      partial: false,
      symbols: [
        {
          name: "pair",
          kind: "command",
          signature: "\\pair",
          requiredArguments: 0,
          source: "macros.tex",
        },
      ],
    });
    const { editor } = setup("\\pa");
    startCompletion(editor);
    await waitFor(() => expect(mocks.project).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 30));
    expect(currentCompletions(editor.state)).toHaveLength(0);
  });

  it("keeps citation completion for a synchronized bibliography excluded from the metadata scan", async () => {
    const text = "\\cite{smi}";
    const snapshot = (
      path: string,
      include = true,
    ): ProjectCompletionSnapshot => ({
      workspaceId: "w",
      activePath: path,
      activeVersion: 3,
      buffers: include ? [{ path, text, version: 3 }] : [],
      excludedPaths: ["refs.bib"],
      documentVersions: [
        { path, version: 3 },
        { path: "refs.bib", version: 7 },
      ],
      partial: true,
      scope: "large-bib",
    });
    mocks.request.mockResolvedValue([
      {
        label: "smith2024",
        textEdit: {
          newText: "smith2024",
          range: {
            start: { line: 0, character: 6 },
            end: { line: 0, character: 9 },
          },
        },
      },
    ]);
    const rendered = render(
      <Editor
        workspaceId="w"
        path="main.tex"
        value={text}
        completionSnapshot={snapshot}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCursor={vi.fn()}
        diagnostics={[]}
        onForward={vi.fn()}
        onDefinition={vi.fn()}
      />,
    );
    const editor = EditorView.findFromDOM(
      rendered.container.querySelector(".cm-content")!,
    )!;
    editor.dispatch({ selection: { anchor: 9 } });
    editor.focus();
    await choose(editor, "smith2024");
    expect(editor.state.doc.toString()).toBe("\\cite{smith2024}");
    expect(mocks.request.mock.calls[0][7]).toEqual([
      { path: "main.tex", version: 3 },
      { path: "refs.bib", version: 7 },
    ]);
  });

  it("keeps repeated builtin environment fields linked", async () => {
    const { editor } = setup("\\beg");
    await choose(editor, "\\begin");
    expect(editor.state.selection.ranges).toHaveLength(2);
    editor.dispatch(editor.state.replaceSelection("figure"));
    expect(editor.state.doc.toString()).toContain("\\begin{figure}");
    expect(editor.state.doc.toString()).toContain("\\end{figure}");
  });
});
