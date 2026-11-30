import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../bridge";
import { Editor } from "../Editor";

const definition = {
  path: "macros.tex", line: 4, column: 14, preview: "\\newcommand{\\greeting}[1]{Hallo, #1}",
};
const range = { start: { line: 3, character: 13 }, end: { line: 3, character: 22 } };
const fallbackDefinition = { path: "main.tex", range };

const domRect = new DOMRect(10, 10, 20, 15);
const boundingRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const boundingRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [domRect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => domRect });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (boundingRects) Object.defineProperty(Range.prototype, "getClientRects", boundingRects);
  else delete (Range.prototype as Partial<Range>).getClientRects;
  if (boundingRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", boundingRect);
  else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
});

function openEditor(text = "\\greeting{Welt}") {
  let scope = "test-scope";
  const props = {
    workspaceId: "ws", path: "main.tex", value: text, language: "de" as const,
    onChange: vi.fn(), onSave: vi.fn(), onCursor: vi.fn(), diagnostics: [],
    onForward: vi.fn(), onDefinition: vi.fn(), getLspVersion: () => 3, onError: vi.fn(),
    completionSnapshot: (path: string, includeBuffers = true): bridge.ProjectCompletionSnapshot => ({
      workspaceId: "ws", activePath: path, activeVersion: 3, scope, partial: false, excludedPaths: [],
      buffers: includeBuffers ? [{ path, text, version: 3 }] : [], documentVersions: [{ path, version: 3 }],
    }),
  };
  render(<Editor {...props} />);
  const content = screen.getByRole("textbox", { name: "Quelltexteditor für main.tex" });
  const editor = EditorView.findFromDOM(content)!;
  const select = (anchor: number, head = anchor) => act(() => {
    editor.focus();
    editor.dispatch({ selection: { anchor, head } });
  });
  return { props, editor, content, select, invalidate: () => { scope += "-changed"; } };
}

describe("LaTeX command definitions in the editor", () => {
  it("previews a selected command name and jumps to its exact declaration on click", async () => {
    const lookup = vi.spyOn(bridge.api, "projectCommandDefinitions").mockResolvedValue({
      activeVersion: 3, partial: false, definitions: [definition],
    });
    const { editor, select, props } = openEditor();
    select(1, 9);
    const jump = await screen.findByRole("button", { name: "Zur Definition springen · macros.tex:4" });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ buffers: [expect.objectContaining({ text: "\\greeting{Welt}" })] }), "greeting");
    expect(screen.getByText(definition.preview)).toBeVisible();
    expect(editor.state.selection.main).toMatchObject({ from: 1, to: 9 });
    expect(props.onDefinition).not.toHaveBeenCalled();
    fireEvent.click(jump);
    expect(props.onDefinition).toHaveBeenCalledExactlyOnceWith("macros.tex", 4, 14, range);
    expect(props.onChange).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("shows definitions on mouse hover and lets Escape dismiss the preview", async () => {
    vi.spyOn(bridge.api, "projectCommandDefinitions").mockResolvedValue({
      activeVersion: 3, partial: false, definitions: [definition],
    });
    const { editor, content, select } = openEditor();
    select(4);
    vi.spyOn(editor, "posAtCoords").mockReturnValue(4);
    vi.spyOn(editor, "coordsAtPos").mockReturnValue(domRect);
    fireEvent.mouseMove(content.querySelector(".cm-line")!, { clientX: 15, clientY: 15 });
    await screen.findByRole("region", { name: "Befehlsdefinition" });
    fireEvent.keyDown(content, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Befehlsdefinition" })).not.toBeInTheDocument();
  });

  it("lets keyboard users choose the definition when several declarations match", async () => {
    vi.spyOn(bridge.api, "projectCommandDefinitions").mockResolvedValue({
      activeVersion: 3, partial: false, definitions: [definition, { ...definition, path: "appendix/macros.tex" }],
    });
    const { content, props, select } = openEditor();
    select(5);
    fireEvent.keyDown(content, { key: "F12" });
    const first = await screen.findByRole("button", { name: "Zur Definition springen · macros.tex:4" });
    expect(first).toHaveFocus();
    expect(props.onDefinition).not.toHaveBeenCalled();
    const second = screen.getByRole("button", { name: "Zur Definition springen · appendix/macros.tex:4" });
    fireEvent.click(second);
    expect(props.onDefinition).toHaveBeenCalledExactlyOnceWith("appendix/macros.tex", 4, 14, range);
  });

  it("opens a definition preview from the keyboard context menu and restores editor focus after Escape", async () => {
    vi.spyOn(bridge.api, "projectCommandDefinitions").mockResolvedValue({
      activeVersion: 3, partial: false, definitions: [definition],
    });
    const { content, props, select } = openEditor();
    select(5);
    fireEvent.keyDown(content, { key: "F10", shiftKey: true });
    const previewAction = screen.getByRole("menuitem", { name: "Befehlsdefinition anzeigen" });
    previewAction.focus();
    fireEvent.keyDown(previewAction, { key: "Enter" });
    const jump = await screen.findByRole("button", { name: "Zur Definition springen · macros.tex:4" });
    expect(jump).toHaveFocus();
    fireEvent.keyDown(jump, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Befehlsdefinition" })).not.toBeInTheDocument();
    expect(content).toHaveFocus();
    expect(props.onDefinition).not.toHaveBeenCalled();
  });

  it("suppresses a pending preview when the project scope changes", async () => {
    let finish!: (value: { activeVersion: number; partial: boolean; definitions: bridge.ProjectCommandDefinition[] }) => void;
    const lookup = vi.spyOn(bridge.api, "projectCommandDefinitions")
      .mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { select, props, invalidate } = openEditor();
    select(0, 9);
    await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    invalidate();
    await act(async () => finish({ activeVersion: 3, partial: false, definitions: [definition] }));
    expect(screen.queryByRole("region", { name: "Befehlsdefinition" })).not.toBeInTheDocument();
    expect(props.onDefinition).not.toHaveBeenCalled();
  });

  it("preserves TexLab reference navigation, including the exact reported range", async () => {
    const lookup = vi.spyOn(bridge.api, "projectCommandDefinitions");
    const lsp = vi.spyOn(bridge, "requestLsp").mockResolvedValue([fallbackDefinition]);
    const { content, props, select } = openEditor("\\ref{chapter}");
    select(8);
    fireEvent.keyDown(content, { key: "F12" });
    await waitFor(() => expect(props.onDefinition).toHaveBeenCalledExactlyOnceWith("main.tex", 4, 14, range));
    expect(lsp).toHaveBeenCalledExactlyOnceWith("ws", "texlab", "textDocument/definition", "main.tex",
      expect.objectContaining({ position: { line: 0, character: 8 } }), 3, expect.any(AbortSignal));
    expect(lookup).not.toHaveBeenCalled();
  });
});
