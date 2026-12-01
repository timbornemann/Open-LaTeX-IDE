import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { editorArgumentHints, latexArgumentContext, rememberLatexCommandSignature } from "../editorArgumentHints";

function documentAtCaret(source: string) {
  const caret = source.indexOf("¦");
  return { doc: source.replace("¦", ""), selection: { anchor: caret } };
}

function argumentAt(source: string) {
  const state = EditorState.create(documentAtCaret(source));
  const argument = latexArgumentContext(state, state.selection.main.head);
  return argument && { ...argument, text: state.doc.sliceString(argument.from, argument.to) };
}

describe("LaTeX argument context", () => {
  it("finds required file content after nested and escaped optional content", () => {
    const source = String.raw`\includegraphics[width={.8\textwidth},trim=\]]{images/gra¦ph.pdf}`;
    expect(argumentAt(source)).toMatchObject({
      name: "includegraphics",
      commandStart: 0,
      index: 0,
      slot: 1,
      argument: { label: "completionGraphicFile", path: "graphic" },
      text: "images/graph.pdf",
    });
  });

  it("keeps the active nested argument and resumes the outer arguments", () => {
    expect(argumentAt(String.raw`\frac{one + \sqrt{va¦lue}}{2}`)).toMatchObject({
      name: "sqrt",
      argument: { label: "completionMathExpression" },
      text: "value",
    });
    expect(argumentAt(String.raw`\frac{one + \sqrt{value}} % close the numerator
    {two ¦+ x}`)).toMatchObject({
      name: "frac",
      index: 1,
      argument: { label: "completionDenominator" },
      previousArguments: [String.raw`one + \sqrt{value}`],
      text: "two + x",
    });
  });

  it("tracks optional arguments between required arguments", () => {
    expect(argumentAt(String.raw`\newcommand{\project}[2][de¦fault]{#1 #2}`)).toMatchObject({
      name: "newcommand",
      index: 1,
      kind: "optional",
      argument: { label: "completionDefaultArgument" },
      previousArguments: [String.raw`\project`],
    });
    expect(argumentAt(String.raw`\subimport { figures/ }{plot¦}`)).toMatchObject({
      name: "subimport",
      index: 1,
      argument: { label: "completionLatexFile", path: "tex" },
      previousArguments: [" figures/ "],
    });
  });

  it.each([
    String.raw`% \input{pa¦th}`,
    String.raw`\\input{pa¦th}`,
    String.raw`\verb|\input{pa¦th}|`,
    String.raw`\begin{lstlisting}
\input{pa¦th}
\end{lstlisting}`,
    String.raw`\input{path}¦`,
    String.raw`\input{path} {extra¦}`,
  ])("ignores text without an active recognized argument in %s", (source) => {
    expect(argumentAt(source)).toBeNull();
  });

  it("finds the existing suffix in an unclosed value without replacing the next line", () => {
    expect(argumentAt(String.raw`\% percentage \input{sec¦tions
Different text`)).toMatchObject({ name: "input", text: "sections" });
    expect(argumentAt(String.raw`\input{¦`)).toMatchObject({ name: "input", from: 7, to: 7 });
  });

  it("remembers a picked command's static signature at its mapped position", () => {
    const state = EditorState.create({
      ...documentAtCaret(String.raw`\project[gray]{note}{to¦day}`),
      extensions: editorArgumentHints("de"),
    }).update({
      effects: rememberLatexCommandSignature.of({
        name: "project",
        commandStart: 0,
        signature: String.raw`\project[optional]{arg1}{arg2}`,
        requiredArguments: 2,
      }),
    }).state.update({ changes: { from: 0, insert: "\n" } }).state;
    expect(latexArgumentContext(state, state.selection.main.head)).toMatchObject({
      commandStart: 1,
      name: "project",
      index: 1,
      slot: 2,
      argument: { label: "completionArgument" },
    });
  });

  it("suppresses built-in hints for a picked command with an unknown redefinition", () => {
    const state = EditorState.create({
      ...documentAtCaret(String.raw`\input{pa¦th}`),
      extensions: editorArgumentHints("en"),
    }).update({
      effects: rememberLatexCommandSignature.of({
        name: "input",
        commandStart: 0,
        signature: "\\input",
        requiredArguments: null,
      }),
    }).state;
    expect(latexArgumentContext(state, state.selection.main.head)).toBeNull();
  });
});

it("shows a localized active slot in the focused editor and reuses the tooltip while editing", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  const parent = document.body.appendChild(document.createElement("div"));
  const locale = new Compartment();
  const state = EditorState.create({
    ...documentAtCaret(String.raw`\frac{one}{tw¦o}`),
    extensions: locale.of(editorArgumentHints("en")),
  });
  const editor = new EditorView({ parent, state });
  try {
    editor.focus();
    const hint = () => editor.dom.querySelector(".cm-argument-hint");
    const active = () => hint()?.querySelector("[aria-current=true]");
    await waitFor(() => expect(active()).toHaveTextContent("{denominator}"));
    const element = hint();
    editor.dispatch({ changes: { from: editor.state.selection.main.head, insert: "x" } });
    expect(hint()).toBe(element);
    editor.dispatch({ effects: locale.reconfigure(editorArgumentHints("de")) });
    expect(active()).toHaveTextContent("{Nenner}");
    editor.dispatch({ selection: { anchor: editor.state.doc.length } });
    expect(hint()).toBeNull();
  } finally {
    editor.destroy();
    parent.remove();
    if (originalRects) Object.defineProperty(Range.prototype, "getClientRects", originalRects);
    else delete (Range.prototype as Partial<Range>).getClientRects;
    vi.unstubAllGlobals();
  }
});
