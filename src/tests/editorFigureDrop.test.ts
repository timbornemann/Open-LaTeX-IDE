import { nextSnippetField, prevSnippetField } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { editorFigureDrop, type FigureDrop } from "../editorFigureDrop";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.restoreAllMocks();
});

function editor(doc: string, options?: FigureDrop) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [history(), editorFigureDrop(() => options)] }),
  });
  views.push(view);
  return view;
}

function drop(view: EditorView, dataTransfer: Partial<DataTransfer>) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function dropGraphic(view: EditorView) {
  return drop(view, { types: ["Files"], files: [new File([], "Übersicht 1_a.png", { type: "image/png" })] as unknown as FileList });
}

function selectedSource(view: EditorView) {
  const { from, to } = view.state.selection.main;
  return view.state.sliceDoc(from, to);
}

it("follows the drop position through an asynchronous import and keeps the figure in a single undo step", async () => {
  let resolve!: (path: string) => void;
  const pending = new Promise<string>((done) => { resolve = done; });
  const original = "\\label{fig:ubersicht-1-a}\n  \\section{Keep this whole}\nTrailing source";
  const view = editor(original, { accepts: () => false, resolve: () => pending, report: vi.fn() });
  vi.spyOn(view, "posAtCoords").mockReturnValue(original.indexOf("Keep") + 2);
  expect(dropGraphic(view).defaultPrevented).toBe(true);

  const prefix = "A new line ahead of the drop\n";
  const lineEnd = prefix.length + original.indexOf("\nTrailing");
  view.dispatch({
    changes: { from: 0, insert: prefix },
    selection: { anchor: lineEnd, head: prefix.length + original.length },
    userEvent: "input.type",
  });
  resolve("../assets/Übersicht 1_a.png");
  await pending;

  expect(view.state.doc.toString()).toContain("  \\section{Keep this whole}\n  \\begin{figure}[htbp]");
  expect(view.state.doc.toString()).toContain("    \\includegraphics[width=0.8\\linewidth]{../assets/Übersicht 1_a.png}");
  expect(view.state.doc.toString()).toContain("  \\end{figure}\nTrailing source");
  expect(selectedSource(view)).toBe("0.8\\linewidth");
  expect(nextSnippetField(view)).toBe(true);
  expect(view.state.selection.main.from).toBe(view.state.doc.toString().indexOf("\\caption{") + "\\caption{".length);
  expect(prevSnippetField(view)).toBe(true);
  expect(selectedSource(view)).toBe("0.8\\linewidth");
  expect(nextSnippetField(view)).toBe(true);
  expect(nextSnippetField(view)).toBe(true);
  expect(selectedSource(view)).toBe("fig:ubersicht-1-a-2");
  expect(nextSnippetField(view)).toBe(true);
  expect(view.state.selection.main.from).toBe(view.state.doc.toString().indexOf("\nTrailing"));

  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe(prefix + original);
  expect(selectedSource(view)).toBe("\nTrailing source");
});

it("leaves source untouched and reports a path with LaTeX control characters", async () => {
  const report = vi.fn();
  const invalidPath = Promise.resolve("figures/chart%.png");
  const view = editor("Original source", {
    accepts: () => false,
    resolve: () => invalidPath,
    report,
  });
  vi.spyOn(view, "posAtCoords").mockReturnValue(0);
  dropGraphic(view);
  await invalidPath;
  expect(report).toHaveBeenCalledExactlyOnceWith({ code: "FIGURE_PATH_UNSUPPORTED" });
  expect(view.state.doc.toString()).toBe("Original source");
});

it("preserves ordinary text drops while suppressing graphic files when figure insertion is disabled", () => {
  const view = editor("");
  vi.spyOn(view, "posAtCoords").mockReturnValue(0);
  expect(dropGraphic(view).defaultPrevented).toBe(true);
  expect(view.state.doc.toString()).toBe("");
  drop(view, { types: ["text/plain"], getData: () => "Dropped text" });
  expect(view.state.doc.toString()).toBe("Dropped text");
});
