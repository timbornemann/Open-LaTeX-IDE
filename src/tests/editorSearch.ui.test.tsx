import { EditorView } from "@codemirror/view";
import { getSearchQuery } from "@codemirror/search";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "../Editor";

const clientRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const boundingRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
});

afterEach(() => {
  cleanup();
  if (clientRects) Object.defineProperty(Range.prototype, "getClientRects", clientRects);
  else delete (Range.prototype as Partial<Range>).getClientRects;
  if (boundingRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", boundingRect);
  else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
});

function renderEditor(value: string) {
  const onChange = vi.fn();
  const { container } = render(<Editor
    workspaceId="w"
    path="main.tex"
    value={value}
    onChange={onChange}
    onSave={vi.fn()}
    onCursor={vi.fn()}
    onForward={vi.fn()}
    onDefinition={vi.fn()}
    diagnostics={[]}
  />);
  const editor = EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  act(() => editor.focus());
  return { editor, onChange };
}

function shortcut(target: HTMLElement, key: string) {
  fireEvent.keyDown(target, { key, ctrlKey: true });
}

function selection(editor: EditorView) {
  const { from, to } = editor.state.selection.main;
  return editor.state.sliceDoc(from, to);
}

describe("source Find and Replace", () => {
  it("seeds Find from selected LaTeX, navigates both ways, and restores editor focus on Escape", async () => {
    const command = "\\textbf";
    const value = command + "{One} " + command + "{Two}";
    const { editor } = renderEditor(value);
    act(() => editor.dispatch({ selection: { anchor: 0, head: command.length } }));

    shortcut(editor.contentDOM, "f");
    const search = screen.getByRole("search", { name: "Find in file" });
    const find = within(search).getByRole("textbox", { name: "Find in file" });
    expect(find).toHaveFocus();
    expect(find).toHaveValue(command);
    expect(selection(editor)).toBe(command);
    expect(await within(search).findByText("1 of 2")).toBeInTheDocument();
    fireEvent.keyDown(find, { key: "Enter" });
    expect(editor.state.selection.main.from).toBe(value.lastIndexOf(command));
    expect(within(search).getByRole("status")).toHaveTextContent("2 of 2");
    fireEvent.keyDown(find, { key: "Enter", shiftKey: true });
    expect(editor.state.selection.main.from).toBe(0);
    fireEvent.click(within(search).getByRole("button", { name: "Select all matches" }));
    expect(editor.state.selection.ranges.map((range) => editor.state.sliceDoc(range.from, range.to))).toEqual([command, command]);
    fireEvent.keyDown(find, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find in file" })).toBeNull();
    expect(editor.contentDOM).toHaveFocus();
  });

  it("applies word and case filters, reports invalid regular expressions, and supports undo after Replace all", async () => {
    const { editor, onChange } = renderEditor("one ONE oneself one");
    shortcut(editor.contentDOM, "h");
    const panel = within(screen.getByRole("search", { name: "Find in file" }));
    const find = panel.getByRole("textbox", { name: "Find in file" });
    const replace = panel.getByRole("textbox", { name: "Replace" });
    fireEvent.change(find, { target: { value: "one" } });
    expect(await panel.findByText("4 matches")).toBeInTheDocument();
    fireEvent.click(panel.getByRole("button", { name: "Whole word" }));
    expect(await panel.findByText("3 matches")).toBeInTheDocument();
    fireEvent.click(panel.getByRole("button", { name: "Match case" }));
    expect(await panel.findByText("2 matches")).toBeInTheDocument();

    fireEvent.click(panel.getByRole("button", { name: "Regular expression" }));
    fireEvent.change(find, { target: { value: "(" } });
    expect(find).toHaveAttribute("aria-invalid", "true");
    expect(panel.getByRole("status")).toHaveTextContent("Invalid regular expression");
    expect(panel.getByRole("button", { name: "Replace all" })).toBeDisabled();
    fireEvent.change(find, { target: { value: "(one)" } });
    expect(find).not.toHaveAttribute("aria-invalid");
    fireEvent.change(replace, { target: { value: "$1!" } });
    fireEvent.click(panel.getByRole("button", { name: "Replace all" }));
    expect(editor.state.doc.toString()).toBe("one! ONE oneself one!");
    expect(onChange).toHaveBeenCalledWith("one! ONE oneself one!");
    fireEvent.click(panel.getByRole("button", { name: "Close" }));
    expect(editor.contentDOM).toHaveFocus();
    shortcut(editor.contentDOM, "z");
    expect(editor.state.doc.toString()).toBe("one ONE oneself one");
  });

  it("keeps a multiline selection searchable through the single-line query field", async () => {
    const text = "first (x)\nsecond";
    const { editor } = renderEditor(text + "\n\n" + text);
    act(() => editor.dispatch({ selection: { anchor: 0, head: text.length } }));
    shortcut(editor.contentDOM, "f");
    const panel = within(screen.getByRole("search", { name: "Find in file" }));
    const find = panel.getByRole("textbox", { name: "Find in file" });
    expect(find).toHaveValue("first \\(x\\)\\nsecond");
    expect(getSearchQuery(editor.state).regexp).toBe(true);
    expect(await panel.findByText("1 of 2")).toBeInTheDocument();
  });
});
