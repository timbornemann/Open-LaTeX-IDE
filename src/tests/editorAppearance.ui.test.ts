import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorAppearance } from "../editorAppearance";

let editor: EditorView;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  editor = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "far from far\nnear by near",
      extensions: [EditorState.allowMultipleSelections.of(true), editorAppearance],
    }),
  });
});

afterEach(() => {
  editor.destroy();
  vi.unstubAllGlobals();
});

function markedText(selector: string) {
  return Array.from(editor.dom.querySelectorAll(selector), (node) => node.textContent);
}

describe("editor selection and occurrences", () => {
  it("marks the actual range and a repeated occurrence separately", () => {
    editor.dispatch({ selection: { anchor: 3, head: 0 } });
    expect(markedText(".cm-source-selected")).toEqual(["far"]);
    expect(markedText(".cm-selectionMatch")).toEqual(["far"]);
    expect(editor.dom.querySelector(".cm-source-selected .cm-selectionMatch")).toBeNull();
    expect(editor.state.selection.main.head).toBe(0);

    editor.dispatch({ selection: { anchor: 3 } });
    expect(markedText(".cm-source-selected, .cm-selectionMatch")).toEqual([]);
  });

  it("keeps multiple selections marked after editing shifts their positions", () => {
    editor.dispatch({
      selection: EditorSelection.create([
        EditorSelection.range(0, 3),
        EditorSelection.range(13, 17),
      ]),
    });
    expect(markedText(".cm-source-selected")).toEqual(["far", "near"]);
    expect(markedText(".cm-selectionMatch")).toEqual([]);

    editor.dispatch({ changes: { from: 0, insert: "Added " } });
    expect(markedText(".cm-source-selected")).toEqual(["far", "near"]);
  });
});
